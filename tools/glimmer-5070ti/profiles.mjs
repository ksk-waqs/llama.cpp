import { customTargets } from './hybrid.mjs';

// Сравнение вариантов весов проводится при одном и том же окне и настройках DFlash.
const attention = {
    margin: 512, micro: 512, draftMicro: 128, draft: 7, layers: 'all', sampler: 'probabilistic',
    lazy: true, ffn: true,
};
const dense = '^blk[.][0-9]+[.]ffn_(up|gate|down)[.]weight$=CPU';
const gsq = {
    ...attention, draftMicro: 256, draft: 15, context: 131072, kv: 'q4_0',
    prefetch: true, hybrid: true, gsq: true, leanDraft: true, vision: true, dflashFast: true,
};
// Один рабочий профиль для панели, консоли и Pi. Имена вариантов нужны стенду.
export const defaultProfile = 'glimmer';
export const profiles = {
    glimmer: { ...gsq, custom: 'custom11', context: 262144 },
    gsq,
    gsq256: { ...gsq, context: 262144 },
    gsq32: { ...gsq, context: 32768, kv: 'q8_0' },
    ...Object.fromEntries(Object.keys(customTargets).map(name => [name, { ...gsq, custom: name }])),
    lungo: {
        margin: 512, micro: 512, draftMicro: 256, draft: 15, layers: 'all', sampler: 'probabilistic',
        lazy: true, ffn: true, prefetch: true, hybrid: true, lungo: true, leanDraft: true, vision: true, dflashFast: true,
    },
    espresso: {
        margin: 512, micro: 512, draftMicro: 256, draft: 15, layers: 'all', sampler: 'probabilistic',
        lazy: true, ffn: true, prefetch: true, hybrid: true, leanDraft: true, vision: true, dflashFast: true,
    },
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

export const basaltProfiles = Object.freeze({
    qwen4: Object.freeze({
        name: 'qwen4', engine: 'basalt', alias: 'qwen4-unbound',
        context: 262144, kv: 'nvfp4', pleIo: 'direct', vision: 'dynamic',
        uncensoredBuiltIn: true,
    }),
});

export function isBasaltProfile(name) {
    return typeof name === 'string' && Object.hasOwn(basaltProfiles, name);
}

export function anyProfile(name) {
    if (isBasaltProfile(name)) return { ...basaltProfiles[name] };
    return profile(name);
}

export function basaltConfig(name, weights, { host = '127.0.0.1', port = 9931, origin = 'http://127.0.0.1:9931' } = {}) {
    if (!isBasaltProfile(name)) throw Error('Unknown Basalt profile ' + name);
    const p = basaltProfiles[name];
    if (!weights?.qwen4 || /[\r\n\0]/.test(weights.qwen4)) throw Error('Invalid Basalt pack path for ' + name);
    if (weights.expertProfile && /[\r\n\0]/.test(weights.expertProfile)) throw Error('Invalid expert profile path for ' + name);
    if (weights.conversationCacheDir && /[\r\n\0]/.test(weights.conversationCacheDir)) throw Error('Invalid conversation cache dir for ' + name);
    return JSON.stringify({
        version: 2,
        models: [{
            model: weights.qwen4,
            alias: p.alias,
            gpu: '0',
            kv: p.kv,
            'max-context': p.context,
            'ple-io': p.pleIo,
            'ple-row-cache': 65536,
            'suffix-draft': 6,
            vision: p.vision,
            'media-cache': true,
            'script-filter': 'auto',
            'answer-room': 'auto',
            'thinking-loop-tokens': 256,
            'thinking-max-codeblocks': 8,
            temperature: 0.6,
            'top-p': 0.95,
            'top-k': 20,
            'min-p': 0.03,
            ...(weights.expertProfile ? { 'expert-profile-save': weights.expertProfile } : {}),
            ...(weights.conversationCacheDir ? {
                'conversation-cache-disk-mib': 4096,
                'conversation-cache-dir': weights.conversationCacheDir,
            } : {}),
            'vram-reserve-mib': 700,
            'ram-reserve-mib': 1536,
            'fit-max-tokens': true,
        }],
        server: {
            host,
            port,
            'cors-origin': [origin],
            'thinking-temperature': 0.85,
            'force-call-on-reopen': true,
        },
    }, null, 2) + '\n';
}

export const editions = Object.freeze({ standard: 0.0, uncensored: 1.0 });

export function editionName(value) {
    if (typeof value !== 'string') throw Error('Unknown edition ' + value);
    const normalized = value.trim().toLowerCase();
    if (!Object.hasOwn(editions, normalized)) throw Error('Unknown edition ' + value);
    return normalized;
}

export function isEdition(value) {
    return typeof value === 'string' && Object.hasOwn(editions, value.trim().toLowerCase());
}

export function childPort(models, alias = 'glimmer-df') {
    const entry = models?.data?.find(x => x.id === alias);
    const args = entry?.status?.args;
    if (entry?.status?.value !== 'loaded' || !Array.isArray(args))
        throw Error('Cannot resolve loaded worker port for ' + alias);
    const idx = args.indexOf('--port');
    const portNumber = idx >= 0 && idx + 1 < args.length ? Number(args[idx + 1]) : NaN;
    if (!Number.isSafeInteger(portNumber) || portNumber < 1 || portNumber > 65535)
        throw Error('Invalid worker port for ' + alias);
    return portNumber;
}

export function isSupportedFtype(ftype) {
    return typeof ftype === 'string' &&
        /^(?:(?:\(guessed\) )?NVFP4|(?:mostly )?IQ3_XXS(?: - [\d.]+ bpw)?)$/.test(ftype);
}

export function profile(name) {
    if (!Object.hasOwn(profiles, name)) throw Error('Unknown profile ' + name);
    const values = profiles[name];
    return {
        context: 32768, kv: 'q8_0', ...values, name,
        alias: values.draft ? 'glimmer-df' : 'glimmer-base',
    };
}

export function weightMode(name) {
    const p = profile(name);
    if (p.custom) return p.custom;
    if (p.gsq) return 'gsq';
    if (p.lungo) return 'lungo';
    return p.hybrid ? 'espresso' : 'full';
}

// Переменные действуют только в дочерних процессах конкретного профиля.
export function profileEnv(name, env, { sharedBench = false } = {}) {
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
        ...((p.mapped || sharedBench) && { LLAMA_GLIMMER_MAP_FFN: '1' }),
        ...(p.gsq && p.vision && { LLAMA_GLIMMER_MAP_VISION: '1' }),
        ...(p.dflashFast && {
            LLAMA_ISWA_F16_SWA: '1',
            LLAMA_DFLASH_SWA_BOUND: '1',
            LLAMA_DFLASH_SWA_SKIP_PREFILL: '1',
            LLAMA_DFLASH_DEFER_INJECT: '1',
            LLAMA_DFLASH2_PROB_TEMP_SCALE: '0.85',
            LLAMA_DFLASH2_PROB_TOP_P: '0.95',
            LLAMA_DFLASH2_BELLMAN_GAMMA: '0.95',
        }),
    };
}

