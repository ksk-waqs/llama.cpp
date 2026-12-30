import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { allocation, basaltInstanceKey, basaltReady, checkCommit, checkPort, getLoadedEdition, instanceKey, mappedBudget, memoryBudget, memoryWarning, minimumCommitMiB, ownsListener, pruneRunFolders, readCvecEnabled, readEdition, ready, resolveListenerPid, restoreSlotCache, saveCvecEnabled, saveEdition, savedProfile, saveSlotCache, selectGPU, serverEnv, serviceSignal, setLoadedEdition, stopService, triggerAnswerNow, tune, watchBasaltLoaded, watchLoaded } from './run.mjs';
import { anyProfile, basaltConfig, childPort, defaultProfile, weightMode, editionName, isBasaltProfile, isEdition, isSupportedFtype, profile, profileEnv, profiles, preset, ranking, verdict } from './profiles.mjs';
import { accountPath, configure, legacyProvider } from './pi.mjs';
import { projectBenchBudget, projectBenchPlacement, sharedBenchBudget, sharedBenchLimits, sharedBenchMiB } from './run.mjs';

const gpu = { name: 'NVIDIA GeForce RTX 5070 Ti' };
test('Pi account directory matches the client for absolute paths and home aliases', () => {
    const home = tmpdir();
    const dir = join(home, 'custom agent');
    assert.equal(accountPath('', home), join(home, '.pi', 'agent'));
    assert.equal(accountPath('~', home), home);
    assert.equal(accountPath('~/custom agent', home), dir);
    assert.equal(accountPath(pathToFileURL(dir).href), dir);
    assert.equal(accountPath(dir), dir);
    if (process.platform === 'win32') {
        assert.equal(accountPath('~\\custom agent', home), dir);
        assert.equal(accountPath('/d/pi'), 'D:\\pi');
    }
    assert.throws(() => accountPath('relative'), /absolute/);
});
const paths = { model: 'C:\\Test Models\\NVFP4.gguf', draft: 'C:\\Models\\dflash.gguf' };

test('повреждённый профиль и base в файле подбора не заменяются другим профилем', () => {
    assert.equal(savedProfile({ name: 'prefetch' }), 'prefetch');
    for (const data of [null, {}, { name: null }, { name: 'base' }, { name: '__proto__' }]) {
        assert.throws(() => savedProfile(data));
    }
});

test('изменение настроек предупреждает о том, что сохранённая скорость может отличаться', t => {
    const warnings = t.mock.method(console, 'warn', () => {});
    const settings = profile('prefetch');
    const data = { name: 'prefetch', settings };
    assert.equal(savedProfile(data), 'prefetch');
    assert.equal(warnings.mock.callCount(), 0);
    settings.micro = 64;
    assert.equal(savedProfile(data), 'prefetch');
    assert.equal(warnings.mock.callCount(), 1);
    assert.equal(profile('prefetch').micro, 512);
});

test('отпечаток при проверке зависит от EXE и порта, пути в нём не сохраняются', () => {
    const model = 'glimmer-df';
    const models = (exe, port, value = 'loaded') => ({
        data: [{ id: model, status: { value, args: [exe, '--port', port] } }],
    });
    const key = instanceKey(models('private', '1234'), model);
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.notEqual(key, instanceKey(models('control', '1234'), model));
    assert.notEqual(key, instanceKey(models('private', '3210'), model));
    assert.throws(() => instanceKey(models('private', '1234', 'loading'), model));
    assert.throws(() => instanceKey(models('private', '1234'), 'glimmer-base'));
});

test('потеря процесса модели видна и у работающего роутера, статусы при остановке не мешают выходу', async () => {
    const alias = 'glimmer-df';
    const info = status => ({ data: [{ id: alias, status }] });
    const loaded = info({ value: 'loaded', args: ['glimmer', '9931'] });
    const key = instanceKey(loaded, alias);
    for (const state of [info({ failed: true }), info({ value: 'unloaded' }), info({ value: 'loaded', args: ['other'] })]) {
        await assert.rejects(watchLoaded(alias, key, () => true, assert.fail, async () => state, async () => {}),
            /process stopped|instance changed/);
    }
    let live = true;
    await watchLoaded(alias, key, () => live, assert.fail, async () => {
        live = false;
        return info({ failed: true });
    }, async () => {});
});

test('пропуск ответа и восстановление не прерывают диалог, опрос не занимает слот', async () => {
    const alias = 'glimmer-df';
    const ok = { data: [{ id: alias, status: { value: 'loaded', args: ['glimmer'] } }] };
    const sequence = [null, ok, null, null, null, ok, ok];
    const states = [];
    let ticks = 0;
    await watchLoaded(alias, instanceKey(ok, alias), () => ticks < 141, value => states.push(value),
        async (path, body) => {
            assert.equal(path, '/models');
            assert.equal(body, undefined);
            const response = sequence.shift();
            if (!response) throw Error('timeout');
            return response;
        }, async ms => { assert.equal(ms, 500); ticks++; });
    assert.deepEqual(states, [false, true]);
    assert.equal(sequence.length, 0);
});

test('a local connection to a different server is not proof of port ownership', async t => {
    const table = ' TCP    127.0.0.1:9931   0.0.0.0:0     LISTENING  123\n' +
        ' TCP 127.0.0.1:9931 127.0.0.1:45332 ESTABLISHED  345\n' +
        ' TCP 0.0.0.0:9931 0.0.0.0:0 LISTENING 678\n';
    assert(ownsListener(123, table));
    assert(!ownsListener(345, table));
    assert(!ownsListener(678, table));
    assert(!ownsListener(12, table));
    assert(!ownsListener(undefined, table));
    if (process.platform !== 'win32') return;
    const server = createServer();
    t.after(() => server.close());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    assert(ownsListener(process.pid, undefined, server.address().port));
});

test('stop signals only this instance and waits for the router to exit', async t => {
    const path = await mkdtemp(join(tmpdir(), 'glimmer stop-'));
    t.after(() => rm(path, {recursive: true, force: true}));
    await assert.rejects(stopService(path), /No ready/);
    const previous = await serviceSignal(path);
    const current = await serviceSignal(path);
    await assert.rejects(stopService(path, 100, previous.id), /restarted/);
    assert(!current.requested());
    await previous.close();
    let ack = false;
    const stopping = stopService(path, 5000).then(() => { ack = true; });
    for (let i = 0; i < 100 && !current.requested(); ++i) await new Promise(r => setTimeout(r, 10));
    assert(current.requested());
    assert(!previous.requested() && !ack);
    await current.close();
    await stopping;
    assert(ack && !current.requested());
    await writeFile(join(path, 'service.json'), JSON.stringify({id: '../another'}));
    await assert.rejects(stopService(path), /Invalid Glimmer/);
});
const result = (name, runs, tps, pi = 'pass') => ({
    settings: profile(name),
    report: { model: profile(name).alias, runs, seed:101, context: 32768, profiles: {
        long: { samples: Array.from({length:runs}, (_, i) => {
            const after = { outputTokens:512, proposed:207 * profile(name).draft, accepted:304, rounds:207 };
            const before = { outputTokens:0, proposed:0, accepted:0, rounds:0 };
            return { inputTokens:32000, cachedTokens:0, seed:101 + i, decodeTps:tps,
                ...after, metrics:{ before, after } };
        }), median: { decodeTps:tps, elapsedMs:20000 } },
    } }, pi,
});

