// Быстрая проверка целостности стека после обновлений Pi, Orca, Windows или исходников Glimmer.
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup, syncExtension } from './agent-setup.mjs';
import { accountPath, configure } from './pi.mjs';
import { target, gsqTarget, leanDrafter, qwen4Basalt, refusalVector, visionProjector } from './weights.mjs';
import { customTargets } from './hybrid.mjs';
import { defaultProfile, profile, isBasaltProfile } from './profiles.mjs';
import { serviceInfo, ownsListener } from './run.mjs';

const toolsDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(toolsDir, '../../..');

const testFiles = [
    join(toolsDir, 'agent.test.mjs'),
    join(toolsDir, 'knowledge.test.mjs'),
    join(toolsDir, 'web.test.mjs'),
    join(toolsDir, 'blender.test.mjs'),
    join(toolsDir, 'workstation.test.mjs'),
    join(toolsDir, 'run.test.mjs'),
    join(toolsDir, 'agent-setup.test.mjs'),
    join(toolsDir, 'weights.test.mjs'),
    join(toolsDir, 'pi.test.mjs'),
    join(toolsDir, 'pi-test.test.mjs'),
    join(toolsDir, 'bench.test.mjs'),
    join(toolsDir, 'eval-tasks.test.mjs'),
    join(rootDir, 'local/bench/compare.test.mjs'),
    join(rootDir, 'local/bench/exam.test.mjs'),
    join(rootDir, 'local/bench/audit.test.mjs'),
    join(rootDir, 'local/desktop/orca.test.mjs'),
].filter(existsSync);

let failed = false;
function report(ok, label, detail = '') {
    console.log((ok ? 'OK  ' : 'ERR ') + label + (detail ? ' — ' + detail : ''));
    if (!ok) failed = true;
}

// 1. Синхронизация конфигов Pi и установленного расширения glimmer-local
const piRoot = accountPath(process.env.PI_CODING_AGENT_DIR);
try {
    // Во время работы вспомогательного профиля не меняем размер его окна в Pi.
    const service = await serviceInfo(join(rootDir, 'llama.cpp/build-glimmer/glimmer'));
    const name = service?.name && !isBasaltProfile(service.name) && ownsListener(service.pid)
        ? service.name : defaultProfile;
    await configure(piRoot, undefined, profile(name).context);
    const synced = await syncExtension(piRoot);
    const st = await setup('status', piRoot);
    const ok = (st.state === 'установлено' && st.matchesSource === true && !st.issues?.length) || st.state === 'отключено';
    report(ok, 'Pi и glimmer-local', st.state === 'установлено'
        ? `${synced.state}, файлы совпадают с исходниками (${st.target})`
        : `${st.state}${st.issues?.length ? ': ' + st.issues.join('; ') : ''}`);
} catch (e) {
    report(false, 'Pi и glimmer-local', e.message);
}

// 2. Бинарники движков и панели
const binaries = [
    ['llama-server.exe', join(rootDir, 'llama.cpp/build-glimmer/bin/llama-server.exe'), true],
    ['Glimmer.exe', join(rootDir, 'local/desktop/Glimmer.exe'), true],
    ['Memory.exe', join(rootDir, 'local/desktop/Memory.exe'), true],
    ['CUDA runtime', join(rootDir, 'local/cuda/bin'), true],
    ['Basalt (Qwen4 Турбо)', join(rootDir, 'local/basalt/bin/basalt.exe'), false],
];
for (const [label, path, required] of binaries) {
    const ok = existsSync(path);
    if (ok || required) report(ok, label, ok ? 'на месте' : 'не найден: ' + path);
}

// 3. Размеры основных весов (мгновенная проверка по stat без долгого чтения GGUF)
const weightsDir = process.env.GLIMMER_WEIGHTS ||
    join(process.env.LOCALAPPDATA || join(homedir(), '.cache'), 'glimmer-5070ti', 'weights');
const primary = customTargets[profile(defaultProfile).custom];
const localPath = spec => process.env[spec.variable] || join(weightsDir, spec.filename);
const canBuild = !process.env[primary.variable] && !existsSync(localPath(primary)) &&
    [gsqTarget, target].every(spec => existsSync(localPath(spec)));
if (canBuild) console.log('INFO Glimmer соберётся из двух исходных файлов при запуске.');
const weightSpecs = [
    ...(canBuild ? [['GSQ', gsqTarget, true], ['NVFP4', target, true]]
        : [['Glimmer ' + (profile(defaultProfile).context / 1024) + 'K', primary, true]]),
    ['DFlash-2 Lean', leanDrafter, true],
    ['Vision mmproj (Q8_0)', visionProjector, true],
    ['Refusal vector', refusalVector, true],
    ['Qwen4 Unbound (Basalt)', qwen4Basalt, false],
];
for (const [label, spec, required] of weightSpecs) {
    const p = localPath(spec);
    let size = -1;
    try { size = statSync(p).size; } catch {}
    if (size === spec.bytes) {
        const formatted = size >= 100 * 1024 * 1024
            ? `${(size / (1024 ** 3)).toFixed(2)} ГиБ`
            : `${(size / (1024 ** 2)).toFixed(2)} МиБ`;
        report(true, 'Веса ' + label, formatted);
    } else if (required || size >= 0) {
        report(false, 'Веса ' + label, size < 0 ? 'не найден ' + p : `размер ${size} вместо ${spec.bytes}`);
    }
}

// 4. Полный прогон модульных тестов
const run = spawnSync(process.execPath, ['--test', ...testFiles], {
    cwd: rootDir, encoding: 'utf8', windowsHide: true, timeout: 60000,
});
const out = (run.stdout || '') + '\n' + (run.stderr || '');
const passMatch = /(?:ℹ |# )?pass (\d+)/.exec(out);
const failMatch = /(?:ℹ |# )?fail (\d+)/.exec(out);
const testsOk = run.status === 0 && Number(failMatch?.[1] ?? 1) === 0;
report(testsOk, 'Модульные тесты', testsOk
    ? `пройдено ${passMatch?.[1] ?? '?'} тестов, сбоев 0`
    : `код ${run.status}, проверьте вывод node --test`);
if (!testsOk) console.error(out.slice(-2000));

if (failed) {
    process.exitCode = 1;
    console.error('\nПроверка стека обнаружила проблемы.');
} else {
    console.log('\nСтек Glimmer + Pi исправен и защищён от рассинхронизации.');
}