function iniPath(path) {
    if (!path || /[\r\n;\0]/.test(path)) throw Error('Invalid model path for INI');
    return path.replaceAll('\\', '/');
}

export function profileFiles(p, weights) {
    const model = p.custom ? weights[p.custom]
        : (p.gsq && weights.gsq) ? weights.gsq
        : (p.lungo && weights.lungo) ? weights.lungo
        : (p.hybrid && weights.espresso) ? weights.espresso : weights.model;
    const draft = (p.leanDraft && weights.leanDraft) ? weights.leanDraft : weights.draft;
    if (p.custom && (!model || !weights.leanDraft || !weights.mmproj)) {
        throw Error('Для ' + p.name + ' нужны собственные веса, DFlash Lean и проектор зрения');
    }
    return { model, ...(p.draft && { draft }), ...(p.vision && weights.mmproj && { mmproj: weights.mmproj }),
        ...(weights.refusal ? { refusal: weights.refusal } : weights.lora && { lora: weights.lora }),
        ...(weights.cvec && { cvec: weights.cvec }) };
}

export function preset(name, weights, additionalMiB = 0, { sharedBench = false } = {}) {
    const p = profile(name);
    if (!Number.isSafeInteger(additionalMiB) || additionalMiB < 0) throw Error('Invalid fit margin');
    const { model: modelPath, draft: draftPath, mmproj } = profileFiles(p, weights);
    const cacheRam = p.context >= 131072 ? 8192 : 4096;
    const minStep = p.context >= 131072 ? 16384 : 8192;
    const options = {
        model: iniPath(modelPath), 'load-on-startup': true, 'load-mode': 'none',
        ...(mmproj ? { mmproj: iniPath(mmproj), 'mmproj-offload': false } : { 'no-mmproj': true }),
        // В журнале уровня 3 отсутствуют информация о слоях и сообщения загрузчика GGML.
        verbosity: 4, 'cors-origins': 'http://127.0.0.1:9931',
        parallel: 1, 'ctx-size': p.context, fit: 'on', 'fit-target': p.margin + additionalMiB, metrics: true, timeout: 7200,
        'flash-attn': 'on', 'cache-type-k': p.kv, 'cache-type-v': p.kv,
        'cache-prompt': true, 'cache-ram': cacheRam, 'ctx-checkpoints': 6, 'checkpoint-min-step': minStep,
        'batch-size': 512, 'ubatch-size': p.micro,
        jinja: true, 'reasoning-effort': 'high', temp: '0.6', 'top-k': 64,
        'top-p': 0.95, 'min-p': '0.05', 'spec-type': p.draft ? 'draft-dflash2' : 'none',
    };
    if (p.draft) Object.assign(options, {
        'spec-draft-model': iniPath(draftPath), 'spec-draft-ngl': p.layers,
        'spec-draft-type-k': 'q8_0', 'spec-draft-type-v': 'q8_0',
        'spec-draft-n-ubatch': p.draftMicro ?? 64, 'spec-draft-n-max': p.draft, 'spec-draft-sampling': p.sampler,
    });
    if (weights?.refusal) options['refusal-vector'] = iniPath(weights.refusal);
    else if (weights?.lora) options.lora = iniPath(weights.lora);
    if (weights?.cvec) options['control-vector'] = iniPath(weights.cvec);
    if (weights?.slotCache && !p.studio) options['slot-save-path'] = iniPath(weights.slotCache);
    if (p.lazy) options['lazy-mode'] = 'on';
    // Для отдельного сравнения на занятой карте хостовые FFN читаются из файла.
    // Без второго кэша промптов запуск не резервирует ещё до 8 ГиБ.
    if (sharedBench) {
        if (!p.gsq || p.context !== 131072) throw Error('Общий стенд требует GSQ 128K');
        Object.assign(options, { 'cache-ram': 0, 'ctx-checkpoints': 0, threads: 6, 'threads-batch': 6 });
    }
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
    const expectedContext = settings?.context ?? profiles[name]?.context ?? 32768;
    if (report?.model !== 'glimmer-df' || report.context !== expectedContext ||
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