test('selects only the desktop version and isolates the server environment', () => {
    const { uuid, gpu: info } = selectGPU('GPU-012, RTX 5070 Ti Laptop GPU, 1, 12288, 12000\nGPU-abc, NVIDIA GeForce RTX 5070 Ti, 2, 16303, 14950');
    assert.equal(uuid, 'GPU-abc');
    assert.equal(info.initialFreeMiB, 14950);
    assert.throws(() => selectGPU('GPU-012, RTX 5070 Ti Laptop GPU, 1, 12288, 12000'));
    const env = serverEnv(uuid, { Path:'win', LLAMA_ARG_CTX_SIZE:'512', HF_TOKEN:'secret', GGML_CUDA_DISABLE_GRAPHS:'1' });
    assert.equal(env.CUDA_VISIBLE_DEVICES, uuid);
    assert.equal(env.PATH, 'win');
    assert.equal(env.HF_TOKEN, undefined);
    assert.equal(env.LLAMA_ARG_CTX_SIZE, undefined);
    assert.equal(env.GGML_CUDA_DISABLE_GRAPHS, undefined);
});

test('WDDM adjusts the reserve using physical usage, with no second copy of the draft', () => {
    const list = 'Available devices:\r\n  CUDA0: NVIDIA GeForce RTX 5070 Ti (16275 MiB, 15037 MiB free)\r\n';
    assert.equal(memoryBudget(list, 15600, 384).fitTargetMiB, 384);
    const busy = memoryBudget(list, 13549, 384);
    assert.equal(busy.additionalMiB, 2000);
    assert.equal(busy.fitTargetMiB, 2384);
    assert.match(preset('balanced', paths, busy.additionalMiB), /fit-target = 2384\n/);
    assert.throws(() => memoryBudget(list, NaN, 384));
    assert.throws(() => memoryBudget('CPU', 1024, 384));
    assert.throws(() => preset('balanced', paths, -1));
});

test('независимые предупреждения о нехватке физической ОЗУ и лимита выделения Windows', () => {
    const ok = { cudaFreeMiB: 15037, fitTargetMiB: 2830, ramFreeMiB: 15000, commitFreeMiB: 26000 };
    assert.equal(memoryWarning(null, 'prefetch'), undefined);
    assert.equal(memoryWarning({ cudaFreeMiB: 15037 }, 'prefetch'), undefined);
    for (const name of ['prefetch', 'reserve', 'base']) {
        assert.equal(memoryWarning(ok, name), undefined);
        assert.match(memoryWarning({ ...ok, commitFreeMiB: 5500 }, name), /commit 5500/);
        assert.match(memoryWarning({ ...ok, ramFreeMiB: 2048 }, name), /RAM 2048/);
    }
    assert.match(memoryWarning({ ...ok, fitTargetMiB: 10000 }, 'reserve'), /RAM 15000/);
});

test('защита от исчерпания общего лимита работает и при свободной видеокарте', () => {
    for (const [name, need] of [['base', 17637], ['prefetch', 19083], ['attention', 19083],
            ['balanced', 20446], ['reserve', 20446], ['mapped', 14192]]) {
        const stats = { cudaFreeMiB: 15037, ramFreeMiB: 15000, commitFreeMiB: need - 1 };
        assert.throws(() => checkCommit(stats, name), new RegExp('Windows commit for ' + name + '.*' + need + ' MiB'));
        assert.doesNotThrow(() => checkCommit({ ...stats, commitFreeMiB: need }, name));
        assert.doesNotThrow(() => checkCommit(undefined, name));
        assert.doesNotThrow(() => checkCommit({ ramFreeMiB: 15000 }, name));
    }
});

test('чтение из GGUF ограничивает VRAM и по свободному лимиту Windows, и по реальной занятости карты', () => {
    const list = 'CUDA0: NVIDIA GeForce RTX 5070 Ti (16275 MiB, 15037 MiB free)';
    const available = { ...memoryBudget(list, 12000, 512), ramFreeMiB: 15300, commitFreeMiB: 14792 };
    const limited = mappedBudget(available);
    assert.equal(limited.cudaFreeMiB - limited.fitTargetMiB, 6600);
    assert.equal(limited.fitTargetMiB, limited.additionalMiB + 512);
    const enough = { ...available, commitFreeMiB: 24000 };
    assert.deepEqual(mappedBudget(enough), enough);
    assert.equal(memoryWarning(limited, 'mapped'), undefined);
    assert.throws(() => mappedBudget({ ...available, commitFreeMiB: 14191 }), /Insufficient/);
    const busy = mappedBudget({ ...available, ramFreeMiB: 12709, commitFreeMiB: 18704 });
    assert.equal(busy.cudaFreeMiB - busy.fitTargetMiB, 10512);
    assert.throws(() => mappedBudget({ ...available, ramFreeMiB: 5000 }), /Insufficient/);
    assert.throws(() => mappedBudget({ ...available, fitTargetMiB: 11500 }), /Insufficient/);
    assert.throws(() => mappedBudget({}), /counters/);
    const ini = preset('mapped', paths, limited.additionalMiB);
    assert.match(ini, /fit-target = 8437\n/);
    assert.match(ini, /threads-batch = 12\n/);
    const clean = serverEnv('GPU-abc', { LLAMA_GLIMMER_MAP_FFN: '1' });
    const env = profileEnv('mapped', clean);
    assert.equal(env.GGML_OP_OFFLOAD_MIN_BATCH, '32');
    assert.equal(env.LLAMA_GLIMMER_MAP_FFN, '1');
    assert.equal(env.LLAMA_GLIMMER_PREFETCH, undefined);
    assert.equal(profileEnv('prefetch', clean).LLAMA_GLIMMER_MAP_FFN, undefined);
    const line = 'tensor blk.10.ffn_gate.weight (size = 71 MiB) lazy read enabled\n';
    assert.equal(allocation(line + line + line.replace('gate', 'up')).mappedFFN, 2);
});

