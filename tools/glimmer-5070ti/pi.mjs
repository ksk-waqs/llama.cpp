// Добавляем отдельную модель Pi, сохраняя настройки по умолчанию.
import { constants as fs, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { copyFile, link, mkdir, open, readFile, realpath, rename, lstat, rmdir, unlink } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultProfile, isBasaltProfile, profile } from './profiles.mjs';

export function accountPath(value, home = homedir()) {
    if (!value) return join(home, '.pi', 'agent');
    if (value === '~') return home;
    if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) return join(home, value.slice(2));
    if (value.startsWith('file://')) return fileURLToPath(value);
    if (process.platform === 'win32') {
        const msys = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/([^\\]*))?$/i.exec(value);
        if (msys) return join(msys[1].toUpperCase() + ':\\', msys[2] ?? '');
        if (/^[\\/](?![\\/])/.test(value)) throw Error('Set PI_CODING_AGENT_DIR to an absolute path with a drive or UNC share.');
    }
    // Рабочие каталоги Orca и установщика могут различаться.
    if (!isAbsolute(value)) throw Error('Set PI_CODING_AGENT_DIR to an absolute path.');
    return resolve(value);
}

export function legacyProvider(id = 'glimmer-df', baseUrl = 'http://127.0.0.1:9931/v1', contextWindow = 32768, maxTokens = 8192) {
    return {
        baseUrl, api: 'openai-completions', apiKey: 'local',
        compat: { supportsStore: false, supportsStrictMode: false, maxTokensField: 'max_tokens',
            supportsReasoningEffort: true, thinkingFormat: 'openai' },
        models: [{ id, contextWindow, maxTokens, reasoning: true, input: ['text'],
            thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh' } }],
    };
}

export function provider(id = 'glimmer-df', baseUrl = 'http://127.0.0.1:9931/v1', contextWindow = profile(defaultProfile).context, maxTokens = 16384) {
    const qwenMap = { off: 'none', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'xhigh', max: 'xhigh' };
    const models = [{
        id, contextWindow, maxTokens, reasoning: true, input: ['text', 'image'],
        thinkingLevelMap: id === 'qwen4-unbound' ? qwenMap : { off: 'none', minimal: 'low', xhigh: 'xhigh' },
    }];
    if (id === 'glimmer-df') {
        models.push({
            id: 'qwen4-unbound', contextWindow: 262144, maxTokens: 16384, reasoning: true, input: ['text', 'image'],
            thinkingLevelMap: qwenMap,
        });
    }
    return {
        baseUrl, api: 'openai-completions', apiKey: 'local',
        compat: { supportsStore: false, supportsStrictMode: false, maxTokensField: 'max_tokens',
            supportsReasoningEffort: true, thinkingFormat: 'openai' },
        models,
    };
}

async function current(path) {
    try {
        if (!(await lstat(path)).isFile()) throw Error('Expected a regular file: ' + path);
        return await readFile(path, 'utf8');
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
    }
}

async function prepare(root, filename, entries) {
    const path = join(root, filename);
    const original = await current(path);
    let data;
    try { data = original === undefined ? {} : JSON.parse(original.replace(/^\uFEFF/, '')); }
    catch { throw Error('Cannot parse ' + filename + ' as JSON. No changes made.'); }
    let modified = false;
    for (const [keys, value, upgradable = []] of entries) {
        let target = data;
        for (const key of keys) {
            if (!target || typeof target !== 'object' || Array.isArray(target)) throw Error('Invalid object in ' + filename);
            if (key === keys.at(-1)) {
                if (Object.hasOwn(target, key)) {
                    if (isDeepStrictEqual(target[key], value)) continue;
                    const allowed = typeof upgradable === 'function'
                        ? upgradable(target[key])
                        : upgradable.some(prev => isDeepStrictEqual(target[key], prev));
                    if (!allowed) {
                        throw Error('Existing entry ' + key + ' was left unchanged in ' + filename);
                    }
                }
                target[key] = value;
                modified = true;
            } else {
                if (!Object.hasOwn(target, key)) target[key] = {};
                target = target[key];
            }
        }
    }
    if (!modified) return null;
    return { path, original, contents: JSON.stringify(data, null, 2) + '\n' };
}

// Учитываем переходы через ссылки и файл .git у дополнительных рабочих деревьев.
async function backupDirectory(path) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const dir = await realpath(path);
    for (let parent = dir; ; parent = dirname(parent)) {
        if (existsSync(join(parent, '.git')) || basename(parent).toLowerCase() === 'build-glimmer')
            throw Error('Pi backups must be outside Git and build-glimmer. Check LOCALAPPDATA.');
        if (dirname(parent) === parent) return dir;
    }
}

async function replace(path, expected, contents) {
    const changed = 'Pi settings changed during setup. Check ' + path;
    if (contents === undefined) {
        if (await current(path) !== expected) throw Error(changed);
        return unlink(path);
    }
    const tmp = path + '.' + randomUUID() + '.tmp';
    const file = await open(tmp, 'wx', 0o600);
    try {
        try { await file.writeFile(contents); }
        finally { await file.close(); }
        // Для нового файла link публикует все байты сразу и не заменяет чужой файл.
        if (expected === undefined) return await link(tmp, path);
        if (await current(path) !== expected) throw Error(changed);
        await rename(tmp, path);
    } finally {
        await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') console.warn('Cannot remove temporary Pi file:', tmp); });
    }
}

export function isOwnedGlimmerProvider(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    if (entry.baseUrl !== 'http://127.0.0.1:9931/v1' || entry.api !== 'openai-completions') return false;
    if (entry.apiKey !== undefined && entry.apiKey !== 'local') return false;
    if (!Array.isArray(entry.models) || !entry.models.length) return false;
    return entry.models.every(m => m && typeof m === 'object' &&
        (m.id === 'glimmer-df' || m.id === 'qwen4-unbound'));
}

export function isOwnedCompactionOverride(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const keys = Object.keys(entry);
    if (!keys.length || !keys.every(k => k === 'reserveTokens' || k === 'keepRecentTokens')) return false;
    return keys.every(k => Number.isSafeInteger(entry[k]) && entry[k] > 0);
}

export async function configure(root, backups = join(process.env.LOCALAPPDATA || homedir(), 'glimmer-5070ti', 'pi-backups'),
        contextWindow = profile(defaultProfile).context) {
    if (![32768, 131072, 262144].includes(contextWindow)) throw Error('Неизвестный размер окна Glimmer');
    // Начинаем сжатие до того, как для полного ответа перестанет хватать места.
    const glimmer = provider('glimmer-df', undefined, contextWindow);
    const reserveTokens = glimmer.models[0].maxTokens;
    const keepRecentTokens = contextWindow === 32768 ? 8192 : contextWindow === 131072 ? 24576 : 32768;
    const changes = (await Promise.all([
        prepare(root, 'models.json', [
            [['providers', 'glimmer-local'], glimmer, isOwnedGlimmerProvider],
        ]),
        prepare(root, 'settings.json', [
            [['compaction', 'modelOverrides', 'glimmer-local/glimmer-df'],
                { reserveTokens, keepRecentTokens },
                isOwnedCompactionOverride],
            [['compaction', 'modelOverrides', 'glimmer-local/qwen4-unbound'],
                { reserveTokens: 16384, keepRecentTokens: 32768 },
                isOwnedCompactionOverride],
        ]),
    ])).filter(Boolean);
    const locked = [], applied = [];
    try {
        if (changes.length) await mkdir(root, { recursive: true });
        // В Pi 1.10.0 блокировка settings.json — каталог settings.json.lock.
        for (const { path } of changes) {
            await mkdir(path + '.lock');
            locked.push(path + '.lock');
        }
        const suffix = '.before-glimmer-' + Date.now();
        let dir;
        for (const { path, original } of changes) {
            if (original === undefined) continue;
            dir ??= await backupDirectory(backups);
            const backup = join(dir, basename(path) + suffix);
            await copyFile(path, backup, fs.COPYFILE_EXCL);
            if (await readFile(backup, 'utf8') !== original) throw Error('Pi settings changed during setup. Close Pi and retry.');
            console.log('Backup:', backup);
        }
        for (const change of changes) {
            await replace(change.path, change.original, change.contents);
            applied.push(change);
        }
    } catch (e) {
        // Если второй файл не удалось записать, вернуть первый только при полном совпадении с нашей записью.
        for (const { path, original, contents } of applied.reverse()) await replace(path, contents, original);
        throw e;
    } finally {
        await Promise.all(locked.map(path => rmdir(path)));
    }
    console.log('Pi account:', root, '| glimmer-local/glimmer-df');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    try {
        const requested = process.argv[2];
        const name = requested && requested !== 'tune' && !isBasaltProfile(requested) ? requested : defaultProfile;
        await configure(accountPath(process.env.PI_CODING_AGENT_DIR), undefined, profile(name).context);
    } catch (e) {
        console.error(e.message);
        process.exitCode = 1;
    }
}
