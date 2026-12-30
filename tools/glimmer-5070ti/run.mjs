// Локальный сервер Windows слушает только loopback.
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { ensureWeights, fileSha256, gsqTarget } from './weights.mjs';
import { customTargets } from './hybrid.mjs';
import { benchmark } from './bench.mjs';
import { run as testPi } from './pi-test.mjs';
import { anyProfile, basaltConfig, childPort, defaultProfile, editionName, editions, isBasaltProfile, isEdition, isSupportedFtype, preset, profile, profileEnv, profileFiles, ranking, verdict, weightMode } from './profiles.mjs';

const dir = import.meta.dirname;
const build = resolve(dir, '../../build-glimmer');
const defaultBinary = join(build, 'bin', 'llama-server.exe');
const work = join(build, 'glimmer');
const choice = join(work, 'selected.json');
const host = '127.0.0.1', port = 9931;
const origin = 'http://' + host + ':' + port;
const usage = 'node run.mjs tune | serve [profile] [--server path/to/llama-server.exe] | edition [standard | uncensored] | cvec [on | off] | answer-now [request_id] | stop | verify';
const timestamp = () => new Date().toISOString().replaceAll(':', '-');
const current = () => !stopping;
let stopping = false;

export function selectGPU(csv) {
    const rows = csv.trim().split(/\r?\n/).map(line => line.split(',').map(s => s.trim()));
    const row = rows.find(([uuid, name]) => /^GPU-[a-fA-F0-9-]+$/.test(uuid) &&
        /RTX 5070 Ti\b/i.test(name) && !/Laptop/i.test(name));
    if (!row) throw Error('Expected a desktop RTX 5070 Ti in nvidia-smi.');
    const [uuid, name, driver, total, free] = row;
    return { uuid, gpu: { name, driver, totalMiB: Number(total), initialFreeMiB: Number(free) } };
}

export function device() {
    return selectGPU(execFileSync('nvidia-smi.exe',
        ['--query-gpu=uuid,name,driver_version,memory.total,memory.free', '--format=csv,noheader,nounits'],
        { encoding: 'utf8', windowsHide: true }));
}

// WDDM может вернуть CUDA один и тот же бюджет при заметно разной физической занятости карты.
// Вне --fit остаются контекст CUDA, служебные буферы и признаки DFlash. Веса драфтера уже учтены.
export function memoryBudget(devices, freeMiB, margin) {
    const match = /CUDA0:.*RTX 5070 Ti\b.*?,\s*(\d+) MiB free\)/i.exec(devices);
    if (!match || !Number.isSafeInteger(freeMiB) || freeMiB <= 0) throw Error('Cannot measure RTX 5070 Ti memory');
    const cudaFreeMiB = Number(match[1]);
    const additionalMiB = Math.max(0, cudaFreeMiB + 512 - freeMiB);
    return { cudaFreeMiB, freeMiB, additionalMiB, fitTargetMiB: margin + additionalMiB };
}

// В mapped матрицы на CPU читаются из GGUF. Уменьшая объём на GPU, здесь действительно
// можно уменьшить commit. Сверх --fit на Windows наблюдалось до 3,3 ГиБ.
// Учитываем также кэш, инструменты и запуск других программ во время работы.
export const mappedReserveMiB = 8192;
export const mappedMinimumMiB = 6000;
export const qwen4MinimumMiB = Object.freeze({ commit: 11264, ram: 8192, vram: 7168 });

// Только стенд с чтением FFN из файла и без кэша прошлых диалогов.
// Внутри каждого сравнения бюджет карты неизменен. В обычном запуске свои пороги.
export const sharedBenchMiB = Object.freeze({ commit: 12800, ram: 11000, vram: 8192, device: 6144 });
const glimmerBenchMiB = Object.freeze({ commit: 16384, ram: 11000, vram: 10560, device: 9472 });
// Короткий экзамен Pi на занятой карте. Профиль, окно и защита от нехватки памяти те же.
const examMiB = Object.freeze({ commit: 12800, ram: 11000, vram: 6912, device: 5760 });
export function sharedBenchLimits(name, exam = false) {
    if (exam) {
        if (name !== 'glimmer') throw Error('Экзамен рассчитан на Glimmer 256K');
        return examMiB;
    }
    if (name === 'glimmer') return glimmerBenchMiB;
    const p = profile(name);
    if (!p.gsq || p.context !== 131072) throw Error('Общий стенд требует GSQ 128K или Glimmer 256K');
    return sharedBenchMiB;
}

export function sharedBenchBudget(budget, name = 'gsq', exam = false) {
    const { commit, ram, vram, device } = sharedBenchLimits(name, exam);
    if (![budget?.commitFreeMiB, budget?.ramFreeMiB, budget?.freeMiB, budget?.cudaFreeMiB].every(Number.isFinite) ||
        budget.commitFreeMiB < commit || budget.ramFreeMiB < ram || budget.freeMiB < vram ||
        budget.cudaFreeMiB - budget.fitTargetMiB < device) {
        throw Error('Недостаточный запас памяти для сравнения с чтением FFN из файла');
    }
    const fitTargetMiB = budget.cudaFreeMiB - device;
    return { ...budget, fitTargetMiB, additionalMiB: budget.additionalMiB + fitTargetMiB - budget.fitTargetMiB };
}

// Ограничение для парного замера в обычном режиме. Только увеличивает резерв
// видеопамяти. Кэш и способ переноса матриц не меняются.
export function projectBenchBudget(budget, deviceMiB) {
    if (![deviceMiB, budget?.freeMiB, budget?.cudaFreeMiB, budget?.additionalMiB, budget?.fitTargetMiB,
        budget?.ramFreeMiB, budget?.commitFreeMiB].every(x => Number.isSafeInteger(x) && x >= 0) ||
        deviceMiB < glimmerBenchMiB.device || budget.cudaFreeMiB - budget.fitTargetMiB < deviceMiB ||
        budget.freeMiB < deviceMiB + 512 + profile('glimmer').margin) {
        throw Error('Недостаточно видеопамяти для заданного бюджета Glimmer');
    }
    const fitTargetMiB = budget.cudaFreeMiB - deviceMiB;
    const capped = { ...budget, fitTargetMiB, additionalMiB: budget.additionalMiB + fitTargetMiB - budget.fitTargetMiB };
    const warning = memoryWarning(capped, 'glimmer');
    if (warning) throw Error(warning);
    return capped;
}