test('ускоренный профиль не меняет остальные запуски и параметры основной модели', () => {
    const clean = serverEnv('GPU-abc', {
        Path: 'win', LLAMA_GLIMMER_FIT_FFN: '1', LLAMA_GLIMMER_PREFETCH: '1', GGML_OP_OFFLOAD_MIN_BATCH: '1',
    });
    const env = profileEnv('prefetch', clean);
    assert.equal(env.LLAMA_GLIMMER_FIT_FFN, '1');
    assert.equal(env.GGML_OP_OFFLOAD_MIN_BATCH, '4');
    assert.equal(env.LLAMA_GLIMMER_PREFETCH, '1');
    assert.equal(profileEnv('attention', clean).LLAMA_GLIMMER_PREFETCH, undefined);
    for (const name of ['balanced', 'reserve', 'base']) {
        const other = profileEnv(name, clean);
        assert.equal(other.LLAMA_GLIMMER_FIT_FFN, undefined);
        assert.equal(other.LLAMA_GLIMMER_PREFETCH, undefined);
        assert.equal(other.GGML_OP_OFFLOAD_MIN_BATCH, undefined);
    }
    const ini = preset('prefetch', paths);
    for (const key of ['lazy-mode = on', 'load-mode = none', 'fit = on', 'ubatch-size = 512', 'spec-draft-n-ubatch = 128',
        'spec-draft-n-max = 7', 'spec-draft-sampling = probabilistic', 'reasoning-effort = high', 'min-p = 0.05',
        'cache-type-k = q8_0', 'cache-type-v = q8_0', 'spec-draft-type-k = q8_0', 'spec-draft-type-v = q8_0']) {
        assert.ok(ini.split('\n').includes(key), key);
    }
});

test('ускорения длинного входа и DFlash ограничены рабочим Glimmer 256K', () => {
    const clean = serverEnv('test', { GGML_CUDA_FA_NO_MMA_QUANT: '1', GGML_CUDA_GLIMMER_LONG_PREFILL: '1',
        GGML_CUDA_GLIMMER_DFLASH: '1', GGML_CUDA_GLIMMER_VERIFY: '1', LLAMA_GLIMMER_SPREAD: '1' });
    for (const name of ['glimmer','gsq','gsq256','custom11','custom58','lungo','base']) {
        const env = profileEnv(name, clean);
        assert.equal(env.GGML_CUDA_GLIMMER_LONG_PREFILL, name === 'glimmer' ? '1' : undefined);
        assert.equal(env.GGML_CUDA_GLIMMER_DFLASH, name === 'glimmer' ? '1' : undefined);
        assert.equal(env.GGML_CUDA_GLIMMER_VERIFY, name === 'glimmer' ? '1' : undefined);
        assert.equal(env.LLAMA_GLIMMER_SPREAD, name === 'glimmer' ? '1' : undefined);
        assert.equal(env.GGML_CUDA_FA_NO_MMA_QUANT, undefined);
    }
});

test('отдельно учитываются число матриц в RAM и срабатывание опережающей загрузки', () => {
    const initial = 'Glimmer FFN: 57/156 matrices on host, projected 12584 MiB on device, budget 12600 MiB\n' +
        'tensor token_embd.weight (size = 1362 MiB) lazy read enabled\n';
    const log = allocation(initial);
    assert.deepEqual(log.ffn, { host:57, total:156, projectedMiB:12584, budgetMiB:12600 });
    assert.equal(log.lazyEmbedding, true);
    assert.equal(log.prefetchActive, false);
    assert.equal(allocation(initial + 'NVFP4 weight prefetch active on CUDA0').prefetchActive, true);
    assert.equal(allocation('Glimmer FFN placement unavailable').ffn, null);
});

test('all candidates use their target context, GGUF and sampling; only baseline disables DFlash-2', () => {
    for (const name in profiles) {
        const p = profile(name);
        const ini = preset(name, p.custom ? { [p.custom]: paths.model, leanDraft: paths.draft, mmproj: 'C:/vision.gguf' } : paths);
        for (const v of ['model = C:/Test Models/NVFP4.gguf', `ctx-size = ${p.context}`,'parallel = 1',
            'fit = on',
            'temp = 0.6','top-p = 0.95','top-k = 64','min-p = 0.05','flash-attn = on','jinja = true',
            'reasoning-effort = high',`cache-type-k = ${p.kv}`,`cache-type-v = ${p.kv}`,'cache-prompt = true',
            'load-mode = none',p.custom ? 'mmproj = C:/vision.gguf' : 'no-mmproj = true',
            'verbosity = 4','cors-origins = http://127.0.0.1:9931'])
            assert.ok(ini.split('\n').includes(v));
        assert.doesNotMatch(ini, /^(?:n-)?gpu-layers =/m);
        if (name !== 'base') {
            assert.match(ini, /\[glimmer-df\]/);
            assert.match(ini, /spec-type = draft-dflash2/);
            assert.match(ini, /spec-draft-type-k = q8_0/);
            assert.match(ini, /spec-draft-type-v = q8_0/);
            assert.match(ini, /spec-draft-model = C:\/Models\/dflash.gguf/);
        } else assert.doesNotMatch(ini, /spec-draft/);
    }
    assert.throws(() => preset('toString', paths));
    assert.throws(() => preset('studio', paths));
    assert.throws(() => preset('cpu', { ...paths, draft:'x\n[other]' }));
});

test('обе сборки Glimmer сохраняют режим GSQ 128K и требуют свои веса, DFlash и зрение', () => {
    const w = { ...paths, gsq: 'base.gguf', custom11: '11.gguf', custom58: '58.gguf', leanDraft: 'lean.gguf', mmproj: 'vision.gguf' };
    const original = preset('gsq', w);
    assert.equal(defaultProfile, 'glimmer');
    assert.equal(weightMode(defaultProfile), 'custom11');
    assert.equal(minimumCommitMiB(defaultProfile), 14940);
    assert.equal(preset(defaultProfile, w), preset('gsq256', w).replace('model = base.gguf', 'model = 11.gguf'));
    assert.equal(weightMode('gsq256'), 'gsq');
    assert.equal(weightMode('gsq32'), 'gsq');
    assert.equal(weightMode('lungo'), 'lungo');
    assert.equal(weightMode('espresso'), 'espresso');
    assert.deepEqual(profileEnv(defaultProfile, {}), { ...profileEnv('gsq', {}),
        GGML_CUDA_GLIMMER_LONG_PREFILL: '1', GGML_CUDA_GLIMMER_DFLASH: '1',
        GGML_CUDA_GLIMMER_VERIFY: '1', LLAMA_GLIMMER_SPREAD: '1' });
    for (const [name, extra] of [['custom11', 472], ['custom58', 854]]) {
        assert.equal(preset(name, w), original.replace('model = base.gguf', 'model = ' + w[name]));
        assert.deepEqual(profileEnv(name, {}), profileEnv('gsq', {}));
        assert.equal(profileEnv(name, {}).LLAMA_GLIMMER_MAP_VISION, '1');
        assert.equal(minimumCommitMiB(name), 14000 + extra);
        for (const key of [name, 'leanDraft', 'mmproj']) {
            assert.throws(() => preset(name, { ...w, [key]: undefined }), /нужны собственные веса/);
        }
        assert.throws(() => checkCommit({ commitFreeMiB: 14000 + extra - 1 }, name));
    }
});

