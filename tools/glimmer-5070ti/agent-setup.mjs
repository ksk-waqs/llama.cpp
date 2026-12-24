// Расширение Pi 1.10.0. Незавершённые и предыдущие версии Pi не должен загружать.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accountPath, provider } from './pi.mjs';

const source = join(dirname(fileURLToPath(import.meta.url)), 'agent');
const manifest = '.glimmer-local.json';
const usage = 'Использование: node agent-setup.mjs install|status|disable';

async function info(path) {
    try { return await fs.lstat(path, { bigint: true }); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
}

// Проверяем также предков, в том числе соединения каталогов Windows (junction).
async function directory(path) {
    const parent = dirname(path);
    if (parent !== path && !await directory(parent)) return false;
    const stat = await info(path);
    if (!stat) return false;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Нужен каталог без ссылок: ' + path);
    return true;
}

async function read(path) {
    const stat = await info(path);
    if (!stat?.isFile() || stat.nlink !== 1n) throw Error('Нужен обычный файл без ссылок: ' + path);
    const file = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const open = await file.stat({ bigint: true });
        if (open.dev !== stat.dev || open.ino !== stat.ino || open.nlink !== 1n)
            throw Error('Файл изменился во время проверки: ' + path);
        return await file.readFile();
    } finally { await file.close(); }
}

async function checkModel(root) {
    const bytes = await read(join(root, 'models.json'));
    let config;
    try { config = JSON.parse(bytes.toString().replace(/^\uFEFF/, '')); }
    catch { throw Error('Не удалось разобрать models.json. Проверьте формат JSON.'); }
    const expected = provider();
    const local = config?.providers?.['glimmer-local'];
    const list = Array.isArray(local?.models) ? local.models : null;
    const ids = list?.map(m => m?.id);
    const valid = list && new Set(ids).size === list.length &&
        expected.models.every(exp => {
            const matches = list.filter(m => m?.id === exp.id);
            const [model] = matches;
            return matches.length === 1 &&
                (model.api ?? local.api) === expected.api &&
                (model.baseUrl ?? local.baseUrl) === expected.baseUrl;
        });
    if (!valid) {
        throw Error('Проверьте models.json. Ожидаются glimmer-local/glimmer-df и qwen4-unbound, ' + expected.api + ', ' + expected.baseUrl);
    }
}

function moduleName(name) {
    return name === 'index.ts' || (name.endsWith('.mjs') && !/[\\:]/.test(name) &&
        !/(?:^|[._-])(?:tests?|spec)(?:[._-]|$)/i.test(name));
}

// Имена берём только с диска. Пути из чужого манифеста никогда не открываем.
async function snapshot(path, local = false) {
    if (!await directory(path)) {
        if (local) throw Error('Не найден каталог исходников: ' + path);
        return;
    }
    const names = (await fs.readdir(path)).sort();
    const files = new Map();
    const changed = 'Чужие или изменённые файлы расширения. Проверьте ' + path;
    if (!local && !names.includes(manifest)) throw Error(changed);
    for (const name of names) {
        if (moduleName(name)) files.set(name, await read(join(path, name)));
        else if (!local && name !== manifest) throw Error(changed);
    }
    if (!files.has('index.ts')) throw Error(local ? 'В agent нет index.ts.' : changed);
    const sha256 = Object.fromEntries(Array.from(files, ([name, bytes]) =>
        [name, createHash('sha256').update(bytes).digest('hex')]));
    const stamp = JSON.stringify({ owner: 'glimmer-5070ti/agent-setup', version: 1, sha256 }, null, 2) + '\n';
    if (!local && (await read(join(path, manifest))).toString() !== stamp)
        throw Error(changed);
    return { files, stamp };
}

async function move(from, to) {
    if (!await directory(from) || !await directory(dirname(to)) || await info(to))
        throw Error('Не удалось безопасно переместить каталог из ' + from + ' в ' + to);
    await fs.rename(from, to);
}

async function pruneBackups(storage, keep = 10) {
    if (!await directory(storage)) return;
    const entries = (await fs.readdir(storage, { withFileTypes: true }))
        .filter(e => e.isDirectory() && /^\d+-[a-f0-9-]{36}$/i.test(e.name))
        .map(e => e.name)
        .sort();
    if (entries.length <= keep) return;
    for (const old of entries.slice(0, entries.length - keep)) {
        await fs.rm(join(storage, old), { recursive: true, force: true }).catch(() => {});
    }
}

