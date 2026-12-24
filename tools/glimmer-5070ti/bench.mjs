// Синтетический пример фиксированной длины. Код проектов не читается.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const ORIGIN = 'http://127.0.0.1:9931';
const TARGET = 512;
const INPUTS = { short: 2048, long: 32000 };
const SAMPLING = { temperature: 1, top_p: 0.95, top_k: 64, min_p: 0 };
const WARMUP = { inputTokens: 512, outputTokens: 32, seed: 1 };
// Без фиксированной даты шаблон меняет входные токены между днями.
const TEMPLATE = { reasoning_effort: 'high', chat_template_kwargs: { current_date: '2026-03-01' } };
const usage = 'node bench.mjs [--model glimmer-df|glimmer-base] [--profile both|short|long] [--runs 3] [--seed 101] [--json report.json]';

function validate({ model, runs, profile, seed }) {
    if (!['glimmer-df', 'glimmer-base'].includes(model) || !['both', 'short', 'long'].includes(profile)) throw Error(usage);
    if (!Number.isInteger(runs) || runs < 1 || runs > 99) throw Error('--runs must be an integer from 1 to 99');
    // UINT32_MAX в llama.cpp означает случайный seed.
    if (!Number.isInteger(seed) || seed < 0 || seed + runs - 1 >= 0xffffffff)
        throw Error('--seed and all subsequent seeds must be integers from 0 to 4294967294');
}

export function options(args) {
    const { values } = parseArgs({ args, options: {
        model: { type: 'string', default: 'glimmer-df' },
        profile: { type: 'string', default: 'both' },
        runs: { type: 'string', default: '3' },
        seed: { type: 'string', default: '101' },
        json: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
    } });
    for (const key of ['runs', 'seed']) {
        if (!/^(0|[1-9]\d*)$/.test(values[key])) throw Error('--' + key + ' must be a non-negative integer');
        values[key] = Number(values[key]);
    }
    validate(values);
    if (values.json !== undefined && !values.json.trim()) throw Error('--json requires a filename');
    return { ...values };
}

async function readStream(response, started) {
    let pending = '', final, ttftMs = null, firstTokenIndex, lastTokenIndex = 0, lastTokenMs;
    const hash = createHash('sha256');
    // В /completion каждая строка data содержит один объект JSON.
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const lines = (pending + chunk).split('\n');
        pending = lines.pop();
        for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            const event = JSON.parse(data);
            if (event.error) throw Error(event.error.message ?? JSON.stringify(event.error));
            if (final) throw Error('Unexpected event after final completion');
            if (event.stop === true) {
                final = event;
            } else if (!event.prompt_progress) {
                const n = event.tokens_predicted;
                // Неполные символы UTF-8 могут объединяться в один фрагмент.
                if (event.stop !== false || !Number.isSafeInteger(n) || n <= lastTokenIndex || typeof event.content !== 'string')
                    throw Error('Invalid streamed token event');
                lastTokenMs = performance.now() - started;
                ttftMs ??= lastTokenMs;
                firstTokenIndex ??= n;
                lastTokenIndex = n;
                hash.update(event.content);
            }
        }
    }
    const elapsedMs = performance.now() - started;
    if (pending.trim() || !final?.timings) throw Error('Incomplete stream. Missing final completion timings.');
    if (ttftMs === null || lastTokenIndex > final.tokens_predicted) throw Error('Missing or inconsistent streaming statistics');
    const clientDecodeMs = firstTokenIndex === 1 && lastTokenIndex === final.tokens_predicted && lastTokenMs > ttftMs
        ? lastTokenMs - ttftMs : null;
    return { final, ttftMs, elapsedMs, clientDecodeMs, outputTextSha256: hash.digest('hex') };
}