test('бюджет замера Glimmer сохраняет запас памяти и позволяет менять только ядро', () => {
    const list = 'CUDA0: RTX 5070 Ti (16275 MiB, 15037 MiB free)';
    const initial = { ...memoryBudget(list, 12968, 512), ramFreeMiB: 16128, commitFreeMiB: 31000 };
    const fixed = projectBenchBudget(initial, 10972);
    assert.equal(fixed.cudaFreeMiB - fixed.fitTargetMiB, 10972);
    assert.equal(fixed.additionalMiB - initial.additionalMiB, 972);
    assert.deepEqual(projectBenchBudget(initial, 11944), initial);
    for (const invalid of [undefined, NaN, 0, -1, 10000.1, 9471, 11945]) {
        assert.throws(() => projectBenchBudget(initial, invalid));
    }
    for (const delta of [{ ramFreeMiB: 0 }, { commitFreeMiB: 8000 }, { freeMiB: 11000 }, { cudaFreeMiB: NaN }]) {
        assert.throws(() => projectBenchBudget({ ...initial, ...delta }, 10972));
    }
    const current = profileEnv('glimmer', {});
    const kernel = profileEnv('glimmer', {}, { stockVerify: true, keepPlacement: true });
    assert.equal(current.LLAMA_GLIMMER_SPREAD, '1');
    assert.deepEqual(kernel, { ...current, GGML_CUDA_GLIMMER_VERIFY: '0' });
});

test('полное размещение на GPU подтверждается без строки FFN и только при заданном бюджете', () => {
    const full = { mappedFFN: 0, fitWithParent: true, fitSkippedDraft: false, gpuLayers: [{ used: 53 }],
        modelBuffersMiB: { CUDA0: 11500 } };
    const budget = { cudaFreeMiB: 14999, fitTargetMiB: 1350 };
    const valid = m => projectBenchPlacement({ ...full, ...m }, budget, 13649);
    assert.ok(valid({}));
    assert.ok(!projectBenchPlacement(full, budget, 13650));
    assert.ok(valid({ ffn: { total: 156, host: 2, budgetMiB: 13649 } }));
    for (const patch of [{ mappedFFN: 3 }, { fitSkippedDraft: true }, { fitWithParent: false },
        { modelBuffersMiB: { CUDA0: 11100, CUDA_Host: 10 } }, { gpuLayers: [{ used: 50 }] },
        { ffn: { host: 2, total: 156, budgetMiB: 13650 } }]) assert.ok(!valid(patch));
});

test('фиксированный бюджет стенда требует независимого запаса памяти и чтения FFN из файла', () => {
    const initial = { ...memoryBudget('CUDA0: RTX 5070 Ti (16275 MiB, 15037 MiB free)', 10400, 512),
        ramFreeMiB: sharedBenchMiB.ram, commitFreeMiB: sharedBenchMiB.commit };
    const budget = sharedBenchBudget(initial);
    assert.equal(budget.fitTargetMiB + sharedBenchMiB.device, initial.cudaFreeMiB);
    assert.equal(budget.additionalMiB + 512, budget.fitTargetMiB);
    for (const [key, min] of [['ramFreeMiB',sharedBenchMiB.ram],['commitFreeMiB',sharedBenchMiB.commit],
        ['freeMiB',sharedBenchMiB.vram]]) {
        for (const value of [undefined, NaN, min - 1]) assert.throws(() => sharedBenchBudget({ ...initial, [key]: value }));
    }
    assert.throws(() => sharedBenchBudget(null));
    assert.throws(() => sharedBenchBudget({ ...initial, cudaFreeMiB: 6000 }));
    assert.throws(() => checkCommit(budget, 'gsq'));
    const bench = { sharedBench: true };
    assert.throws(() => preset('gsq256', paths, 512, bench));
    assert.throws(() => sharedBenchLimits('gsq256'));
    const exam = sharedBenchLimits('glimmer', true);
    const small = { ...initial, freeMiB: exam.vram, cudaFreeMiB: exam.vram, fitTargetMiB: 512, additionalMiB: 0 };
    assert.equal(sharedBenchBudget(small, 'glimmer', true).fitTargetMiB, exam.vram - exam.device);
    assert.throws(() => sharedBenchBudget(small, 'glimmer'));
    assert.throws(() => sharedBenchLimits('gsq', true));
    for (const key of ['freeMiB', 'ramFreeMiB', 'commitFreeMiB']) {
        assert.throws(() => sharedBenchBudget({ ...small, [key]: small[key] - 1 }, 'glimmer', true));
    }
    assert.throws(() => sharedBenchBudget(initial, 'glimmer'));
    const limits = sharedBenchLimits('glimmer');
    const enough = { ...memoryBudget('CUDA0: RTX 5070 Ti (16275 MiB, 15037 MiB free)', limits.vram, 512),
        ramFreeMiB: limits.ram, commitFreeMiB: limits.commit };
    const full = sharedBenchBudget(enough, 'glimmer');
    assert.equal(full.fitTargetMiB + limits.device, enough.cudaFreeMiB);
    for (const key of ['ramFreeMiB','commitFreeMiB','freeMiB']) {
        assert.throws(() => sharedBenchBudget({ ...enough, [key]: enough[key] - 1 }, 'glimmer'));
    }
    const files = { ...paths, custom11: '11.gguf', leanDraft: 'lean.gguf', mmproj: 'vision.gguf' };
    const current = profileEnv('glimmer', {}, bench);
    assert.equal(current.LLAMA_GLIMMER_SPREAD, undefined);
    assert.deepEqual(profileEnv('glimmer', {}, { ...bench, stockVerify: true }),
        { ...current, GGML_CUDA_GLIMMER_VERIFY: '0' });
    assert.equal(profileEnv('glimmer', {}, { stockVerify: true }).LLAMA_GLIMMER_SPREAD, undefined);
    assert.deepEqual(profileEnv('glimmer', {}, { ...bench, stockTopK: true }),
        { ...current, GGML_CUDA_GLIMMER_DFLASH: '0' });
    assert.match(preset('glimmer', files, full.additionalMiB, bench), /ctx-size = 262144\n/);
    assert.equal(profileEnv('glimmer', {}, bench).LLAMA_GLIMMER_MAP_FFN, '1');
    assert.equal(profileEnv('glimmer', {}).LLAMA_GLIMMER_MAP_FFN, undefined);
    const ini = preset('gsq', paths, budget.additionalMiB, bench);
    assert.equal(profileEnv('gsq', {}, bench).LLAMA_GLIMMER_MAP_FFN, '1');
    assert.equal(profileEnv('gsq', {}).LLAMA_GLIMMER_MAP_FFN, undefined);
    assert.match(ini, /cache-ram = 0\n/);
    assert.match(ini, /ctx-checkpoints = 0\n/);
    assert.match(preset('gsq', paths), /ctx-checkpoints = 6\n/);
    assert.match(preset('gsq', paths), /load-mode = none\n/);
});