// Автосинхронизация при старте Glimmer: обновляет установленное расширение при изменении исходников
// и ставит его на чистом профиле, но не включает обратно после ручного `disable`.
export async function syncExtension(root = accountPath(process.env.PI_CODING_AGENT_DIR)) {
    root = resolve(root);
    const target = join(root, 'extensions', 'glimmer-local');
    const storage = join(root, 'glimmer-local-backups');
    if (await directory(storage) && await info(join(storage, 'pending'))) return { state: 'занято', target };
    const current = await snapshot(target);
    if (!current) {
        if (await directory(storage)) return { state: 'отключено', target };
        return setup('install', root);
    }
    const next = await snapshot(source, true);
    if (next.stamp === current.stamp) return { state: 'уже установлено', target };
    return setup('install', root);
}

export async function setup(command, root = accountPath(process.env.PI_CODING_AGENT_DIR)) {
    if (!['install', 'status', 'disable'].includes(command)) throw Error(usage);
    root = resolve(root);
    const target = join(root, 'extensions', 'glimmer-local');
    const storage = join(root, 'glimmer-local-backups');
    const working = join(storage, 'pending');
    const busy = 'Установка занята или прервана. Проверьте ' + working;
    if (await directory(storage) && await info(working)) throw Error(busy);
    const current = await snapshot(target);
    if (!current && command !== 'install') return { state: 'отключено', target };
    if (command === 'status') {
        // Установку можно проверить и при утере исходников или конфигурации.
        const issues = [];
        let matchesSource;
        try { await checkModel(root); } catch (e) { issues.push(e.message); }
        try { matchesSource = (await snapshot(source, true)).stamp === current.stamp; }
        catch (e) { issues.push(e.message); }
        return { state: 'установлено', target, matchesSource, issues };
    }
    const install = command === 'install';
    if (install) await checkModel(root);
    const next = install ? await snapshot(source, true) : undefined;
    if (next?.stamp === current?.stamp) return { state: 'уже установлено', target };

    for (const path of [storage, dirname(target)]) {
        if (!await directory(path)) await fs.mkdir(path, { mode: 0o700 });
    }
    // mkdir захватывает блокировку. Освобождаем её переносом целого каталога.
    try { await fs.mkdir(working, { mode: 0o700 }); }
    catch (e) { if (e.code === 'EEXIST') throw Error(busy); throw e; }
    const archive = join(storage, Date.now() + '-' + randomUUID());
    const previous = join(install ? archive : working, 'glimmer-local');
    let moved = false;
    try {
        if (install) {
            for (const [name, bytes] of [...next.files, [manifest, next.stamp]])
                await fs.writeFile(join(working, name), bytes, { flag: 'wx', mode: 0o600 });
            if (current) {
                if ((await snapshot(working))?.stamp !== next.stamp) throw Error('Не удалось проверить копию расширения.');
                await fs.mkdir(archive, { mode: 0o700 });
            }
        }
        if ((await snapshot(target))?.stamp !== current?.stamp) throw Error('Во время установки каталог расширения изменился.');
        if (current) {
            await move(target, previous);
            moved = true;
            if ((await snapshot(previous))?.stamp !== current.stamp) throw Error('Расширение изменилось при переносе.');
        }
        // Публикация — последнее действие. После неё не остаётся отдельной блокировки.
        if (install) {
            await checkModel(root);
            if ((await snapshot(working))?.stamp !== next.stamp)
                throw Error('Копия расширения изменилась во время установки.');
        }
        await move(working, install ? target : archive);
    } catch (e) {
        // Не вытесняем чужой каталог, если он появился во время публикации.
        const occupied = moved && await info(target);
        if (moved && !occupied) await move(previous, target);
        const failed = archive + '-failed';
        await move(working, failed);
        const saved = occupied ? ' Прежняя версия: ' + (install ? previous : join(failed, 'glimmer-local')) : '';
        throw Error(e.message + ' Материалы незавершённой операции: ' + failed + saved);
    }
    const state = !install ? 'отключено' : current ? 'обновлено' : 'установлено';
    if (install) await pruneBackups(storage);
    return { state, target, backup: current ? join(archive, 'glimmer-local') : undefined };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    try {
        if (process.argv.length !== 3) throw Error(usage);
        const { state, target, backup, matchesSource, issues } = await setup(process.argv[2]);
        console.log('Pi glimmer-local — ' + state + '. ' + target);
        if (issues?.length) {
            for (const problem of issues) console.error(problem);
            process.exitCode = 1;
        }
        if (matchesSource === false) console.log('Версия отличается от исходников. Для обновления выполните install и откройте новый чат Pi.');
        if (matchesSource && !issues.length) console.log('Локальный провайдер настроен. Файлы расширения совпадают с исходниками.');
        if (backup) console.log('Предыдущая версия сохранена в ' + backup);
    } catch (e) {
        console.error(e.message);
        process.exitCode = 1;
    }
}