// При полном размещении fit завершается до печати строки с числом FFN.
export function projectBenchPlacement(memory, budget, deviceMiB) {
    if (!Number.isSafeInteger(deviceMiB) || deviceMiB < glimmerBenchMiB.device ||
        budget?.cudaFreeMiB - budget?.fitTargetMiB !== deviceMiB ||
        memory.mappedFFN !== 0 || !memory.fitWithParent || memory.fitSkippedDraft ||
        memory.gpuLayers?.[0]?.used !== 53 || !(memory.modelBuffersMiB?.CUDA0 > 0)) return false;
    if (!memory.ffn) return !memory.modelBuffersMiB.CUDA_Host;
    return memory.ffn.budgetMiB === deviceMiB && memory.ffn.total === 156 &&
        Number.isInteger(memory.ffn.host) && memory.ffn.host >= 0 && memory.ffn.host <= 156;
}

export function mappedBudget(budget) {
    if (!Number.isFinite(budget?.commitFreeMiB) || !Number.isFinite(budget.ramFreeMiB)) {
        throw Error('The mapped profile needs Windows memory counters.');
    }
    const target = Math.max(budget.fitTargetMiB, budget.cudaFreeMiB + mappedReserveMiB - budget.commitFreeMiB);
    const deviceMiB = budget.cudaFreeMiB - target;
    if (deviceMiB < mappedMinimumMiB || deviceMiB + budget.ramFreeMiB < 18500) {
        throw Error('Insufficient memory for mapped. Wait for more free RAM, VRAM or Windows commit.');
    }
    return { ...budget, fitTargetMiB: target, additionalMiB: budget.additionalMiB + target - budget.fitTargetMiB };
}