test('слоты разных сборок, наборов весов, зрения и активного режима несовместимы', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'glimmer-slot-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const w = Object.fromEntries(['custom11','custom58','leanDraft','mmproj','refusal','cvec'].map(k => [k, join(dir, k)]));
    for (const path of Object.values(w)) await writeFile(path, 'a');
    let scale = 0, requests = 0;
    const alias = 'glimmer-df';
    const get = async path => path === '/models'
        ? { data: [{ id: alias, status: { value: 'loaded', args: ['server','--port','58100'] } }] }
        : [{ id: 0, scale }];
    const post = async (port, path, { filename }) => {
        if (path.endsWith('save')) await writeFile(join(dir, filename), 'abc');
        else requests++;
    };
    const restore = () => restoreSlotCache('custom11', alias, dir, w, get, post);
    await saveSlotCache('custom11', alias, dir, w, get, post);
    assert.equal(await restoreSlotCache('custom58', alias, dir, w, get, post), false);
    scale = 1;
    assert.equal(await restore(), false);
    scale = 0;
    for (const key of ['custom11','leanDraft','mmproj','refusal','cvec']) {
        await writeFile(w[key], 'b');
        assert.equal(await restore(), false);
        await writeFile(w[key], 'a');
    }
    assert.equal(requests, 0);
    await assert.rejects(saveSlotCache('custom11', alias, dir, w, get, async (...args) => {
        await post(...args);
        throw Error('прерванная запись');
    }), /прерванная запись/);
    assert.equal(await restore(), true);
    assert.equal(requests, 1);
});

test('refuses to use an existing server port', async t => {
    const other = createServer();
    await new Promise(r => other.listen(0,'127.0.0.1',r));
    t.after(() => other.close());
    await assert.rejects(checkPort(other.address().port), /Cannot use/);
    assert.ok(other.listening);
});

test('waits for the exact alias, 32K and loaded status', async () => {
    let n = 0;
    const get = async path => path === '/models'
        ? { data:[{ id:'glimmer-df', status: { value:++n < 2 ? 'loading' : 'loaded' } }] }
        : { default_generation_settings:{ n_ctx:32768 }, total_slots:1, model_alias:'glimmer-df' };
    await ready('glimmer-df', () => true, get, async () => {});
    assert.equal(n, 2);
    await assert.rejects(ready('glimmer-df', () => true, async () =>
        ({data:[{id:'glimmer-df',status:{failed:true}}]})), /failed to load/);
    await assert.rejects(ready('glimmer-df', () => true, async path => path === '/models' ? get(path) : {}), /32768/);
});

test('fast baseline and bad drafts are excluded; a one-shot does not establish 100', () => {
    const fast = result('balanced', 3, 105);
    assert.equal(verdict(fast, gpu).speedGoal, true);
    assert.equal(verdict(result('short', 3, 99.99), gpu).speedGoal, false);
    assert.equal(verdict(fast, { name:'RTX 5090' }).speedGoal, false);
    assert.throws(() => verdict(result('short',1,140), gpu));
    fast.report.profiles.long.samples[0].accepted = 0;
    assert.deepEqual(ranking([fast, result('base',3,200),{error:'OOM'}]), []);
});

test('результат выше порога требует полной серии, правильных раундов и совпадения метрик', () => {
    for (const mutate of [
        p => p.samples.pop(),
        p => p.samples[0].seed++,
        p => p.samples[0].metrics = null,
        p => p.samples[0].metrics.before.rounds++,
        p => p.median.decodeTps = 200,
        p => p.samples[0].metrics.after.rounds = p.samples[0].rounds = 205,
        p => p.samples[0].metrics.after.proposed = p.samples[0].proposed = 1449 + 1,
        p => p.samples[0].metrics.after.proposed = p.samples[0].proposed = 207 - 1,
    ]) {
        const trial = result('prefetch', 3, 103);
        mutate(trial.report.profiles.long);
        assert.throws(() => verdict(trial, gpu), /confirmation/);
    }
    const treeTrial = result('glimmer', 3, 148);
    treeTrial.report.context = treeTrial.settings.context;
    for (const s of treeTrial.report.profiles.long.samples) {
        s.metrics.after.proposed = s.proposed = s.rounds * 6;
    }
    assert.equal(verdict(treeTrial, gpu).speedGoal, true);
    const trial = result('prefetch', 3, 103);
    trial.profile = 'prefetch';
    delete trial.settings;
    assert.equal(verdict(trial, gpu).speedGoal, true);
});

test('tuning recovers after OOM and a tool failure, keeps slower valid result', async () => {
    const logs = [];
    let saved;
    const scores = { base:300, espresso:0, balanced:180, greedy:88, short:65, split:130, cpu:50 };
    const chosen = await tune(gpu, async (name,runs) => {
        if (name === 'balanced') throw Error('mock OOM');
        return result(name,runs,scores[name],name === 'split' ? 'failed' : 'pass');
    }, log => logs.push(structuredClone(log)), x => { saved = x; });
    assert.equal(chosen.name,'greedy');
    assert.equal(chosen.speedGoal,false);
    assert.deepEqual(saved,chosen);
    assert.equal(logs.at(-1).trials.at(-1).report.runs,3);
});

test('emergency margin runs only if needed; no selection when all Pi tests fail', async () => {
    const used = [];
    await assert.rejects(tune(gpu, async (name,runs) => {
        used.push(name);
        return result(name,runs,name === 'reserve' ? 120 : 0, 'failed');
    }, () => {}, () => assert.fail()), /Previous selection kept/);
    assert.equal(used.at(-1),'reserve');
});

