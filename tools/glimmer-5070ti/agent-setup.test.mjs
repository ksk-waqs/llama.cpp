import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { provider } from './pi.mjs';

const stamp = '.glimmer-local.json';
const fixtures = { 'index.ts': 'import "./checks.mjs";\r\n', 'checks.mjs': 'export const check = 1;\n' };

async function fixture(t) {
    const base = await fs.realpath(tmpdir());
    const tmp = await fs.mkdtemp(join(base, 'glimmer-setup-'));
    t.after(async () => {
        assert.equal(dirname(tmp), base);
        await fs.rm(tmp, { recursive: true, force: true });
    });
    const source = join(tmp, 'agent');
    const root = join(tmp, 'Профиль Pi');
    const models = join(root, 'models.json');
    const target = join(root, 'extensions', 'glimmer-local');
    const storage = join(root, 'glimmer-local-backups');
    const installer = join(tmp, 'agent-setup.mjs');
    await fs.mkdir(source);
    await fs.mkdir(root);
    for (const file of ['pi.mjs', 'profiles.mjs', 'hybrid.mjs', 'agent-setup.mjs'])
        await fs.copyFile(new URL(file, import.meta.url), join(tmp, file));
    for (const [name, value] of Object.entries(fixtures)) await fs.writeFile(join(source, name), value);
    const configure = local => fs.writeFile(models, '\uFEFF' + JSON.stringify({ providers: { 'glimmer-local': local } }) + '\r\n');
    await configure(provider());
    const { setup, syncExtension } = await import(pathToFileURL(installer));
    const run = command => setup(command, root);
    const cli = (...args) => promisify(execFile)(process.execPath, [installer, ...args], {
        cwd: tmp, windowsHide: true, timeout: 15000,
        env: { HOME: tmp, USERPROFILE: tmp, APPDATA: tmp, LOCALAPPDATA: tmp, PI_CODING_AGENT_DIR: root,
            SystemRoot: process.env.SystemRoot, TEMP: tmp, TMP: tmp, TMPDIR: tmp },
    });
    return { tmp, source, root, target, storage, models, configure, run, sync: () => syncExtension(root), cli };
}

test('CLI выбирает PI_CODING_AGENT_DIR, не трогает конфиги и не устанавливает тесты', async t => {
    const { root, source, target, models, storage, cli } = await fixture(t);
    const original = await fs.readFile(models);
    for (const name of ['checks.test.mjs', 'test-extra.mjs', 'x.spec.mjs', 'index.js', 'README.md'])
        await fs.writeFile(join(source, name), 'skip');
    await fs.mkdir(join(source, 'nested'));
    await assert.rejects(cli('other'), /install\|status\|disable/);
    assert.match((await cli('status')).stdout, /отключено/);
    await cli('disable');
    assert.deepEqual(await fs.readdir(root), ['models.json']);
    assert.match((await cli('install')).stdout, /установлено/);
    assert.deepEqual((await fs.readdir(target)).sort(), [stamp, 'checks.mjs', 'index.ts']);
    const hashes = JSON.parse(await fs.readFile(join(target, stamp), 'utf8')).sha256;
    for (const [name, body] of Object.entries(fixtures)) {
        assert.equal(await fs.readFile(join(target, name), 'utf8'), body);
        assert.equal(hashes[name], createHash('sha256').update(body).digest('hex'));
    }
    assert.match((await cli('install')).stdout, /уже установлено/);
    assert.match((await cli('status')).stdout, /установлено/);
    assert.deepEqual(await fs.readdir(storage), []);
    assert.deepEqual(await fs.readFile(models), original);
    await assert.rejects(fs.stat(join(root, 'settings.json')), { code: 'ENOENT' });
});

test('обновление и отключение сохраняют обе версии вне extensions', async t => {
    const { source, target, storage, models, run } = await fixture(t);
    await run('install');
    await fs.writeFile(join(source, 'index.ts'), 'без импорта');
    await fs.rename(join(source, 'checks.mjs'), join(source, 'v2.mjs'));
    const first = await run('install');
    assert.equal(first.state, 'обновлено');
    assert.equal(dirname(dirname(first.backup)), storage);
    assert.equal(await fs.readFile(join(first.backup, 'checks.mjs'), 'utf8'), fixtures['checks.mjs']);
    assert.deepEqual((await fs.readdir(target)).sort(), [stamp, 'index.ts', 'v2.mjs']);
    await fs.writeFile(models, '{');
    await fs.rename(source, source + '-old');
    const second = await run('disable');
    assert.equal(second.state, 'отключено');
    assert.equal(dirname(dirname(second.backup)), storage);
    assert.equal(await fs.readFile(join(second.backup, 'index.ts'), 'utf8'), 'без импорта');
    await run('disable');
    assert.deepEqual(await fs.readdir(dirname(target)), []);
    assert.equal((await fs.readdir(storage)).length, 2);
    await fs.rename(first.backup, target);
    assert.equal((await run('status')).state, 'установлено');
    assert.equal((await run('status')).issues.length, 2);
});

test('статус отличает старую копию от текущей и не обновляет её без команды', async t => {
    const { source, target, run, cli, configure } = await fixture(t);
    await run('install');
    assert.equal((await run('status')).matchesSource, true);
    await fs.writeFile(join(source, 'checks.mjs'), 'обновление');
    assert.equal((await run('status')).matchesSource, false);
    assert.match((await cli('status')).stdout, /отличается от исходников/);
    assert.equal(await fs.readFile(join(target, 'checks.mjs'), 'utf8'), fixtures['checks.mjs']);
    await run('install');
    assert.equal((await run('status')).matchesSource, true);
    await configure(null);
    assert.match((await run('status')).issues[0], /models.json/);
    await assert.rejects(cli('status'), /models.json/);
    assert.equal((await run('disable')).state, 'отключено');
});

