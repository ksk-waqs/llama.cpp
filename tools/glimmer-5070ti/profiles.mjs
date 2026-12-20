// У всех профилей одна основная модель, одинаковое окно, один слот и одинаковые настройки семплирования.
const attention = {
    margin: 512, micro: 512, draftMicro: 128, draft: 7, layers: 'all', sampler: 'probabilistic',
    lazy: true, ffn: true,
};
const dense = '^blk[.][0-9]+[.]ffn_(up|gate|down)[.]weight$=CPU';
export const profiles = {
    studio: {
        margin: 3072, micro: 512, draftMicro: 128, draft: 7, layers: 'all', sampler: 'probabilistic',
        studio: true, lazy: true, threads: 6, ngl: 53, load: 'mmap',
        tensors: dense + ',^blk[.][0-9]+[.]attn_(q|k|v|gate|output)[.]weight$=CPU',
        draftTensors: dense + ',^selector_(predecessor|successor)[.]weight$=CPU',
    },
    prefetch: { ...attention, prefetch: true },
    attention: { ...attention },
    // В GGUF остаются только назначенные на CPU матрицы. Короткие проверки идут на CPU.
    mapped: { ...attention, mapped: true, threads: 12 },
    balanced: { margin: 384, micro: 128, draft: 7, layers: 'all', sampler: 'probabilistic' },
    greedy:   { margin: 384, micro: 128, draft: 7, layers: 'all', sampler: 'greedy' },
    short:    { margin: 256, micro:  64, draft: 4, layers: 'all', sampler: 'probabilistic' },
    split:    { margin: 384, micro: 128, draft: 7, layers: 2,     sampler: 'probabilistic' },
    cpu:      { margin: 384, micro: 128, draft: 7, layers: 0,     sampler: 'probabilistic' },
    reserve:  { margin: 2560, micro: 64, draft: 7, layers: 'all', sampler: 'probabilistic' },
    base:     { margin: 384, micro: 128, draft: 0 },
};

export function profile(name) {
    if (!Object.hasOwn(profiles, name)) throw Error('Unknown profile ' + name);
    const values = profiles[name];
    return { ...values, name, alias: values.draft ? 'glimmer-df' : 'glimmer-base' };
}

// Переменные действуют только в дочерних процессах конкретного профиля.
export function profileEnv(name, env) {
    const p = profile(name);
    if (p.studio) return {
        ...env, LLAMA_GLIMMER_STUDIO: '1', LLAMA_GLIMMER_MAP_FFN: '1', GGML_OP_OFFLOAD_MIN_BATCH: '1',
    };
    if (!p.ffn) return env;
    return {
        ...env,
        LLAMA_GLIMMER_FIT_FFN: '1',
        GGML_OP_OFFLOAD_MIN_BATCH: p.mapped ? '32' : '4',
        ...(p.prefetch && { LLAMA_GLIMMER_PREFETCH: '1' }),
        ...(p.mapped && { LLAMA_GLIMMER_MAP_FFN: '1' }),
    };
}

function iniPath(path) {
    if (!path || /[\r\n;\0]/.test(path)) throw Error('Invalid model path for INI');
    return path.replaceAll('\\', '/');
}