test('Pi setup preserves other providers and is idempotent; reject conflicts', async t => {
    const root = await mkdtemp(join(tmpdir(), 'glimmer-config-'));
    t.after(() => rm(root, {recursive:true,force:true}));
    const file = join(root, 'models.json');
    await writeFile(file, JSON.stringify({providers:{original:{api:'original'}}}));
    await configure(root, join(root, 'backups'));
    const first = await readFile(file,'utf8');
    await configure(root, join(root, 'backups'));
    assert.equal(first, await readFile(file,'utf8'));
    const data = JSON.parse(first);
    assert.equal(data.providers.original.api, 'original');
    assert.equal(data.providers['glimmer-local'].models[0].contextWindow,profile(defaultProfile).context);
    const settings = JSON.parse(await readFile(join(root,'settings.json')));
    assert.equal(settings.compaction.modelOverrides['glimmer-local/glimmer-df'].reserveTokens,16384);
    await writeFile(file,'{"providers":{"glimmer-local":{}}}');
    await assert.rejects(configure(root), /unchanged/);
});

test('Pi settings lock leaves an existing account intact and releases only our own lock', async t => {
    const root = await mkdtemp(join(tmpdir(), 'glimmer locked-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const initial = '{"providers":{"keep":{}}}\n';
    await writeFile(join(root, 'models.json'), initial);
    await writeFile(join(root, 'settings.json'), '{}');
    await mkdir(join(root, 'settings.json.lock'));
    await assert.rejects(configure(root), { code: 'EEXIST' });
    assert.equal(await readFile(join(root, 'models.json'), 'utf8'), initial);
    assert.equal(await readFile(join(root, 'settings.json'), 'utf8'), '{}');
    assert.deepEqual((await readdir(root)).sort(), ['models.json', 'settings.json', 'settings.json.lock']);
});

test('Pi setup validates both files before writing or making backups', async t => {
    const root = await mkdtemp(join(tmpdir(), 'glimmer incomplete-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'settings.json'), '{ bad json');
    await assert.rejects(configure(root), /Cannot parse settings.json/);
    assert.deepEqual(await readdir(root), ['settings.json']);
});

test('retain placement diagnostics without logging prompt text or filenames', () => {
    const r = allocation('DFlash target features via device buffer\noffloaded 48/53 layers to GPU\n' +
        'measured draft memory with the target context\noffloaded 5/5 layers to GPU\nprivate');
    assert.deepEqual(r.gpuLayers, [{used:48,total:53},{used:5,total:5}]);
    assert.equal(r.features, 'device buffer');
    assert.equal(r.fitWithParent, true);
    assert.equal(r.dflash2, false);
    assert.equal(allocation("adding speculative implementation 'draft-dflash2'").dflash2, true);
    assert.equal(r.fitSkippedDraft, false);
    assert.ok(!JSON.stringify(r).includes('private'));
});

test('compare confirmed medians of the two leading profiles', async () => {
    const confirmed = [];
    const choice = await tune(gpu, async (name, runs, confirm) => {
        if (confirm) confirmed.push(name);
        const scores = { balanced: confirm ? 59 : 67, greedy: 62, short: 55, split: 45, cpu: 40 };
        return result(name, runs, scores[name] ?? 1);
    }, () => {}, () => {});
    assert.deepEqual(confirmed, ['balanced', 'greedy']);
    assert.equal(choice.name, 'greedy');
    assert.deepEqual(choice.settings, profile('greedy'));
    assert.equal(choice.decodeTps, 62);
});

test('edition persistence, preset LoRA standby option and live worker scale switching', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'glimmer-edition-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    assert.equal(await readEdition(dir), 'standard');
    assert.equal(await saveEdition('uncensored', dir), 'uncensored');
    assert.equal(await readEdition(dir), 'uncensored');
    assert.ok(isEdition('standard') && isEdition('UNCENSORED') && !isEdition('other'));
    assert.throws(() => editionName('other'), /Unknown edition/);

    const iniWithRefusal = preset('gsq', { ...paths, gsq: 'C:\\Models\\GSQ.gguf', refusal: 'C:\\Models\\refusal-direction.gguf' });
    assert.ok(iniWithRefusal.split('\n').includes('refusal-vector = C:/Models/refusal-direction.gguf'));
    assert.ok(!iniWithRefusal.includes('lora ='));

    const iniWithLora = preset('prefetch', { ...paths, lora: 'C:\\Models\\uncensored.gguf' });
    assert.ok(iniWithLora.split('\n').includes('lora = C:/Models/uncensored.gguf'));

    let scale = 0;
    const posted = [];
    const models = { data: [{ id: 'glimmer-df', status: { value: 'loaded', args: ['llama-server.exe', '--port', '58123'] } }] };
    assert.equal(childPort(models, 'glimmer-df'), 58123);
    const mockGet = async path => path === '/models' ? models : [{ id: 0, scale }];
    const mockPost = async (portNumber, path, body) => {
        posted.push({ portNumber, path, body });
        scale = body[0].scale;
        return { success: true };
    };
    assert.equal((await getLoadedEdition('glimmer-df', mockGet)).edition, 'standard');
    assert.equal(await setLoadedEdition('uncensored', 'glimmer-df', mockGet, mockPost), 'uncensored');
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0], { portNumber: 58123, path: '/lora-adapters', body: [{ id: 0, scale: 1.0 }] });
    assert.equal(await setLoadedEdition('uncensored', 'glimmer-df', mockGet, mockPost), 'uncensored');
    assert.equal(posted.length, 1);
    assert.equal(await setLoadedEdition('standard', 'glimmer-df', mockGet, mockPost), 'standard');
    assert.equal(scale, 0);
});

test('espresso profile targets hybrid GGUF, enables lossless DFlash-2 speedups and lowers Windows commit requirement', () => {
    const env = profileEnv('espresso', serverEnv('GPU-abc', { Path: 'win' }));
    assert.equal(env.LLAMA_GLIMMER_FIT_FFN, '1');
    assert.equal(env.LLAMA_GLIMMER_PREFETCH, '1');
    assert.equal(env.LLAMA_ISWA_F16_SWA, '1');
    assert.equal(profileEnv('prefetch', serverEnv('GPU-abc', { Path: 'win' })).LLAMA_ISWA_F16_SWA, undefined);
    assert.equal(env.LLAMA_DFLASH_SWA_BOUND, '1');
    assert.equal(env.LLAMA_DFLASH_SWA_SKIP_PREFILL, '1');
    assert.equal(env.LLAMA_DFLASH_DEFER_INJECT, '1');
    assert.equal(env.LLAMA_DFLASH2_PROB_TEMP_SCALE, '0.85');
    assert.equal(env.LLAMA_DFLASH2_PROB_TOP_P, '0.95');
    assert.equal(env.LLAMA_DFLASH2_BELLMAN_GAMMA, '0.95');
    assert.equal(minimumCommitMiB('espresso'), 16000);
    assert.equal(minimumCommitMiB('lungo'), 16000);

    const ini = preset('espresso', { ...paths, espresso: 'C:\\Models\\Espresso.gguf' });
    assert.ok(ini.split('\n').includes('model = C:/Models/Espresso.gguf'));
    assert.ok(ini.split('\n').includes('spec-draft-n-max = 15'));
    assert.ok(ini.split('\n').includes('spec-draft-n-ubatch = 256'));

    const lungoIni = preset('lungo', {
        ...paths,
        lungo: 'C:\\Models\\Lungo.gguf',
        leanDraft: 'C:\\Models\\dflash-Lean.gguf',
        mmproj: 'C:\\Models\\mmproj-Q4_K_M.gguf',
    });
    assert.ok(lungoIni.split('\n').includes('model = C:/Models/Lungo.gguf'));
    assert.ok(lungoIni.split('\n').includes('spec-draft-model = C:/Models/dflash-Lean.gguf'));
    assert.ok(lungoIni.split('\n').includes('mmproj = C:/Models/mmproj-Q4_K_M.gguf'));
    assert.ok(lungoIni.split('\n').includes('mmproj-offload = false'));
    assert.ok(!lungoIni.split('\n').includes('no-mmproj = true'));
});

test('Basalt Qwen4 Unbound profile, readiness, health watcher and Pi v1 migration', async t => {
    assert.ok(isBasaltProfile('qwen4') && !isBasaltProfile('lungo'));
    const q = anyProfile('qwen4');
    assert.equal(q.alias, 'qwen4-unbound');
    assert.equal(q.context, 262144);
    assert.equal(minimumCommitMiB('qwen4'), 11264);

    const cfg = JSON.parse(basaltConfig('qwen4', {
        qwen4: 'C:\\Models\\Qwen4-Unbound.basalt',
        expertProfile: 'C:\\Cache\\qwen4-experts.prof',
        conversationCacheDir: 'C:\\Cache\\qwen4-conv',
    }));
    assert.equal(cfg.version, 2);
    assert.equal(cfg.models[0].alias, 'qwen4-unbound');
    assert.equal(cfg.models[0]['max-context'], 262144);
    assert.equal(cfg.models[0].kv, 'nvfp4');
    assert.equal(cfg.models[0]['ple-row-cache'], 65536);
    assert.equal(cfg.models[0]['suffix-draft'], 6);
    assert.equal(cfg.models[0].vision, 'dynamic');
    assert.equal(cfg.models[0]['media-cache'], true);
    assert.equal(cfg.models[0]['script-filter'], 'auto');
    assert.equal(cfg.models[0]['answer-room'], 'auto');
    assert.equal(cfg.models[0]['thinking-loop-tokens'], 256);
    assert.equal(cfg.models[0]['expert-profile-save'], 'C:\\Cache\\qwen4-experts.prof');
    assert.equal(cfg.models[0]['conversation-cache-disk-mib'], 4096);
    assert.equal(cfg.models[0]['conversation-cache-dir'], 'C:\\Cache\\qwen4-conv');
    assert.equal(cfg.models[0].temperature, 0.6);
    assert.equal(cfg.models[0]['min-p'], 0.03);
    assert.equal(cfg.models[0]['ram-reserve-mib'], 1536);
    assert.equal(cfg.server.port, 9931);
    assert.equal(cfg.server['thinking-temperature'], 0.85);
    assert.equal(cfg.server['force-call-on-reopen'], true);

    let step = 0;
    const healthLoaded = { service: 'basalt', loaded: true, loading: false, model: 'qwen4-unbound', max_context: 262144 };
    const props = await basaltReady('qwen4-unbound', () => true, async path => {
        if (path === '/v1/status') return { startup: { state: 'ready', failed: [] } };
        if (path === '/health') return ++step < 2 ? { ...healthLoaded, loaded: false, loading: true } : healthLoaded;
        return { data: [{ id: 'qwen4-unbound', status: { value: 'loaded' } }] };
    }, async () => {});
    assert.equal(props.model_alias, 'qwen4-unbound');
    assert.equal(props.default_generation_settings.n_ctx, 262144);

    const key = basaltInstanceKey(healthLoaded, 4242);
    assert.notEqual(key, basaltInstanceKey(healthLoaded, 4243));
    await assert.rejects(watchBasaltLoaded('qwen4-unbound', 4242, key, () => true, () => {},
        async () => ({ service: 'basalt', loaded: false, loading: false }), async () => {}), /process stopped/);

    const sampleNetstat = '  TCP    127.0.0.1:9931         0.0.0.0:0              LISTENING       7788\r\n';
    assert.equal(resolveListenerPid(7788, sampleNetstat, () => 0), 7788);
    assert.equal(resolveListenerPid(7700, sampleNetstat, pid => (pid === 7788 ? 7700 : 0)), 7788);
    assert.equal(resolveListenerPid(9999, sampleNetstat, pid => (pid === 7788 ? 7700 : 0)), 0);

    const root = await mkdtemp(join(tmpdir(), 'glimmer-pi-v1-upgrade-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'models.json'), JSON.stringify({ providers: { 'glimmer-local': legacyProvider() } }));
    await writeFile(join(root, 'settings.json'), JSON.stringify({
        compaction: { modelOverrides: { 'glimmer-local/glimmer-df': { reserveTokens: 8192, keepRecentTokens: 8192 } } },
    }));
    await configure(root, join(root, 'backups'));
    const upgraded = JSON.parse(await readFile(join(root, 'models.json'), 'utf8'));
    assert.deepEqual(upgraded.providers['glimmer-local'].models.map(m => m.id), ['glimmer-df', 'qwen4-unbound']);
    assert.deepEqual(upgraded.providers['glimmer-local'].models[0].input, ['text', 'image']);
    assert.equal(upgraded.providers['glimmer-local'].models[0].contextWindow, profile(defaultProfile).context);
    const upgradedSettings = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));
    assert.equal(upgradedSettings.compaction.modelOverrides['glimmer-local/glimmer-df'].reserveTokens, 16384);
    assert.equal(upgradedSettings.compaction.modelOverrides['glimmer-local/qwen4-unbound'].reserveTokens, 16384);
});

test('GSQ-RCO 128K and 256K profiles, IQ3_XXS ftype validation and 128K ready checks', async () => {
    assert.equal(minimumCommitMiB('gsq'), 14000);
    assert.equal(minimumCommitMiB('gsq256'), 14468);
    assert.equal(minimumCommitMiB('gsq32'), 14000);
    for (const ftype of ['NVFP4', '(guessed) NVFP4', 'IQ3_XXS', 'IQ3_XXS - 3.0625 bpw', 'mostly IQ3_XXS - 3.0625 bpw']) {
        assert.ok(isSupportedFtype(ftype), ftype);
    }
    assert.ok(!isSupportedFtype('Q4_0') && !isSupportedFtype(''));

    const gsqWeights = {
        ...paths,
        gsq: 'C:\\Models\\GSQ-RCO-IQ3_XXS.gguf',
        leanDraft: 'C:\\Models\\dflash-Lean.gguf',
        mmproj: 'C:\\Models\\mmproj-Q8_0.gguf',
        refusal: 'C:\\Models\\refusal-direction.gguf',
    };
    const ini128 = preset('gsq', gsqWeights);
    for (const line of [
        'model = C:/Models/GSQ-RCO-IQ3_XXS.gguf',
        'spec-draft-model = C:/Models/dflash-Lean.gguf',
        'mmproj = C:/Models/mmproj-Q8_0.gguf',
        'refusal-vector = C:/Models/refusal-direction.gguf',
        'ctx-size = 131072',
        'cache-type-k = q4_0',
        'cache-type-v = q4_0',
        'cache-ram = 8192',
        'ctx-checkpoints = 6',
        'checkpoint-min-step = 16384',
    ]) {
        assert.ok(ini128.split('\n').includes(line), line);
    }
    const ini256 = preset('gsq256', {
        ...gsqWeights,
        cvec: 'C:\\Models\\Partner-CVec.gguf',
        slotCache: 'C:\\Cache\\slot-cache',
    });
    assert.ok(ini256.split('\n').includes('ctx-size = 262144'));
    assert.ok(ini256.split('\n').includes('cache-type-k = q4_0'));
    assert.ok(ini256.split('\n').includes('control-vector = C:/Models/Partner-CVec.gguf'));
    assert.ok(ini256.split('\n').includes('slot-save-path = C:/Cache/slot-cache'));

    const props128 = await ready('glimmer-df', () => true, async path => path === '/models'
        ? { data: [{ id: 'glimmer-df', status: { value: 'loaded' } }] }
        : { default_generation_settings: { n_ctx: 131072 }, total_slots: 1, model_alias: 'glimmer-df', model_ftype: 'IQ3_XXS - 3.0625 bpw' },
        async () => {}, 131072);
    assert.equal(props128.default_generation_settings.n_ctx, 131072);

    const logRoot = await mkdtemp(join(tmpdir(), 'glimmer-prune-'));
    try {
        await mkdir(join(logRoot, 'slot-cache'));
        await writeFile(join(logRoot, 'edition.json'), '{}');
        for (let i = 1; i <= 5; i++) {
            await mkdir(join(logRoot, `2026-12-2${i}T10-00-00.000Z`));
        }
        assert.equal(await pruneRunFolders(logRoot, 3), 2);
        assert.deepEqual((await readdir(logRoot)).sort(), [
            '2026-12-23T10-00-00.000Z',
            '2026-12-24T10-00-00.000Z',
            '2026-12-25T10-00-00.000Z',
            'edition.json',
            'slot-cache',
        ]);
    } finally {
        await rm(logRoot, { recursive: true, force: true });
    }
});

test('cvec persistence, slot-cache save/restore metadata guard and answer-now trigger', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'glimmer-p2-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    assert.equal(await readCvecEnabled(dir), true);
    assert.equal(await saveCvecEnabled(false, dir), false);
    assert.equal(await readCvecEnabled(dir), false);
    assert.equal(await saveCvecEnabled(true, dir), true);
    assert.equal(await readCvecEnabled(dir), true);

    const slotDir = join(dir, 'slot-cache');
    await mkdir(slotDir, { recursive: true });
    const models = { data: [{ id: 'glimmer-df', status: { value: 'loaded', args: ['llama-server.exe', '--port', '59100'] } }] };
    const calls = [];
    const mockGet = async () => models;
    const mockPost = async (portNumber, path, body) => {
        calls.push({ portNumber, path, body });
        if (path.includes('action=save')) await writeFile(join(slotDir, body.filename), 'SLOT');
        return { ok: true };
    };
    const w = { gsq: join(dir, 'GSQ.gguf'), cvec: join(dir, 'CVec.gguf'), leanDraft: join(dir, 'draft.gguf') };
    for (const path of Object.values(w)) await writeFile(path, 'A');
    assert.equal(await saveSlotCache('gsq', 'glimmer-df', slotDir, w, mockGet, mockPost), 'slot-gsq.bin');
    assert.equal(await restoreSlotCache('gsq', 'glimmer-df', slotDir, w, mockGet, mockPost), true);
    assert.equal(await restoreSlotCache('gsq', 'glimmer-df', slotDir, { ...w, cvec: '' }, mockGet, mockPost), false);
    for (const path of Object.values(w)) {
        await writeFile(path, 'B');
        assert.equal(await restoreSlotCache('gsq', 'glimmer-df', slotDir, w, mockGet, mockPost), false);
        await writeFile(path, 'A');
    }
    await writeFile(join(slotDir, 'slot-gsq.bin'), 'BROK');
    assert.equal(await restoreSlotCache('gsq', 'glimmer-df', slotDir, w, mockGet, mockPost), false);
    await writeFile(join(slotDir, 'slot-gsq.meta.json'), JSON.stringify({ name: 'gsq', ...w }));
    assert.equal(await restoreSlotCache('gsq', 'glimmer-df', slotDir, w, mockGet, mockPost), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].path, '/slots/0?action=save');
    assert.equal(calls[1].path, '/slots/0?action=restore');

    await mkdir(join(dir, 'glimmer-5070ti'), { recursive: true });
    await writeFile(join(dir, 'glimmer-5070ti', 'active-qwen4-session.txt'), 'pi-sess-42\n');
    const sent = [];
    const mockApi = async (path, body) => { sent.push({ path, body }); return { object: 'answer_now', request_id: 'chatcmpl-1', state: 'thinking' }; };
    await triggerAnswerNow(undefined, dir, mockApi);
    await triggerAnswerNow('chatcmpl-99', dir, mockApi);
    assert.deepEqual(sent, [
        { path: '/v1/answer_now', body: { session_id: 'pi-sess-42' } },
        { path: '/v1/answer_now', body: { request_id: 'chatcmpl-99' } },
    ]);
});