test('нет нужной локальной модели — профиль остаётся прежним', async t => {
    const { root, models, run, configure } = await fixture(t);
    for (const local of [null, provider('other'), provider('glimmer-df', 'http://localhost:9931/v1'),
        { ...provider(), api: 'other' }, { ...provider(), models: [{ id: 'glimmer-df', baseUrl: 'http://example.invalid' }] },
        { ...provider(), models: [...provider().models, ...provider().models] }]) {
        await configure(local);
        await assert.rejects(run('install'), /models.json/);
    }
    await fs.writeFile(models, '{');
    await assert.rejects(run('install'), /JSON/);
    assert.deepEqual(await fs.readdir(root), ['models.json']);
    await fs.rename(models, models + '.saved');
    await assert.rejects(run('install'), /models.json/);
    assert.deepEqual(await fs.readdir(root), ['models.json.saved']);
});

test('чужой каталог, лишние файлы, подмена байтов и манифеста блокируют изменения', async t => {
    const { target, storage, run } = await fixture(t);
    await fs.mkdir(target, { recursive: true });
    await assert.rejects(run('install'), /Чужие/);
    await fs.rename(target, target + '-other');
    await run('install');
    for (const name of ['notes.txt', 'checks.mjs', stamp]) {
        const path = join(target, name);
        const original = name === 'notes.txt' ? undefined : await fs.readFile(path);
        await fs.writeFile(path, 'чужой файл');
        for (const cmd of ['install', 'disable', 'status']) await assert.rejects(run(cmd), /Чужие/);
        assert.equal(await fs.readFile(path, 'utf8'), 'чужой файл');
        if (original) await fs.writeFile(path, original);
        else await fs.rename(path, join(target + '-other', name));
    }
    assert.deepEqual(await fs.readdir(storage), []);
});

test('исключены жёсткие ссылки и переходы через junction', async t => {
    const { tmp, models, source, root, storage, target, run } = await fixture(t);
    for (const path of [models, join(source, 'index.ts')]) {
        const copy = join(tmp, 'link');
        await fs.link(path, copy);
        await assert.rejects(run('install'), /без ссылок/);
        await fs.unlink(copy);
    }
    const outside = join(tmp, 'outside');
    await fs.mkdir(outside);
    for (const path of [dirname(target), storage]) {
        await fs.symlink(outside, path, process.platform === 'win32' ? 'junction' : 'dir');
        await assert.rejects(run('install'), /без ссылок/);
        await fs.unlink(path);
    }
    assert.deepEqual(await fs.readdir(root), ['models.json']);
    assert.deepEqual(await fs.readdir(outside), []);
    await run('install');
    await fs.link(join(target, 'index.ts'), join(outside, 'index.ts'));
    await assert.rejects(run('disable'), /без ссылок/);
});

test('параллельную или прерванную установку не продолжаем поверх старой', async t => {
    const { storage, run } = await fixture(t);
    await fs.mkdir(join(storage, 'pending'), { recursive: true });
    for (const command of ['install', 'status', 'disable']) await assert.rejects(run(command), /прервана/);
    assert.deepEqual(await fs.readdir(storage), ['pending']);
});

test('сбой публикации обновления возвращает прежний каталог', async t => {
    const { target, source, storage, run } = await fixture(t);
    await run('install');
    await fs.writeFile(join(source, 'checks.mjs'), 'версия 2');
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from, to) => {
        if (from === join(storage, 'pending') && to === target) throw Error('сбой публикации');
        return rename(from, to);
    });
    await assert.rejects(run('install'), /сбой публикации/);
    t.mock.restoreAll();
    assert.equal(await fs.readFile(join(target, 'checks.mjs'), 'utf8'), fixtures['checks.mjs']);
    assert.equal((await run('status')).state, 'установлено');
    assert.equal((await run('install')).state, 'обновлено');
});

for (const occupied of [false, true]) {
    test(occupied ? 'при гонке сохраняются чужой каталог и прежняя версия' : 'подмену при переносе обнаруживаем до публикации', async t => {
        const { target, source, storage, run } = await fixture(t);
        await run('install');
        await fs.writeFile(join(source, 'checks.mjs'), 'версия 2');
        const rename = fs.rename;
        let previous;
        t.mock.method(fs, 'rename', async (from, to) => {
            await rename(from, to);
            if (from !== target) return;
            previous = to;
            if (occupied) await fs.mkdir(target);
            await fs.writeFile(join(occupied ? target : join(storage, 'pending'), 'index.ts'), 'чужой файл');
        });
        await assert.rejects(run('install'), occupied ? /Прежняя версия/ : /Чужие/);
        assert.equal(await fs.readFile(join(occupied ? previous : target, 'index.ts'), 'utf8'), fixtures['index.ts']);
        if (occupied) assert.equal(await fs.readFile(join(target, 'index.ts'), 'utf8'), 'чужой файл');
        await assert.rejects(fs.stat(join(storage, 'pending')), { code: 'ENOENT' });
    });
}

test('syncExtension автоматически ставит и обновляет расширение, но уважает ручной disable', async t => {
    const { source, target, run, sync } = await fixture(t);
    assert.equal((await sync()).state, 'установлено');
    assert.equal((await sync()).state, 'уже установлено');
    await fs.writeFile(join(source, 'checks.mjs'), 'export const check = 2;\n');
    assert.equal((await sync()).state, 'обновлено');
    assert.equal(await fs.readFile(join(target, 'checks.mjs'), 'utf8'), 'export const check = 2;\n');
    await run('disable');
    assert.equal((await sync()).state, 'отключено');
});