// WDDM учитывает и выделение видеопамяти в общем лимите Windows. Смотрим
// на него отдельно от физической ОЗУ. Эти значения не вычитаются из VRAM.
export function windowsMemory() {
    try {
        const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const query = '$m = Get-CimInstance -ClassName Win32_PerfRawData_PerfOS_Memory ' +
            '-Property CommittedBytes,CommitLimit,AvailableBytes -ErrorAction Stop; ' +
            '[math]::Floor($m.AvailableBytes / 1MB); [math]::Floor(($m.CommitLimit - $m.CommittedBytes) / 1MB)';
        const output = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', query],
            { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
        const values = output.trim().split(/\s+/).map(Number);
        if (values.length === 2 && values.every(x => Number.isSafeInteger(x) && x >= 0)) {
            return { ramFreeMiB: values[0], commitFreeMiB: values[1] };
        }
    } catch { /* Счётчики Windows могут быть недоступны. */ }
    console.warn('Windows memory counters unavailable.');
}

// Ориентир для предупреждения по замерам WDDM. Окончательную раскладку
// строит --fit по графу. Перенос весов в ОЗУ не освобождает лимит commit.
export function gsqMemory(name) {
    const { custom, context } = profile(name);
    // Удвоение окна добавляет 468 МиБ глобального q4_0. Локальный KV остаётся прежним.
    const extraMiB = (context === 262144 ? 468 : 0) +
        (custom ? Math.ceil((customTargets[custom].bytes - gsqTarget.bytes) / 1048576) : 0);
    return { commit: 14800 + extraMiB, workingSet: 15400 + extraMiB, minimum: 14000 + extraMiB };
}

export function memoryWarning(budget, name) {
    if (!Number.isFinite(budget?.commitFreeMiB) || !Number.isFinite(budget.ramFreeMiB)) return;
    if (isBasaltProfile(name)) {
        if (budget.commitFreeMiB < qwen4MinimumMiB.commit || budget.ramFreeMiB < qwen4MinimumMiB.ram ||
                (Number.isFinite(budget.freeMiB) && budget.freeMiB < qwen4MinimumMiB.vram)) {
            return 'Insufficient Windows memory for ' + name + '. Free MiB: RAM ' + budget.ramFreeMiB +
                ', Windows commit ' + budget.commitFreeMiB + ', VRAM ' + budget.freeMiB + '.';
        }
        return;
    }
    const p = profile(name);
    const deviceMiB = Math.max(0, budget.cudaFreeMiB - budget.fitTargetMiB);
    const commitMiB = p.gsq ? gsqMemory(name).commit : p.hybrid ? 17200 : p.mapped ? deviceMiB + mappedReserveMiB : !p.draft ? 19500 : p.ffn ? 20000 : 23500;
    const ramMiB = Math.max(p.hybrid ? 3072 : 0, (p.gsq ? gsqMemory(name).workingSet : p.hybrid ? 17800 : p.mapped ? 21000 : commitMiB) - deviceMiB);
    if (budget.commitFreeMiB < commitMiB || budget.ramFreeMiB < ramMiB) {
        return 'Low Windows memory for ' + name + '. Free / estimated MiB: RAM ' +
            budget.ramFreeMiB + ' / ' + ramMiB + ', commit ' + budget.commitFreeMiB + ' / ' + commitMiB +
            '. Loading may fail or cause paging. Wait for other workloads to finish.';
    }
}

// --load-mode none расходует общий лимит Windows и для CUDA_Host, и для CUDA0.
// Суммы тензоров двух зафиксированных GGUF в МиБ, без метаданных и ленивого входа.
// Ещё около 3 ГиБ с DFlash-2 заняли контексты, рабочие буферы и сам сервер.
export function minimumCommitMiB(name) {
    if (isBasaltProfile(name)) return qwen4MinimumMiB.commit;
    const p = profile(name);
    if (p.gsq) return gsqMemory(name).minimum;
    if (p.hybrid) return 11860 + (p.draft ? 1705 + 2435 : 1640);
    const weightsMiB = (p.lazy ? 14226 : 15589) + (p.draft ? 1785 : 0);
    return p.mapped ? mappedMinimumMiB + mappedReserveMiB : weightsMiB + (p.draft ? 3072 : 2048);
}

export function checkCommit(memory, name) {
    if (!Number.isFinite(memory?.commitFreeMiB)) return;
    const required = minimumCommitMiB(name);
    if (memory.commitFreeMiB < required) {
        throw Error('Insufficient Windows commit for ' + name + ' (' + memory.commitFreeMiB +
            ' MiB free, estimated minimum ' + required + ' MiB). Wait for other workloads to finish.' +
            (!profile(name).mapped && memory.commitFreeMiB >= mappedMinimumMiB + mappedReserveMiB
                ? ' With enough free RAM, try the slower mapped profile.' : ''));
    }
}

export function allocation(log) {
    const host = /Glimmer FFN: (\d+)\/(\d+) matrices on host, projected (\d+) MiB on device, budget (\d+) MiB/.exec(log);
    return {
        gpuLayers: [...log.matchAll(/offloaded (\d+)\/(\d+) layers to GPU/g)]
            .map(([, used, total]) => ({ used: Number(used), total: Number(total) })),
        features: /DFlash target features via (device buffer|host copies)/.exec(log)?.[1] ?? null,
        dflash2: log.includes("adding speculative implementation 'draft-dflash2'"),
        fitWithParent: log.includes('measured draft memory with the target context'),
        fitSkippedDraft: log.includes('failed to measure the memory of the extra model'),
        ffn: host ? {
            host: Number(host[1]), total: Number(host[2]), projectedMiB: Number(host[3]), budgetMiB: Number(host[4]),
        } : null,
        prefetchActive: log.includes('NVFP4 weight prefetch active on CUDA0'),
        mappedFFN: new Set([...log.matchAll(/tensor (blk\.\d+\.ffn_(?:gate|up|down)\.weight) .+lazy read enabled/g)].map(m => m[1])).size,
        mappedVisionMiB: Number(/Glimmer vision: mapped ([\d.]+) MiB read-only on CPU/.exec(log)?.[1] ?? 0),
        lazyEmbedding: log.includes('tensor token_embd.weight') && /token_embd\.weight .+lazy read enabled/.test(log),
        modelBuffersMiB: [...log.matchAll(/(CUDA\d+|CUDA_Host|CPU(?:_Mapped)?) model buffer size =\s*([\d.]+) MiB/g)]
            .reduce((buffers, [,type, size]) => {
                buffers[type] = Math.round(((buffers[type] ?? 0) + Number(size)) * 100) / 100;
                return buffers;
            }, {}),
    };
}

export function serverEnv(uuid, parent = process.env) {
    const env = Object.fromEntries(Object.entries(parent).filter(([k]) =>
        !/^(LLAMA_|GGML_|HF_TOKEN$|HUGGING_FACE_HUB_TOKEN$|PATH$)/i.test(k)));
    const path = parent.PATH || parent.Path || '';
    env.PATH = parent.CUDA_PATH ? [join(parent.CUDA_PATH, 'bin'), join(parent.CUDA_PATH, 'bin', 'x64'), path].join(';') : path;
    return { ...env, CUDA_VISIBLE_DEVICES: uuid, LLAMA_CACHE: join(work, 'empty-cache'), LLAMA_DFLASH_DEV: '1' };
}

export async function checkPort(number = port) {
    const socket = createServer();
    try {
        socket.listen({ host, port: number, exclusive: true });
        await once(socket, 'listening');
    } catch (e) {
        throw Error('Cannot use ' + host + ':' + number + ' (' + e.code + '). Stop the other router first.');
    } finally {
        if (socket.listening) await new Promise(resolve => socket.close(resolve));
    }
}

// Проверка до запуска не резервирует порт. После старта сверяем владельца
// слушающего сокета. Локализованное название состояния TCP не используется.
export function ownsListener(pid, table, number = port) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    if (table === undefined) {
        try {
            table = execFileSync(join(process.env.SystemRoot, 'System32', 'netstat.exe'), ['-ano', '-p', 'tcp'],
                { windowsHide: true, timeout: 5000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
        } catch { return false; }
    }
    return table.split(/\r?\n/).some(line => {
        const cells = line.trim().split(/\s+/);
        return cells[0] === 'TCP' && cells[1] === host + ':' + number &&
            cells[2] === '0.0.0.0:0' && cells.at(-1) === String(pid);
    });
}

// На Windows .venv\Scripts\python.exe (venvlauncher) запускает дочерний python.exe, который и держит сокет.
export function resolveListenerPid(rootPid, table, parentOf, number = port) {
    if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return 0;
    if (table === undefined) {
        try {
            table = execFileSync(join(process.env.SystemRoot, 'System32', 'netstat.exe'), ['-ano', '-p', 'tcp'],
                { windowsHide: true, timeout: 5000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
        } catch { return 0; }
    }
    let found = 0;
    for (const line of table.split(/\r?\n/)) {
        const cells = line.trim().split(/\s+/);
        if (cells[0] === 'TCP' && cells[1] === host + ':' + number && cells[2] === '0.0.0.0:0') {
            const candidate = Number(cells.at(-1));
            if (candidate === rootPid) return rootPid;
            if (Number.isSafeInteger(candidate) && candidate > 0) found = candidate;
        }
    }
    if (!found) return 0;
    if (parentOf === undefined) {
        parentOf = pid => {
            try {
                const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
                const out = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
                    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -Property ParentProcessId -ErrorAction Stop).ParentProcessId`],
                    { windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
                const ppid = Number(out);
                return Number.isSafeInteger(ppid) && ppid > 0 ? ppid : 0;
            } catch { return 0; }
        };
    }
    let cur = found;
    for (let depth = 0; depth < 3 && cur > 0; ++depth) {
        const ppid = parentOf(cur);
        if (ppid === rootPid) return found;
        cur = ppid;
    }
    return 0;
}

async function save(path, data) {
    const tmp = path + '.' + process.pid + '.tmp';
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
    await rename(tmp, path);
}

export async function readEdition(directory = work) {
    let raw;
    try { raw = await readFile(join(directory, 'edition.json'), 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return 'standard'; throw e; }
    return editionName(JSON.parse(raw)?.edition);
}

export async function saveEdition(value, directory = work) {
    const edition = editionName(value);
    await mkdir(directory, { recursive: true });
    await save(join(directory, 'edition.json'), { edition });
    return edition;
}

export async function getLoadedEdition(alias = 'glimmer-df', get = api) {
    const adapters = await get('/lora-adapters?model=' + encodeURIComponent(alias));
    if (!Array.isArray(adapters) || !adapters.length) {
        return { edition: 'standard', available: false, id: 0, scale: 0 };
    }
    const first = adapters[0];
    const id = Number(first?.id ?? 0);
    const scale = Number(first?.scale ?? 0);
    if (!Number.isSafeInteger(id) || id < 0 || !Number.isFinite(scale)) {
        throw Error('Invalid LoRA adapter state for ' + alias);
    }
    return { edition: Math.abs(scale) > 0.01 ? 'uncensored' : 'standard', available: true, id, scale };
}

function postWorker(portNumber, path, body, timeout = 10000) {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((accept, reject) => {
        const req = httpRequest({
            host, port: portNumber, path, method: 'POST', timeout,
            headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    reject(Error(path + ': HTTP ' + res.statusCode + (text ? ' ' + text : '')));
                    return;
                }
                try { accept(text ? JSON.parse(text) : {}); }
                catch (e) { reject(e); }
            });
        });
        req.on('timeout', () => req.destroy(Error(path + ': timeout')));
        req.on('error', reject);
        req.end(payload);
    });
}

export async function setLoadedEdition(value, alias = 'glimmer-df', get = api, post = postWorker) {
    const edition = editionName(value);
    const state = await getLoadedEdition(alias, get);
    if (!state.available) {
        if (edition === 'standard') return 'standard';
        throw Error('Uncensored adapter is not loaded in this server instance. Restart Glimmer once.');
    }
    const targetScale = editions[edition];
    if (state.edition === edition && Math.abs(state.scale - targetScale) < 0.01) return edition;
    const workerPort = childPort(await get('/models'), alias);
    await post(workerPort, '/lora-adapters', [{ id: state.id, scale: targetScale }]);
    const updated = await getLoadedEdition(alias, get);
    if (updated.edition !== edition) throw Error('Could not confirm edition switch to ' + edition);
    return edition;
}

// Файл с одноразовым именем адресован только этому запуску. Номер процесса из файла не используется.
export async function serviceSignal(directory, service = {}) {
    const id = randomUUID();
    const marker = join(directory, 'service.json');
    const request = join(directory, 'stop-' + id);
    await save(marker, { ...service, id });
    return {
        id,
        requested: () => existsSync(request),
        async close() {
            if (await serviceId(directory) === id) await unlink(marker);
            await unlink(request).catch(e => { if (e.code !== 'ENOENT') throw e; });
        },
    };
}

export async function serviceInfo(directory) {
    let data;
    try { data = await readFile(join(directory, 'service.json'), 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const info = JSON.parse(data);
    const { id } = info;
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
        throw Error('Invalid Glimmer service record');
    return info;
}

async function serviceId(directory) {
    return (await serviceInfo(directory))?.id;
}

// В списке аргументов дочернего сервера есть имя EXE, порт и пути GGUF.
// Для сверки сохраняем только отпечаток, без путей к файлам.
export function instanceKey(models, alias) {
    const entry = models.data?.find(x => x.id === alias);
    const args = entry?.status?.args;
    if (entry?.status?.value !== 'loaded' || !Array.isArray(args) || !args.length)
        throw Error('Cannot confirm the loaded router instance for ' + alias);
    return createHash('sha256').update(JSON.stringify(args)).digest('hex');
}

// Роутер может пережить завершение процесса с моделью. Запрос к /models не создаёт
// диалог и не занимает слот. Таймаут сам по себе не повод прерывать генерацию.
export async function watchLoaded(alias, key, active, notify, get = api, pause = wait) {
    let missed = 0, available = true, tick = 0;
    while (active()) {
        await pause(500);
        if (++tick < 20 || !active()) continue;
        tick = 0;
        const models = await get('/models', undefined, 2500).catch(() => null);
        if (!active()) break;
        const status = models?.data?.find(item => item.id === alias)?.status;
        if (status?.failed || status?.value === 'unloaded') throw Error('Glimmer model process stopped: ' + alias);
        if (status?.value === 'loaded') {
            if (instanceKey(models, alias) !== key) throw Error('Glimmer model instance changed: ' + alias);
            missed = 0;
            if (!available) notify(true);
            available = true;
        } else if (++missed >= 2 && available) {
            notify(false);
            available = false;
        }
    }
}

async function activeProfile(expectedId) {
    const info = await serviceInfo(work);
    if (!info || (expectedId && info.id !== expectedId) || !ownsListener(info.pid) ||
        profile(info.name).alias !== 'glimmer-df' ||
        instanceKey(await api('/models'), 'glimmer-df') !== info.key)
        throw Error('Expected the same running Glimmer DFlash-2 service. Start it with run.mjs serve.');
    return info;
}

export function savedProfile(data) {
    if (typeof data?.name !== 'string' || !profile(data.name).draft) throw Error('Invalid DFlash-2 profile in selected.json. Run tune or specify a profile.');
    if (data.settings && !isDeepStrictEqual(data.settings, profile(data.name))) {
        console.warn('Settings changed since tuning ' + data.name + '. Using the current profile. Run tune to update the measurement.');
    }
    return data.name;
}

export async function stopService(directory, timeout = 45000, expectedId) {
    const id = await serviceId(directory);
    if (!id) throw Error('No ready Glimmer service in this build.');
    if (expectedId && id !== expectedId) throw Error('Glimmer has restarted. The new service was left running.');
    const request = join(directory, 'stop-' + id);
    await writeFile(request, '', { flag: 'wx' }).catch(e => { if (e.code !== 'EEXIST') throw e; });
    const until = Date.now() + timeout;
    while (existsSync(request) || await serviceId(directory) === id) {
        if (Date.now() >= until) throw Error('No shutdown confirmation. Check the original terminal.');
        await wait(200);
    }
}

async function api(path, body, timeout = 5000) {
    const r = await fetch(origin + path, {
        signal: AbortSignal.timeout(timeout), redirect: 'error',
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    if (!r.ok) throw Error(path + ': HTTP ' + r.status);
    return r.json();
}

export async function ready(alias, alive, get = api, pause = wait, expectedContext = 32768) {
    const until = Date.now() + 300000;
    while (current() && alive() && Date.now() < until) {
        const info = await get('/models').catch(() => null);
        const entry = info?.data?.find(row => row.id === alias);
        if (entry?.status?.failed) throw Error('Model failed to load. See the server log for VRAM or GGUF errors.');
        if (entry?.status?.value === 'loaded') {
            const props = await get('/props?model=' + alias);
            if (props.default_generation_settings?.n_ctx !== expectedContext || props.total_slots !== 1 || props.model_alias !== alias)
                throw Error('Expected one ' + expectedContext + '-token slot for ' + alias);
            return { model_alias: props.model_alias, model_ftype: props.model_ftype, total_slots: props.total_slots,
                default_generation_settings: { n_ctx: props.default_generation_settings.n_ctx } };
        }
        await pause(500);
    }
    throw Error('Router exited or startup timed out. Inspect the log.');
}

export function basaltInstanceKey(health, pid) {
    if (health?.service !== 'basalt' || health?.loaded !== true || !health?.model) {
        throw Error('Cannot confirm the loaded Basalt instance');
    }
    return createHash('sha256').update(JSON.stringify({
        service: 'basalt', model: health.model, max_context: health.max_context, pid,
    })).digest('hex');
}

export async function basaltReady(alias, alive, get = api, pause = wait) {
    const until = Date.now() + 300000;
    while (current() && alive() && Date.now() < until) {
        const status = await get('/v1/status').catch(() => null);
        if (Array.isArray(status?.startup?.failed) && status.startup.failed.length) {
            throw Error('Basalt failed to load ' + alias + ': ' + JSON.stringify(status.startup.failed));
        }
        const health = await get('/health').catch(() => null);
        if (health?.service === 'basalt' && health.loaded === true && health.model === alias) {
            const models = await get('/v1/models');
            const entry = models?.data?.find(row => row.id === alias);
            if (entry?.status?.value !== 'loaded') throw Error('Expected loaded status for ' + alias);
            return {
                model_alias: alias, model_ftype: 'BASALT_NVFP4', total_slots: 1,
                default_generation_settings: { n_ctx: health.max_context },
            };
        }
        await pause(500);
    }
    throw Error('Basalt exited or startup timed out. Inspect the log.');
}

export async function watchBasaltLoaded(alias, pid, key, active, notify, get = api, pause = wait) {
    let missed = 0, available = true, tick = 0;
    while (active()) {
        await pause(500);
        if (++tick < 20 || !active()) continue;
        tick = 0;
        const health = await get('/health', undefined, 3000).catch(() => null);
        if (!active()) break;
        if (health?.service === 'basalt' && health.loaded === false && !health.loading) {
            throw Error('Basalt model process stopped: ' + alias);
        }
        if (health?.service === 'basalt' && health.loaded === true && health.model === alias) {
            if (basaltInstanceKey(health, pid) !== key) throw Error('Basalt model instance changed: ' + alias);
            missed = 0;
            if (!available) notify(true);
            available = true;
        } else if (++missed >= 2 && available) {
            notify(false);
            available = false;
        }
    }
}

export async function runBasaltServer(name, context) {
    context.signal?.throwIfAborted();
    const p = anyProfile(name);
    const { alias } = p;
    const basaltRoot = context.basaltRoot ?? resolve(dir, '../../../local/basalt');
    const basaltExe = join(basaltRoot, 'bin', 'basalt.exe');
    const basaltPython = join(basaltRoot, '.venv', 'Scripts', 'python.exe');
    if (!existsSync(basaltExe) || !existsSync(basaltPython)) {
        throw Error('Basalt runtime missing in local\\basalt. Check installation.');
    }
    await checkPort();
    const file = join(context.folder, name + '-' + timestamp());
    const budget = { ...windowsMemory(), freeMiB: device().gpu.initialFreeMiB };
    console.log('Memory before loading Basalt:', budget);
    const warning = memoryWarning(budget, name);
    if (warning) console.warn(warning);
    checkCommit(budget, name);
    const configPath = file + '.basalt.json';
    const expertProfile = join(work, 'qwen4-experts.prof');
    const conversationCacheDir = join(work, 'qwen4-conv-cache');
    await mkdir(conversationCacheDir, { recursive: true });
    await writeFile(configPath, basaltConfig(name, { expertProfile, conversationCacheDir, ...context.weights }, { host, port, origin }));
    const log = createWriteStream(file + '.log', { flags: 'wx' });
    await once(log, 'open');
    console.log('\n' + name + ' | ' + alias + ' | Basalt | log ' + file + '.log');
    if (context.signal?.aborted) {
        log.end();
        context.signal.throwIfAborted();
    }
    context.onStage?.('loading', { name });
    const child = spawn(basaltPython, ['-m', 'serve.server', '--config', configPath, '--engine-bin', basaltExe], {
        cwd: basaltRoot, windowsHide: true,
        env: { ...context.env, PYTHONUTF8: '1' },
        stdio: ['ignore', log, log],
    });
    const done = new Promise(resolve => {
        child.once('error', e => resolve(e.message));
        child.once('exit', (code, sig) => resolve('exit ' + (code ?? sig)));
    });
    const alive = () => !!child.pid && child.exitCode == null && child.signalCode == null;
    function close() {
        if (!alive()) return;
        if (process.platform === 'win32') {
            const r = spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
            if (r.status !== 0 && alive()) child.kill();
        } else child.kill();
    }
    function interrupt() { stopping = true; close(); }
    function cancel() { close(); }
    let signal, owned = false, serverPid = 0;
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    context.signal?.addEventListener('abort', cancel, { once: true });
    try {
        context.signal?.throwIfAborted();
        if (!child.pid) throw Error(await done);
        const props = await basaltReady(alias, alive);
        if (!alive()) throw Error(await done);
        serverPid = resolveListenerPid(child.pid);
        owned = serverPid > 0;
        if (!owned) throw Error('Cannot confirm the owner of the Basalt port.');
        const freeAfterLoadMiB = device().gpu.initialFreeMiB;
        await save(file + '.placement.json', { name, engine: 'basalt', props, budget, freeAfterLoadMiB });
        context.onStage?.('warming', { name });
        const warm = await api('/v1/chat/completions', {
            model: alias,
            messages: [{ role: 'user', content: 'Reply with ready.' }],
            max_tokens: 16,
            reasoning_effort: 'none',
            temperature: 0,
        }, 120000);
        if (!warm?.choices?.length) throw Error('Basalt warmup returned no choices.');
        if (!alive() || !ownsListener(serverPid)) throw Error('Basalt stopped during warmup.');
        const key = basaltInstanceKey(await api('/health'), serverPid);
        signal = await serviceSignal(work, { name, engine: 'basalt', alias, pid: serverPid, key, edition: 'uncensored' });
        context.onStage?.('ready', { name, id: signal.id, edition: 'uncensored' });
        console.log('Ready: ' + origin + '  |  ' + alias + '  |  uncensored (Unbound)  |  ' + p.context + '  |  Ctrl+C or node run.mjs stop');
        await watchBasaltLoaded(alias, serverPid, key, () => alive() && !signal.requested(), available => {
            console.log(available ? 'Basalt responded.' : 'Waiting for a response from Basalt.');
            context.onStage?.(available ? 'ready' : 'unavailable', { name, id: signal.id, edition: 'uncensored' });
        });
        if (!alive() && current() && !context.signal?.aborted) throw Error('Server stopped: ' + await done);
    } finally {
        if (current() && !context.signal?.aborted && owned && alive() && ownsListener(serverPid)) {
            await api('/pause', { unload: true }, 15000).catch(() => {});
        }
        close();
        await done;
        context.signal?.removeEventListener('abort', cancel);
        await signal?.close();
        await new Promise(resolve => log.end(resolve));
        process.removeListener('SIGINT', interrupt);
        process.removeListener('SIGTERM', interrupt);
    }
}

export async function runServer(name, context, job) {
    context.signal?.throwIfAborted();
    const { alias, context: expectedContext, draft, margin, ffn, prefetch, lazy, mapped, hybrid } = profile(name);
    const binary = context.binary ?? defaultBinary;
    await checkPort();
    const file = join(context.folder, name + '-' + timestamp());
    const hostMemory = context.devices && windowsMemory();
    const available = context.devices ? { ...memoryBudget(context.devices, device().gpu.initialFreeMiB, margin), ...hostMemory } : null;
    const exam = context.sharedBench === 'exam';
    const sharedBench = context.sharedBench === true || exam;
    const stockTopK = context.stockTopK === true;
    const stockVerify = context.stockVerify === true;
    if (stockVerify && (!job || name !== 'glimmer')) throw Error('Исходная проверка дерева доступна только на стенде Glimmer');
    const { deviceMiB, keepPlacement = false } = context;
    if (deviceMiB !== undefined && (!job || name !== 'glimmer' || sharedBench || stockTopK)) {
        throw Error('Фиксация бюджета доступна только на обычном стенде Glimmer');
    }
    if (keepPlacement && (!stockVerify || deviceMiB === undefined)) {
        throw Error('Для изоляции ядра нужны прежняя проверка дерева и фиксированный бюджет');
    }
    if (stockTopK && (!job || name !== 'glimmer')) throw Error('Исходный TOP_K доступен только на стенде Glimmer');
    if (sharedBench && !job) throw Error('Бюджет стенда доступен только при сравнении');
    const budget = deviceMiB !== undefined ? projectBenchBudget(available, deviceMiB) :
        sharedBench ? sharedBenchBudget(available, name, exam) : mapped ? mappedBudget(available) : available;
    if (budget) console.log('Memory before loading:', budget);
    const warning = sharedBench ? null : memoryWarning(budget, name);
    if (warning) console.warn(warning);
    if (!sharedBench) checkCommit(budget, name);
    const slotCache = context.slotCache ?? join(work, 'slot-cache');
    await mkdir(slotCache, { recursive: true });
    const weightsForPreset = { ...context.weights, slotCache };
    // Если файл заменят во время работы, слот всё равно относится к весам на момент загрузки.
    const identity = !job ? await slotIdentity(name, weightsForPreset, context.verified, context.signal) : undefined;
    await writeFile(file + '.ini', preset(name, weightsForPreset, budget?.additionalMiB, { sharedBench }));
    const log = createWriteStream(file + '.log', { flags: 'wx' });
    await once(log, 'open');
    console.log('\n' + name + ' | ' + alias + ' | log ' + file + '.log');
    if (context.signal?.aborted) {
        log.end();
        context.signal.throwIfAborted();
    }
    context.onStage?.('loading', { name });
    const child = spawn(binary, ['--host', host, '--port', String(port),
        '--models-preset', file + '.ini', '--models-max', '1', '--offline', '--no-ui', '--timeout', '7200',
        '--cors-origins', origin],
        { cwd: dirname(binary), windowsHide: true, env: profileEnv(name, context.env, { sharedBench, stockTopK, stockVerify, keepPlacement }), stdio: ['ignore', log, log] });
    const done = new Promise(resolve => {
        child.once('error', e => resolve(e.message));
        child.once('exit', (code, signal) => resolve('exit ' + (code ?? signal)));
    });
    const alive = () => !!child.pid && child.exitCode == null && child.signalCode == null;
    function close() {
        if (!alive()) return;
        // Завершаем только запущенный здесь роутер и его дочерние процессы.
        if (process.platform === 'win32') {
            const r = spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
            if (r.status !== 0 && alive()) child.kill();
        } else child.kill();
    }
    // Сигнал отдельного запуска не завершает вызывающую программу. Она может
    // дождаться памяти и передать следующий запрос запуска с новым сигналом.
    function interrupt() { stopping = true; close(); }
    function cancel() { close(); }
    let signal, owned = false;
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    context.signal?.addEventListener('abort', cancel, { once: true });
    try {
        context.signal?.throwIfAborted();
        if (!child.pid) throw Error(await done);
        context.onSpawn?.(child.pid);
        const props = await ready(alias, alive, api, wait, expectedContext);
        if (!alive()) throw Error(await done);
        owned = ownsListener(child.pid);
        if (!owned) throw Error('Cannot confirm the owner of the Glimmer port.');
        const memory = allocation(await readFile(file + '.log', 'utf8'));
        if (deviceMiB !== undefined && !projectBenchPlacement(memory, budget, deviceMiB)) {
            throw Error('Размещение Glimmer не соответствует запрошенному бюджету ' + deviceMiB + ' МиБ');
        }
        if (sharedBench && (!memory.ffn?.host || memory.ffn.budgetMiB !== sharedBenchLimits(name, exam).device ||
            memory.mappedFFN !== memory.ffn.host || !memory.modelBuffersMiB.CPU_Mapped || !memory.mappedVisionMiB)) {
            throw Error('Не подтверждено чтение FFN из файла при заданном бюджете карты');
        }
        if (Boolean(draft) !== memory.dflash2) throw Error('Wrong speculative decoder. Inspect ' + file + '.log');
        if (!isSupportedFtype(props.model_ftype)) throw Error('Expected NVFP4 or IQ3_XXS on ' + alias);
        const fullGpu = Boolean(hybrid && !memory.ffn && !memory.modelBuffersMiB.CUDA_Host);
        if (ffn && ((!memory.ffn && !fullGpu) || memory.fitSkippedDraft || !memory.fitWithParent || memory.gpuLayers[0]?.used !== 53)) {
            throw Error('FFN placement unavailable for ' + name + '. Check the build and VRAM. Try balanced or reserve.');
        }
        if (lazy && !memory.lazyEmbedding) throw Error('Lazy input embedding not enabled. Check ' + file + '.log');
        if (mapped && (!memory.mappedFFN || memory.mappedFFN !== memory.ffn.host)) {
            throw Error('Incomplete FFN mapping. Check ' + file + '.log');
        }
        if (draft && memory.fitSkippedDraft) console.warn('The draft was not included in --fit. Check memory usage.');
        if (budget) memory.budget = budget;
        memory.freeAfterLoadMiB = device().gpu.initialFreeMiB;
        await save(file + '.placement.json', { name, props, memory });
        console.log('Placement:', memory);
        if (context.weights?.refusal || context.weights?.lora) await setLoadedEdition('standard', alias);
        context.onStage?.('warming', { name });
        // Прогрев загрузчика не охватывает DFlash-2 и очередь передачи весов.
        const result = job ? await job(alias, { file, memory, pid: child.pid })
            : await benchmark({ model: alias, runs: 1 }, { warmupOnly: true, expectedContext });
        memory.prefetchActive = allocation(await readFile(file + '.log', 'utf8')).prefetchActive;
        if (ffn && !hybrid && Boolean(prefetch) !== memory.prefetchActive) {
            throw Error('Unexpected weight prefetch mode for ' + name + '. Check ' + file + '.log');
        }
        await save(file + '.placement.json', { name, props, memory, ...(!job && { warmup: result }) });
        if (job) return { ...result, props, memory };
        console.log('Warmup:', result, '| NVFP4 prefetch:', memory.prefetchActive);
        if (!alive() || !ownsListener(child.pid)) throw Error('Glimmer stopped during warmup.');
        const initialEdition = await readEdition(work).catch(() => 'standard');
        if (initialEdition === 'uncensored') await setLoadedEdition('uncensored', alias);
        if (slotCache) await restoreSlotCache(name, alias, slotCache, weightsForPreset, api, postWorker, identity).catch(e => console.warn('Slot restore skipped:', e.message));
        const key = instanceKey(await api('/models'), alias);
        signal = await serviceSignal(work, { name, pid: child.pid, key, edition: initialEdition, cvec: Boolean(weightsForPreset.cvec) });
        context.onStage?.('ready', { name, id: signal.id, edition: initialEdition });
        console.log('Ready: ' + origin + '  |  ' + alias + '  |  ' + initialEdition + '  |  ' + expectedContext + (weightsForPreset.cvec ? '  |  Partner-CVec' : '') + '  |  Ctrl+C or node run.mjs stop');
        await watchLoaded(alias, key, () => alive() && !signal.requested(), available => {
            console.log(available ? 'Glimmer responded.' : 'Waiting for a response from the Glimmer router.');
            context.onStage?.(available ? 'ready' : 'unavailable', { name, id: signal.id });
        });
        if (!alive() && current() && !context.signal?.aborted) throw Error('Server stopped: ' + await done);
    } finally {
        if (current() && !context.signal?.aborted && owned && alive() && ownsListener(child.pid)) {
            if (slotCache && !job && signal) await saveSlotCache(name, alias, slotCache, weightsForPreset, api, postWorker, identity)
                .catch(e => console.warn('Slot save skipped:', e.message));
            await api('/models/unload?wait=1', { model: alias }, 30000).catch(() => {});
        }
        close();
        await done;
        context.signal?.removeEventListener('abort', cancel);
        await signal?.close();
        await new Promise(resolve => log.end(resolve));
        process.removeListener('SIGINT', interrupt);
        process.removeListener('SIGTERM', interrupt);
    }
}

export async function tune(gpu, measure, checkpoint, select, active = current) {
    const log = { started: new Date().toISOString(), gpu, trials: [] };
    async function test(name, runs, phase) {
        if (!active()) throw Error('Interrupted');
        const trial = { name, phase, settings: profile(name) };
        try { Object.assign(trial, await measure(name, runs, phase === 'confirm')); }
        catch (e) { trial.error = e.message; console.warn(name + ': ' + e.message); }
        log.trials.push(trial);
        await checkpoint(log);
        if (!active()) throw Error('Interrupted');
        return trial;
    }
    await test('base', 1, 'baseline');
    for (const name of ['gsq32', 'balanced', 'greedy', 'short', 'split', 'cpu', 'attention', 'prefetch']) await test(name, 1, 'screen');
    if (!ranking(log.trials).length) await test('reserve', 1, 'screen');
    const contenders = ranking(log.trials);
    const confirmed = [];
    for (const candidate of contenders) {
        const result = await test(candidate.name, 3, 'confirm');
        if (!ranking([result]).length) continue;
        if (result.pi === 'pass') confirmed.push(result);
        if (confirmed.length === 2) break;
        if (result.pi === 'unavailable') break;
    }
    if (confirmed.length) {
        const [best] = ranking(confirmed);
        log.result = { name: best.name, settings: best.settings, ...verdict(best, gpu) };
        await checkpoint(log);
        await select(log.result);
        return log.result;
    }
    throw Error('No confirmed DFlash-2 + Pi profile. Previous selection kept. Inspect report.json and logs.');
}

export async function readCvecEnabled(dir = work) {
    try {
        const data = JSON.parse(await readFile(join(dir, 'cvec.json'), 'utf8'));
        return typeof data?.enabled === 'boolean' ? data.enabled : true;
    } catch (e) {
        if (e.code === 'ENOENT') return true;
        return true;
    }
}

export async function saveCvecEnabled(enabled, dir = work) {
    const value = Boolean(enabled);
    await save(join(dir, 'cvec.json'), { enabled: value });
    return value;
}

export async function slotIdentity(name, weights, verified = new Map(), signal) {
    const p = profile(name);
    const files = {};
    for (const [key, path] of Object.entries(profileFiles(p, weights))) {
        if (path) files[key] = { path, sha256: verified.get(path) ?? await fileSha256(path, signal) };
    }
    return { version: 2, name, context: p.context, kv: p.kv, swaKv: p.dflashFast ? 'f16' : p.kv, files };
}

async function slotScale(identity, alias, get) {
    if (!identity.files.refusal && !identity.files.lora) return 0;
    const live = await getLoadedEdition(alias, get);
    if (!live.available) throw Error('Сервер не подтвердил состояние адаптера');
    return live.scale;
}

export async function saveSlotCache(name, alias, slotCache, weights, get = api, post = postWorker, identity) {
    identity ??= await slotIdentity(name, weights);
    const filename = 'slot-' + name + '.bin';
    const pending = 'slot-' + name + '-' + randomUUID() + '.tmp';
    const tempPath = join(slotCache, pending);
    const workerPort = childPort(await get('/models'), alias);
    const scale = await slotScale(identity, alias, get);
    try {
        await post(workerPort, '/slots/0?action=save', { filename: pending }, 25000);
        if (scale !== await slotScale(identity, alias, get)) throw Error('Во время сохранения сменился режим модели');
        const sha256 = await fileSha256(tempPath);
        await rename(tempPath, join(slotCache, filename));
        // Если процесс прервётся между двумя заменами, старая подпись не подойдёт к новому файлу.
        await save(join(slotCache, 'slot-' + name + '.meta.json'), { identity, scale, sha256 });
    } finally {
        await rm(tempPath, { force: true });
    }
    return filename;
}

export async function restoreSlotCache(name, alias, slotCache, weights, get = api, post = postWorker, identity) {
    const filename = 'slot-' + name + '.bin';
    const binPath = join(slotCache, filename);
    const metaPath = join(slotCache, 'slot-' + name + '.meta.json');
    if (!existsSync(binPath) || !existsSync(metaPath)) return false;
    let saved;
    try { saved = JSON.parse(await readFile(metaPath, 'utf8')); }
    catch (e) { if (e instanceof SyntaxError) return false; throw e; }
    if (saved?.identity?.version !== 2) return false;
    identity ??= await slotIdentity(name, weights);
    if (!isDeepStrictEqual(saved.identity, identity) || saved.scale !== await slotScale(identity, alias, get)) return false;
    if (saved.sha256 !== await fileSha256(binPath)) return false;
    const workerPort = childPort(await get('/models'), alias);
    await post(workerPort, '/slots/0?action=restore', { filename }, 25000);
    console.log('Slot KV restored:', filename);
    return true;
}

export async function triggerAnswerNow(targetId, root = process.env.LOCALAPPDATA, post = api) {
    let body;
    if (targetId) {
        body = { request_id: targetId };
    } else {
        const sessionFile = root ? join(root, 'glimmer-5070ti', 'active-qwen4-session.txt') : '';
        const sessionId = sessionFile && existsSync(sessionFile) ? (await readFile(sessionFile, 'utf8')).trim() : '';
        if (!sessionId) throw Error('Нет активной сессии Qwen4. Укажите request_id явно: answer-now <id>.');
        body = { session_id: sessionId };
    }
    return await post('/v1/answer_now', body, 5000);
}

export async function pruneRunFolders(directory = work, keep = 15) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
    const runs = entries
        .filter(e => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T[\d.-]+Z$/.test(e.name))
        .map(e => e.name)
        .sort();
    if (runs.length <= keep) return 0;
    let removed = 0;
    for (const old of runs.slice(0, runs.length - keep)) {
        await rm(join(directory, old), { recursive: true, force: true }).catch(() => {});
        removed++;
    }
    return removed;
}

export async function main([action, ...args], { signal, onStage } = {}) {
    if (!action || action === '--help') return console.log(usage);
    const { values, positionals: [arg, ...extra] } = parseArgs({
        args, allowPositionals: true, options: { server: { type: 'string' } },
    });
    if (!['tune', 'serve', 'stop', 'verify', 'edition', 'cvec', 'answer-now'].includes(action) || extra.length ||
        (!['serve', 'edition', 'cvec', 'answer-now'].includes(action) && arg)) throw Error(usage);
    if (values.server !== undefined && (!values.server || action !== 'serve' || !arg)) throw Error(usage);
    if (values.server && (isBasaltProfile(arg) || profile(arg).mapped)) throw Error('Use ' + arg + ' with the local build only.');
    if (action === 'cvec') {
        if (!arg) {
            const enabled = await readCvecEnabled(work);
            console.log(JSON.stringify({ enabled }));
            return;
        }
        const lower = arg.trim().toLowerCase();
        if (!['on', 'off'].includes(lower)) throw Error('Используйте: cvec on | cvec off');
        const enabled = await saveCvecEnabled(lower === 'on', work);
        console.log('Partner-CVec ' + (enabled ? 'включён' : 'отключён') + ' (вступит в силу при следующем запуске Glimmer).');
        return;
    }
    if (action === 'answer-now') {
        const res = await triggerAnswerNow(arg);
        console.log('answer_now:', JSON.stringify(res));
        return;
    }
    if (action === 'edition') {
        if (!arg) {
            const saved = await readEdition(work).catch(() => 'standard');
            const info = await serviceInfo(work).catch(() => null);
            const live = info && ownsListener(info.pid)
                ? (info.engine === 'basalt' ? 'uncensored' : (await getLoadedEdition(profile(info.name).alias).catch(() => null))?.edition)
                : null;
            console.log(JSON.stringify({ saved, active: live }));
            return;
        }
        const edition = editionName(arg);
        const info = await serviceInfo(work).catch(() => null);
        if (info && ownsListener(info.pid)) {
            if (info.engine === 'basalt') {
                if (edition !== 'uncensored') throw Error('Qwen4 Unbound v2.0 is built uncensored; switch to Glimmer Lungo for standard mode.');
                console.log('Qwen4 Unbound is already uncensored.');
                return;
            }
            await setLoadedEdition(edition, profile(info.name).alias);
            await saveEdition(edition, work);
            console.log('Switched running Glimmer to ' + edition + '.');
        } else {
            await saveEdition(edition, work);
            console.log('Saved Glimmer edition: ' + edition + '.');
        }
        return;
    }
    if (action === 'stop') {
        await stopService(work);
        console.log('Glimmer stopped.');
        return;
    }
    const binary = values.server ? resolve(values.server) : defaultBinary;
    if (arg) anyProfile(arg);
    if (process.platform !== 'win32') throw Error('Use native Windows for the RTX 5070 Ti runner');
    const { uuid, gpu } = device();
    console.log(gpu);
    await pruneRunFolders(work, 15).catch(() => {});
    const folder = join(work, timestamp());
    await mkdir(folder, { recursive: true });
    if (action === 'verify') {
        const service = await activeProfile();
        const expectedContext = profile(service.name).context;
        await ready('glimmer-df', () => true, api, wait, expectedContext);
        const result = await benchmark({ model: 'glimmer-df', runs: 3 },
            { expectedContext, checkWindow: true, requireMetrics: true,
                checkpoint: row => save(join(folder, 'verify-' + row.profile + '-' + row.seed + '.json'), row) });
        await activeProfile(service.id);
        const trial = { report: result, gpu, profile: service.name };
        await save(join(folder, 'verify.json'), trial);
        await testPi('glimmer-df');
        await activeProfile(service.id);
        trial.pi = 'pass';
        await save(join(folder, 'verify.json'), trial);
        console.log(folder, verdict(trial, gpu));
        return;
    }
    await checkPort();
    const env = serverEnv(uuid);
    await mkdir(env.LLAMA_CACHE, { recursive: true });
    if (action === 'serve' && isBasaltProfile(arg)) {
        checkCommit(windowsMemory(), arg);
        signal?.throwIfAborted();
        onStage?.('checking', { name: arg });
        const weights = await ensureWeights(signal, 'qwen4');
        return runBasaltServer(arg, { folder, env, weights, signal, onStage });
    }
    if (!existsSync(binary)) throw Error('Run tools\\glimmer-5070ti\\build.cmd first.');
    const devices = execFileSync(binary, ['--list-devices'], { cwd: dirname(binary), env, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
    if (!/CUDA\d+.*5070 Ti/i.test(devices)) throw Error('RTX 5070 Ti not reported by the CUDA build: ' + devices);
    // Повторяем проверку перед каждым новым процессом, поскольку загрузка и подбор могут занять время.
    let name = arg;
    if (action === 'serve' && !name) {
        name = defaultProfile;
    }
    checkCommit(windowsMemory(), action === 'tune' ? 'gsq32' : name);
    signal?.throwIfAborted();
    onStage?.('checking', { name });
    const verified = new Map();
    const loadedWeights = await ensureWeights(signal, action === 'serve' ? weightMode(name) : 'all', verified);
    if (!process.env.GLIMMER_CVEC && !(await readCvecEnabled(work))) delete loadedWeights.cvec;
    const context = { folder, env, weights: loadedWeights, verified, binary, devices, signal, onStage };
    if (action === 'serve') {
        return runServer(name, context);
    }
    const report = join(folder, 'report.json');
    console.log('Tuning report: ' + report);
    const result = await tune(gpu, (name, runs, confirm) => runServer(name, context, async alias => {
        const phase = name + (confirm ? '-confirm' : '-screen');
        const trial = { report: await benchmark({ model: alias, runs }, {
            requireMetrics: true,
            checkpoint: row => save(join(folder, phase + '-' + row.profile + '-' + row.seed + '.json'), row),
        }) };
        if (confirm) {
            try { await testPi(alias); trial.pi = 'pass'; }
            catch (e) {
                trial.pi = /missing from PATH/i.test(e.message) ? 'unavailable' : 'failed';
                trial.piError = e.message.slice(0, 500);
                console.warn('Pi: ' + trial.piError);
            }
        }
        return trial;
    }), data => save(report, data), data => save(choice, { ...data, report }));
    console.log('Saved the fastest confirmed profile that passed Pi.', result);
    console.log('Start it with node tools/glimmer-5070ti/run.mjs serve');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    main(process.argv.slice(2)).catch(e => {
        console.error(e.message);
        process.exitCode = stopping ? 130 : 1;
    });
}