function checkCompletion(final, model, seed, inputTokens, count) {
    const t = final.timings;
    if (final.truncated !== false || t.prompt_n !== inputTokens || t.cache_n !== 0 ||
        final.tokens_predicted !== count || final.tokens_evaluated !== inputTokens ||
        t.predicted_n !== count || final.stop_type !== 'limit') {
        throw Error(`Expected ${inputTokens} uncached input and ${count} generated tokens. Got ${t.prompt_n} input, ${t.cache_n} cached, ${t.predicted_n} generated, stop=${final.stop_type}, truncated=${final.truncated}.`);
    }
    const params = final.generation_settings;
    if (final.model !== model || final.id_slot !== 0 || params?.seed !== seed || params.stream !== true ||
        params.ignore_eos !== true || params.n_predict !== count) throw Error('Unexpected model, slot, seed or completion settings');
    for (const [key, value] of Object.entries(SAMPLING)) {
        if (!Number.isFinite(params[key]) || Math.abs(params[key] - value) > 1e-6)
            throw Error('Unexpected target sampling: ' + key + '=' + params[key]);
    }
    // --spec-type дописывает методы после исходного none. В /props тип драфтера не отражён.
    const types = params['speculative.types'];
    const active = types?.split(',').filter(x => x !== 'none');
    if (!active || (model === 'glimmer-df' ? active.length !== 1 || active[0] !== 'draft-dflash2' : active.length !== 0))
        throw Error('Unexpected speculative decoder: ' + types);
    const proposed = t.draft_n ?? 0, accepted = t.draft_n_accepted ?? 0;
    if (!Number.isSafeInteger(proposed) || !Number.isSafeInteger(accepted) ||
        accepted < 0 || accepted > proposed || accepted >= count || (proposed && t.draft_n_accepted == null)) {
        throw Error('Invalid speculative decoding counters');
    }
    if (model === 'glimmer-df' && !proposed) throw Error('No draft tokens. Check DFlash initialization in the server log.');
    if (model === 'glimmer-df' && inputTokens === INPUTS.long && !accepted) throw Error('No accepted draft tokens on long input');
    if (model === 'glimmer-base' && proposed) throw Error('Unexpected draft tokens in the baseline profile.');
    return { proposed, accepted };
}

function counters(text) {
    const values = new Map();
    for (const [, key, value] of text.matchAll(/^llamacpp:(\w+) (\d+)\r?$/gm)) values.set(key, Number(value));
    function get(key) {
        if (!Number.isSafeInteger(values.get(key))) throw Error('Missing or invalid /metrics counter: ' + key);
        return values.get(key);
    }
    if (get('requests_processing') || get('requests_deferred')) throw Error('Other requests active during benchmark');
    return {
        outputTokens: get('tokens_predicted_total'),
        proposed: get('spec_decode_num_draft_tokens_total'),
        accepted: get('spec_decode_num_accepted_tokens_total'),
        rounds: get('spec_decode_num_drafts_total'),
    };
}

function sample({ final, ...client }, inputTokens, model, seed, before, after) {
    const { proposed, accepted } = checkCompletion(final, model, seed, inputTokens, TARGET);
    const { elapsedMs, clientDecodeMs } = client;
    const t = final.timings;
    for (const key of ['prompt_ms', 'predicted_ms', 'prompt_per_second', 'predicted_per_second']) {
        if (!Number.isFinite(t[key]) || t[key] <= 0) throw Error('Invalid server timing: ' + key);
    }
    // Первый токен получен из последнего батча промпта. Для 512 токенов сервер измеряет 511 шагов.
    const steps = t.predicted_n - 1;
    if (Math.abs(t.predicted_per_second * t.predicted_ms / 1000 - steps) > 1e-3 ||
        Math.abs(t.prompt_per_second * t.prompt_ms / 1000 - inputTokens) > 1e-3)
        throw Error('Inconsistent server token rates and timings');
    const rounds = before ? after.rounds - before.rounds : null;
    // На один раунд приходится одна опорная позиция. Лишь последняя позиция
    // ответа может остаться без драфта, если предложение уже не помещается.
    if (before && (after.outputTokens - before.outputTokens !== t.predicted_n ||
        after.proposed - before.proposed !== proposed || after.accepted - before.accepted !== accepted ||
        rounds < 0 || rounds > proposed || rounds + accepted > steps ||
        (proposed && (!rounds || rounds + accepted < steps - 1))))
        throw Error('Inconsistent /metrics deltas. Check for concurrent requests or a restarted worker.');
    const serverMs = t.prompt_ms + t.predicted_ms;
    return {
        seed, ...client,
        inputTokens, outputTokens: t.predicted_n, cachedTokens: t.cache_n,
        prefillMs: t.prompt_ms, decodeMs: t.predicted_ms,
        prefillTps: t.prompt_per_second, decodeTps: t.predicted_per_second,
        endToEndTps: 1000 * t.predicted_n / elapsedMs,
        serverMs, clientMinusServerMs: elapsedMs - serverMs,
        clientDecodeTps: clientDecodeMs ? 1000 * steps / clientDecodeMs : null,
        proposed, accepted, acceptancePct: proposed ? 100 * accepted / proposed : null,
        rounds, acceptedPerRound: rounds ? accepted / rounds : null,
        metrics: before ? { before, after } : null,
    };
}