export function preset(name, weights, additionalMiB = 0) {
    const p = profile(name);
    if (!Number.isSafeInteger(additionalMiB) || additionalMiB < 0) throw Error('Invalid fit margin');
    const options = {
        model: iniPath(weights.model), 'load-on-startup': true, 'load-mode': 'none', 'no-mmproj': true,
        // В журнале уровня 3 отсутствуют информация о слоях и сообщения загрузчика GGML.
        verbosity: 4, 'cors-origins': 'http://127.0.0.1:9931',
        parallel: 1, 'ctx-size': 32768, fit: 'on', 'fit-target': p.margin + additionalMiB, metrics: true, timeout: 7200,
        'flash-attn': 'on', 'cache-type-k': 'q8_0', 'cache-type-v': 'q8_0',
        'cache-prompt': true, 'cache-ram': 2048, 'batch-size': 512, 'ubatch-size': p.micro,
        jinja: true, 'reasoning-effort': 'high', temp: '1.0', 'top-k': 64,
        'top-p': 0.95, 'min-p': '0.0', 'spec-type': p.draft ? 'draft-dflash2' : 'none',
    };
    if (p.draft) Object.assign(options, {
        'spec-draft-model': iniPath(weights.draft), 'spec-draft-ngl': p.layers,
        'spec-draft-type-k': 'q8_0', 'spec-draft-type-v': 'q8_0',
        'spec-draft-n-ubatch': p.draftMicro ?? 64, 'spec-draft-n-max': p.draft, 'spec-draft-sampling': p.sampler,
    });
    if (p.lazy) options['lazy-mode'] = 'on';
    // Раскладка на старте фиксирована. Дополнительные копии весов можно освободить
    // без изменения графа. У активного слота остаётся кэш префикса и четыре снимка.
    if (p.studio) Object.assign(options, {
        fit: 'off', 'n-gpu-layers': p.ngl, 'load-mode': p.load,
        'override-tensor': p.tensors, 'override-tensor-draft': p.draftTensors,
        'cache-ram': 0, 'ctx-checkpoints': 4, 'no-warmup': true, poll: 0, 'poll-batch': 0,
    });
    if (p.threads) Object.assign(options, { threads: p.threads, 'threads-batch': p.threads });
    return ['version = 1', '', '[' + p.alias + ']',
        ...Object.entries(options).map(([k, v]) => k + ' = ' + v), ''].join('\n');
}

function verifiedLong({ report, settings, profile: name }) {
    const long = report?.profiles?.long;
    const draft = settings?.draft ?? profiles[name]?.draft;
    if (report?.model !== 'glimmer-df' || report.context !== 32768 ||
        !Number.isSafeInteger(report.runs) || report.runs <= 0 || !Number.isSafeInteger(report.seed) ||
        !Number.isSafeInteger(draft) || draft <= 0 || long?.samples?.length !== report.runs) return false;
    const valid = long.samples.every((s, i) => {
        if (s.seed !== report.seed + i || s.inputTokens !== 32000 || s.outputTokens !== 512 ||
            s.cachedTokens !== 0 || !Number.isFinite(s.decodeTps) || s.decodeTps <= 0 ||
            !s.metrics?.before || !s.metrics.after) return false;
        const { before, after } = s.metrics;
        for (const k of ['outputTokens', 'proposed', 'accepted', 'rounds']) {
            if (!Number.isSafeInteger(before[k]) || before[k] < 0 || !Number.isSafeInteger(after[k]) ||
                after[k] - before[k] !== s[k]) return false;
        }
        // У границы выдачи число предлагаемых токенов может сокращаться.
        const maxProposed = s.rounds * draft;
        return s.accepted > 0 && s.accepted <= s.proposed && s.rounds > 0 && s.rounds <= s.proposed &&
            s.accepted + s.rounds >= 510 && s.accepted + s.rounds <= 511 &&
            s.proposed <= maxProposed && s.proposed >= maxProposed - draft * (draft - 1) / 2;
    });
    if (!valid) return false;
    const rates = long.samples.map(s => s.decodeTps).sort((a, b) => a - b);
    const mid = Math.floor(rates.length / 2);
    return long.median?.decodeTps === (rates[mid] + rates[rates.length - 1 - mid]) / 2;
}

// Ранжируем только по замерам на длинном входе.
export function ranking(trials) {
    return trials.filter(verifiedLong)
    .sort((a,b) => b.report.profiles.long.median.decodeTps - a.report.profiles.long.median.decodeTps ||
        a.report.profiles.long.median.elapsedMs - b.report.profiles.long.median.elapsedMs);
}

export function verdict(trial, gpu) {
    if (!ranking([trial]).length || trial.report.runs < 3) throw Error('Not a confirmation run');
    return {
        decodeTps: trial.report.profiles.long.median.decodeTps,
        speedGoal: /RTX 5070 Ti\b/i.test(gpu.name) && trial.report.profiles.long.median.decodeTps >= 100,
        piTools: trial.pi === 'pass',
    };
}
