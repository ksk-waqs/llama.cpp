import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { benchmark, options } from './bench.mjs';

async function mock(t, { alter, context = 32768, fail, hang, props, metrics, fragments = true, duplicate, tokens, strength = 256, tail = 48 } = {}) {
    const requests = [];
    const totals = {
        tokens_predicted_total: 127, spec_decode_num_draft_tokens_total: 312,
        spec_decode_num_accepted_tokens_total: 35, spec_decode_num_drafts_total: 70,
        requests_processing: 0, requests_deferred: 0,
    };
    const server = createServer(async (req, res) => {
        const path = req.url.split('?')[0];
        const alias = new URL(req.url, 'http://localhost').searchParams.get('model');
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = raw && JSON.parse(raw);
        requests.push({ url: req.url, body });
        if (hang) return;
        if (path === fail) return res.writeHead(503).end('out of memory');
        if (path === '/props') return res.end(JSON.stringify({
            default_generation_settings: { n_ctx: context }, total_slots: 1, model_alias: alias, model_ftype: 'NVFP4',
            endpoint_metrics: true, build_info: 'fixture', ...props,
        }));
        if (path === '/metrics') {
            const values = metrics ? metrics({ ...totals }) : totals;
            return res.end('# HELP ignored\n' + Object.entries(values).map(([key, value]) => 'llamacpp:' + key + ' ' + value).join('\n') + '\n');
        }
        if (path === '/apply-template') return res.end(JSON.stringify({
            prompt: `<|start|>system<|message|>Reasoning strength: ${strength}. Current date: ${body.chat_template_kwargs?.current_date}.` +
                '<|eot|><|start|>user<|message|>' + body.messages[0].content + '<|eot|><|start|>assistant',
        }));
        if (path === '/tokenize') return res.end(JSON.stringify({
            tokens: tokens ?? Array.from({ length: 40000 }, (_, i) => i === 0 && body.add_special ? 200000 : i),
        }));
        if (path !== '/completion') return res.writeHead(404).end();
        const overflow = body.prompt.length + body.n_predict > context;
        const n = overflow ? tail : body.n_predict;
        const decode = [63, 13, 75][body.seed % 3];
        const draft = body.model === 'glimmer-df';
        const proposal = n === 512 ? 850 : 7, accepted = n === 512 ? 340 : overflow ? 5 : 0;
        totals.tokens_predicted_total += n;
        if (draft) {
            totals.spec_decode_num_draft_tokens_total += proposal;
            totals.spec_decode_num_accepted_tokens_total += accepted;
            totals.spec_decode_num_drafts_total += n === 512 ? 170 : 1;
        }
        const frame = {
            stop: true, stop_type: 'limit', truncated: overflow,
            model: body.model, id_slot: 0, tokens_predicted: n, tokens_evaluated: body.prompt.length,
            generation_settings: {
                seed: body.seed, stream: body.stream, ignore_eos: body.ignore_eos, n_predict: n,
                temperature: body.temperature, top_p: Math.fround(body.top_p), top_k: body.top_k, min_p: body.min_p,
                'speculative.types': draft ? 'none,draft-dflash2' : 'none,none',
            },
            timings: {
                prompt_n: body.prompt.length, cache_n: 0, predicted_n: n,
                prompt_ms: body.prompt.length / 2, prompt_per_second: 2000,
                predicted_ms: (n - 1) * 1000 / decode, predicted_per_second: decode,
                ...(draft && { draft_n: proposal, draft_n_accepted: accepted }),
            },
        };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const stream = fragments || n !== 512;
        res.write(': ping\r\n\r\ndata: {"stop":false,"prompt_progress":{"processed":0}}\n\n');
        if (stream) res.write('data: {"stop":false,"tokens_predicted":');
        setImmediate(() => {
            if (stream) {
                res.write('1,"content":"hello"}\r\n\r\n');
                res.write('data: ' + JSON.stringify({ stop: false, tokens_predicted: n, content: ' мир' }) + '\n\n');
            }
            const result = n === 512 && alter ? alter(frame) : frame;
            const line = result ? 'data: ' + JSON.stringify(result) + '\n\n' : '';
            res.end(duplicate && n === 512 ? line + line : line);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    return { origin, requests, log: () => {} };
}

test('ежедневный запуск выполняет только короткий прогрев с проверкой драфтера', async t => {
    const server = await mock(t);
    const counts = await benchmark({ model: 'glimmer-df', runs: 1 }, { ...server, warmupOnly: true });
    assert.deepEqual(counts, { inputTokens: 512, outputTokens: 32, seed: 1, proposed: 7, accepted: 0 });
    const requests = server.requests.filter(x => x.url === '/completion');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.cache_prompt, false);
});

test('verify flushes the final speculative block and excludes the overflow probe from speed', async t => {
    const opts = { model: 'glimmer-df', runs: 1 };
    const result = await benchmark(opts, { ...await mock(t), checkWindow: true });
    assert.deepEqual(result.windowCheck, { input: 32720, generated: 48, truncated: true });
    assert.equal(result.profiles.long.samples.length, 1);
    assert.equal(result.profiles.long.samples[0].outputTokens, 512);
    await assert.rejects(benchmark(opts, { ...await mock(t, { tail: 41 }), checkWindow: true }), /Context limit/);
});

test('CLI defaults and validation', () => {
    assert.deepEqual(options([]), { model: 'glimmer-df', runs: 3, seed: 101, profile: 'both' });
    assert.equal(options(['--model', 'glimmer-base', '--runs', '1', '--json', 'my test.json']).json, 'my test.json');
    assert.equal(options(['--seed', '4294967294', '--runs', '1']).seed, 4294967294);
    for (const args of [['--runs', '0'], ['--runs', '2.5'], ['--runs', '100'], ['--model', 'typo'], ['--json', ''],
        ['--url', 'http://outside'], ['--profile', 'all'], ['--seed', ''], ['--seed', '1e2'], ['--seed', '-1'],
        ['--seed', '4294967293'], ['--seed', '4294967295', '--runs', '1']]) {
        assert.throws(() => options(args));
    }
});

test('both profiles use exact IDs, cold cache and medians without the warm-up', async t => {
    const server = await mock(t);
    const saved = [];
    const result = await benchmark({ model: 'glimmer-df', runs: 3 }, {
        ...server, checkpoint: row => saved.push(row),
    });
    const { profiles: { short, long } } = result;
    assert.equal(saved.length, 6);
    assert.deepEqual(saved[3], {
        model: 'glimmer-df', context: 32768, profile: 'long', inputSha256: long.inputSha256, run: 1, ...long.samples[0],
    });
    const [props, template, tokenizer, warmup, ...runs] = server.requests.filter(r => !r.url.startsWith('/metrics'));
    assert.equal(props.url, '/props?model=glimmer-df');
    assert.equal(server.requests.filter(r => r.url === '/metrics?model=glimmer-df').length, 12);
    assert.equal(result.speculativeTypes, 'none,draft-dflash2');
    assert.equal(result.settings.ignore_eos, true);
    assert.equal(template.body.model, 'glimmer-df');
    assert.equal(template.body.reasoning_effort, 'high');
    assert.equal(template.body.chat_template_kwargs.current_date, '2026-03-01');
    assert.equal(template.body.messages[0].content.match(/^\{id:/gm).length, 2048);
    assert.ok(tokenizer.body.content.startsWith('<|start|>system'));
    assert.equal(tokenizer.body.add_special, true);
    assert.equal(tokenizer.body.parse_special, true);
    assert.equal(warmup.body.n_predict, 32);
    assert.equal(warmup.body.prompt.length, 512);
    assert.equal(warmup.body.prompt[0], 200000);
    assert.deepEqual(runs.map(r => r.body.prompt.length), [2048, 2048, 2048, 32000, 32000, 32000]);
    assert.deepEqual(runs.map(r => r.body.seed), [101, 102, 103, 101, 102, 103]);
    assert.notEqual(short.inputSha256, long.inputSha256);
    assert.equal(long.inputSha256, createHash('sha256').update(JSON.stringify(runs.at(-1).body.prompt)).digest('hex'));
    for (const { body } of runs) {
        assert.equal(body.prompt[0], 200000);
        assert.equal(body.prompt.at(-1), 39999);
        assert.equal(body.n_predict, 512);
        assert.equal(body.cache_prompt, false);
        assert.equal(body.ignore_eos, true);
        assert.equal(body.return_progress, true);
        assert.equal(body.sse_ping_interval, 30);
        assert.deepEqual([body.temperature, body.top_p, body.top_k, body.min_p], [1, 0.95, 64, 0]);
        assert.equal(body.model, 'glimmer-df');
    }
    for (const profile of [short, long]) {
        assert.equal(profile.samples.length, 3);
        assert.equal(profile.median.decodeTps, 63);
        assert.deepEqual(profile.range.decodeTps, [13, 75]);
        assert.equal(profile.median.prefillTps, 2000);
        assert.equal(profile.median.acceptancePct, 40);
        assert.equal(profile.median.rounds, 170);
        assert.equal(profile.median.acceptedPerRound, 2);
        assert.ok(profile.median.ttftMs > 0 && profile.median.ttftMs <= profile.median.elapsedMs);
        const sample = profile.samples[0];
        const { before, after } = sample.metrics;
        for (const k of ['outputTokens', 'proposed', 'accepted', 'rounds']) assert.equal(after[k] - before[k], sample[k]);
        assert.equal(sample.outputTextSha256, createHash('sha256').update('hello мир').digest('hex'));
        assert.ok(Date.parse(sample.startedAt) <= Date.parse(sample.finishedAt));
        assert.equal(sample.serverMs, sample.prefillMs + sample.decodeMs);
        assert.equal(sample.clientMinusServerMs, sample.elapsedMs - sample.serverMs);
        assert.equal(sample.clientDecodeTps, 511000 / sample.clientDecodeMs);
    }
});

test('baseline does not report speculative acceptance', async t => {
    const result = await benchmark(options(['--model', 'glimmer-base', '--runs', '2']), await mock(t));
    assert.equal(result.profiles.long.median.acceptancePct, null);
    assert.equal(result.profiles.long.median.acceptedPerRound, null);
    assert.equal(result.profiles.long.median.rounds, 0);
    assert.equal(result.profiles.long.median.decodeTps, 69);
});

for (const profile of ['short', 'long']) {
    test('select only ' + profile + ' and report missing metrics explicitly', async t => {
        const server = await mock(t, { props: { endpoint_metrics: false } });
        const opts = options(['--profile', profile, '--seed', '0', '--runs', '2']);
        const { profiles } = await benchmark(opts, server);
        assert.deepEqual(Object.keys(profiles), [profile]);
        assert.deepEqual(profiles[profile].samples.map(x => x.seed), [0, 1]);
        assert.ok(profiles[profile].samples.every(x => x.inputTokens === (profile === 'short' ? 2048 : 32000)));
        assert.equal(profiles[profile].median.rounds, null);
        assert.equal(profiles[profile].samples[0].metrics, null);
        assert.equal(profiles[profile].range.acceptedPerRound, null);
        assert.equal(server.requests.filter(r => r.url === '/completion').length, 3);
        assert.ok(!server.requests.some(r => r.url.startsWith('/metrics')));
    });
}

test('проверка и подбор не принимают диагностический прогон без счётчиков', async t => {
    const server = await mock(t, { props: { endpoint_metrics: false } });
    await assert.rejects(benchmark(options([]), { ...server, requireMetrics: true }), /Missing \/metrics/);
});

const settings = delta => x => ({ ...x, generation_settings: { ...x.generation_settings, ...delta } });
const timings = delta => x => ({ ...x, timings: { ...x.timings, ...delta } });

for (const [desc, overrides, message] of [
    ['small context', { context: 16384 }, /32768/],
    ['large context', { context: 65536 }, /32768/],
    ['multiple slots', { props: { total_slots: 2 } }, /one slot/],
    ['wrong worker', { props: { model_alias: 'other' } }, /Expected glimmer-df/],
    ['wrong model format', { props: { model_ftype: 'Q4_0' } }, /NVFP4/],
    ['wrong reasoning strength', { strength: 8 }, /High chat template/],
    ['invalid tokenizer response', { tokens: Array(32000).fill(-1) }, /Tokenizer/],
    ['insufficient real-model token count', { tokens: Array(30769).fill(1) }, /30769.*32000/],
    ['missing BOS', { tokens: Array(32000).fill(1) }, /BOS/],
    ['double BOS', { tokens: Array(32000).fill(200000) }, /BOS/],
    ['HTTP failure', { fail: '/tokenize' }, /503: out of memory/],
    ['timeout', { hang: true }, /timeout/],
    ['truncated stream', { alter: () => null }, /Incomplete stream/],
    ['no first token', { fragments: false }, /streaming statistics/],
    ['duplicate final frame', { duplicate: true }, /after final/],
    ['server error', { alter: () => ({ error: { message: 'slot busy' } }) }, /slot busy/],
    ['context shift', { alter: x => ({ ...x, truncated: true }) }, /truncated=true/],
    ['missing truncation flag', { alter: x => ({ ...x, truncated: undefined }) }, /truncated=undefined/],
    ['early EOS', { alter: x => ({ ...x, stop_type: 'eos' }) }, /stop=eos/],
    ['inconsistent prompt count', { alter: x => ({ ...x, tokens_evaluated: 2049 }) }, /Expected 2048/],
    ['wrong seed', { alter: settings({ seed: 123 }) }, /seed/],
    ['EOS suppression lost', { alter: settings({ ignore_eos: false }) }, /settings/],
    ['greedy target', { alter: settings({ temperature: 0 }) }, /target sampling/],
    ['mixed draft', { alter: settings({ 'speculative.types': 'ngram-cache,draft-dflash2' }) }, /speculative decoder/],
    ['non-DFlash speculation', { alter: settings({ 'speculative.types': 'draft-simple' }) }, /speculative decoder/],
    ['prefix reuse', { alter: x => ({ ...x, timings: { ...x.timings, cache_n: 123 } }) }, /123 cached/],
    ['early stop', { alter: x => ({ ...x, timings: { ...x.timings, predicted_n: 124 } }) }, /124 generated/],
    ['bad timing', { alter: x => ({ ...x, timings: { ...x.timings, predicted_ms: 0 } }) }, /Invalid server timing/],
    ['no drafting', { alter: x => ({ ...x, timings: { ...x.timings, draft_n: 0, draft_n_accepted: 0 } }) }, /No draft/],
    ['inflated decode', { alter: timings({ predicted_per_second: 512 * 75 / 511 }) }, /rates/],
    ['counter missing', { alter: timings({ draft_n_accepted: undefined }) }, /speculative decoding counters/],
    ['too many accepted tokens', { alter: timings({ draft_n_accepted: 513 }) }, /speculative decoding counters/],
    ['long run without acceptance', { alter: x => x.tokens_evaluated === 32000 ? timings({ draft_n_accepted: 0 })(x) : x }, /No accepted/],
    ['missing counter in advertised metrics', { metrics: x => ({ ...x, spec_decode_num_drafts_total: undefined }) }, /invalid \/metrics/],
    ['concurrent workload', { metrics: x => ({ ...x, requests_processing: 1 }) }, /Other requests/],
    ['different aggregate counts', { metrics: x => ({ ...x, tokens_predicted_total: x.tokens_predicted_total * 2 }) }, /deltas/],
    ['partial fallback', { metrics: x => ({ ...x, spec_decode_num_drafts_total: x.spec_decode_num_drafts_total === 71 ? 71 : 240 }) }, /deltas/],
]) {
    test('reject ' + desc, async t => {
        const config = await mock(t, overrides);
        if (overrides.hang) config.timeoutMs = 50;
        await assert.rejects(benchmark(options(['--runs', '1']), config), message);
    });
}