function summarize(samples) {
    const median = {}, range = {};
    for (const key of ['prefillMs', 'decodeMs', 'prefillTps', 'decodeTps', 'ttftMs', 'elapsedMs', 'endToEndTps',
        'serverMs', 'clientMinusServerMs', 'clientDecodeMs', 'clientDecodeTps', 'proposed', 'accepted', 'acceptancePct',
        'rounds', 'acceptedPerRound']) {
        const xs = samples.map(row => row[key]).sort((a, b) => a - b);
        const i = Math.floor(xs.length / 2);
        median[key] = xs.includes(null) ? null : (xs[i] + xs[xs.length - 1 - i]) / 2;
        range[key] = xs.includes(null) ? null : [xs[0], xs.at(-1)];
    }
    return { median, range };
}

function format(s) {
    const fmt = n => n == null ? 'n/a' : n.toFixed(1);
    return `prefill ${fmt(s.prefillTps)}, decode ${fmt(s.decodeTps)}, end-to-end ${fmt(s.endToEndTps)} tok/s, TTFT ${fmt(s.ttftMs)} ms, elapsed ${fmt(s.elapsedMs)} ms`;
}

export async function benchmark({ model, runs, profile = 'both', seed = 101 }, {
    origin = ORIGIN, timeoutMs, log = console.log, checkpoint, checkWindow = false, warmupOnly = false, requireMetrics = false,
    expectedContext = 32768,
} = {}) {
    validate({ model, runs, profile, seed });
    const inputs = Object.entries(INPUTS).filter(([name]) => profile === 'both' || name === profile);
    const query = '?model=' + encodeURIComponent(model);
    async function request(path, body) {
        const startedAt = new Date().toISOString();
        const started = performance.now();
        const limit = timeoutMs ?? (body?.stream ? 7_200_000 : 900_000);
        const signal = AbortSignal.timeout(limit);
        try {
            const response = await fetch(origin + path, {
                signal, redirect: 'error',
                ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ model, ...body }) }),
            });
            if (!response.ok) throw Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 400)}`);
            if (body?.stream) {
                const result = await readStream(response, started);
                return { ...result, startedAt, finishedAt: new Date().toISOString() };
            }
            if (path === '/metrics' + query) return counters(await response.text());
            return await response.json();
        } catch (err) {
            const reason = signal.aborted ? `timeout after ${limit} ms` : err.cause?.message ?? err.message;
            throw Error(`${origin}${path} (${model}): ${reason}`, { cause: err });
        }
    }

    const props = await request('/props' + query);
    const context = props.default_generation_settings?.n_ctx;
    if (context !== expectedContext || props.total_slots !== 1) {
        throw Error(`Expected one slot of exactly ${expectedContext} tokens. Server reported ${props.total_slots} slots of ${context}.`);
    }
    if (props.model_alias !== model || !/^(?:(?:\(guessed\) )?NVFP4|(?:mostly )?IQ3_XXS(?: - [\d.]+ bpw)?)$/.test(props.model_ftype))
        throw Error(`Expected ${model} NVFP4 or IQ3_XXS, got ${props.model_alias} ${props.model_ftype}`);
    if (requireMetrics && !props.endpoint_metrics) throw Error('Missing /metrics for a confirmation run.');
    if (!props.endpoint_metrics && !warmupOnly) log('Diagnostic only: /metrics unavailable.');
    const metrics = () => props.endpoint_metrics ? request('/metrics' + query) : null;
    // Длинный префилл на CPU может превысить таймаут бездействия HTTP-клиента.
    const settings = { ...SAMPLING, cache_prompt: false, ignore_eos: true, stream: true,
        return_progress: true, sse_ping_interval: 30 };
    const report = {
        model, origin, context, runs, seed, build: props.build_info, modelType: props.model_ftype,
        settings: { ...settings, ...TEMPLATE }, warmup: WARMUP, profiles: {},
    };
    if (!warmupOnly) log(`${model} | slot ${context} | synthetic code | cold prompt cache | ${TARGET} generated tokens | EOS suppressed`);
    // Оставляем начало шаблона, задание и префикс ответа. Обрезаем середину уже после токенизации.
    // Токенизатор этой GGUF даёт лишь 30 769 токенов на 1800 записях с шаблоном High.
    const eventCount = warmupOnly ? 64 : (checkWindow && expectedContext > 32768 ? Math.ceil(expectedContext / 14) : 2048);
    const events = Array.from({ length: eventCount }, (_, i) =>
        `{id:${(i * 7919) % 983}, ts:${i * 37}, value:${(i * i + 7) % 191}, kind:"${['add','remove','update'][i % 3]}"},`);
    const task = 'Example TypeScript event log excerpt (middle omitted):\n' + events.join('\n') +
        '\nImplement a typed event store with replay, bounded snapshots, deduplication, rollback and undo. Include tests for invalid updates, out-of-order events and boundaries. Explain tradeoffs.';
    const { prompt } = await request('/apply-template', { ...TEMPLATE, messages: [{ role: 'user', content: task }] });
    if (typeof prompt !== 'string' || !prompt.includes('Reasoning strength: 256.') ||
        !prompt.includes('Current date: ' + TEMPLATE.chat_template_kwargs.current_date + '.') || !prompt.endsWith('<|start|>assistant'))
        throw Error('Expected the Glimmer 1.5 High chat template with the benchmark date');
    // /apply-template убирает BOS. При передаче массива ID в /completion сервер его не добавит.
    const { tokens } = await request('/tokenize', { content: prompt, add_special: true, parse_special: true });
    const minimum = warmupOnly ? WARMUP.inputTokens : inputs.at(-1)[1];
    if (!Array.isArray(tokens) || tokens.length < minimum || !tokens.every(x => Number.isInteger(x) && x >= 0 && x <= 0x7fffffff)) {
        throw Error('Tokenizer returned ' + (tokens?.length ?? 0) + ' IDs. Need at least ' +
            minimum + ' valid token IDs for the requested profile.');
    }
    if (tokens[0] !== 200000 || tokens[1] === 200000) throw Error('Expected a single Glimmer 1.5 BOS token');
    const complete = (ids, count, runSeed) => request('/completion', {
        ...settings, prompt: ids, n_predict: count, seed: runSeed,
    });
    // Один полный батч промпта и несколько раундов драфтера до начала измерений.
    const warmupIds = tokens.slice(0, WARMUP.inputTokens - 128).concat(tokens.slice(-128));
    const warmup = await complete(warmupIds, WARMUP.outputTokens, WARMUP.seed);
    const counts = checkCompletion(warmup.final, model, WARMUP.seed, WARMUP.inputTokens, WARMUP.outputTokens);
    if (warmupOnly) return { ...WARMUP, ...counts };
    report.speculativeTypes = warmup.final.generation_settings['speculative.types'];
    for (const [name, n] of inputs) {
        const ids = tokens.slice(0, n - 512).concat(tokens.slice(-512));
        const inputSha256 = createHash('sha256').update(JSON.stringify(ids)).digest('hex');
        const samples = [];
        for (let run = 1; run <= runs; ++run) {
            const runSeed = seed + run - 1;
            const before = await metrics();
            const result = await complete(ids, TARGET, runSeed);
            const row = sample(result, n, model, runSeed, before, await metrics());
            samples.push(row);
            if (checkpoint) await checkpoint({ model, context, profile: name, inputSha256, run, ...row });
            log(`${name} ${run}/${runs} | seed ${runSeed} | ${n} in | ${format(row)} | accepted/proposed ${row.proposed ? row.accepted + '/' + row.proposed : 'n/a'}`);
        }
        const { median, range } = summarize(samples);
        report.profiles[name] = { inputSha256, samples, median, range };
        log(`${name} median | ${format(median)} | decode range ${range.decodeTps.map(x => x.toFixed(1)).join(' - ')} tok/s`);
    }
    if (checkWindow) {
        // Отдельный тест с намеренным переполнением. В сводку скорости он не попадает.
        const available = 48;
        const input = context - available;
        if (tokens.length < input) throw Error('Not enough tokens to test the context limit');
        const ids = tokens.slice(0, input - 128).concat(tokens.slice(-128));
        const { final } = await complete(ids, 128, 1729);
        const t = final.timings;
        if (final.id_slot !== 0 || final.model !== model || final.stop_type !== 'limit' || !final.truncated ||
            final.tokens_evaluated !== input || final.tokens_predicted !== available ||
            t.cache_n !== 0 || t.prompt_n !== input || t.predicted_n !== available ||
            (model === 'glimmer-df' && !(t.draft_n > 0 && t.draft_n_accepted > 0))) {
            throw Error(`Context limit: expected ${input} + ${available}, got ${t.prompt_n} + ${t.predicted_n}`);
        }
        report.windowCheck = { input, generated: t.predicted_n, truncated: true };
        log(`Context limit check passed (${input} + ${available}, excluded from speed results)`);
    }
    return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const opts = options(process.argv.slice(2));
        if (opts.help) console.log(usage);
        else {
            const report = await benchmark(opts);
            if (opts.json) await writeFile(opts.json, JSON.stringify(report, null, 2) + '\n');
        }
    } catch (err) {
        console.error('Benchmark failed: ' + err.message);
        process.exitCode = 1;
    }
}
