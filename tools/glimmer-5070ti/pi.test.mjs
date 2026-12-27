import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { accountPath, configure } from './pi.mjs';
import { defaultProfile, profile } from './profiles.mjs';

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'glimmer-pi-settings-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const account = join(root, 'project', 'agent');
    await mkdir(account, { recursive: true });
    await writeFile(join(root, 'project', '.git'), 'gitdir: elsewhere\n');
    return { account, backups: join(root, 'backups'), models: join(account, 'models.json'), settings: join(account, 'settings.json') };
}

test('каталог Pi в Windows не зависит от текущего диска', { skip: process.platform !== 'win32' }, () => {
    for (const path of ['\\pi\\agent', '/pi/agent', 'C:pi']) assert.throws(() => accountPath(path), /absolute/);
    assert.equal(accountPath('/mnt/d/agent'), 'D:\\agent');
    assert.equal(accountPath('\\\\host\\share\\agent'), '\\\\host\\share\\agent');
});

test('окно Pi совпадает с запущенным Glimmer и не меняет параметры Qwen4', async t => {
    const { account, backups, models, settings } = await fixture(t);
    for (const size of [131072, 262144, 32768, 131072]) {
        await configure(account, backups, size);
        const data = JSON.parse(await readFile(models, 'utf8')).providers['glimmer-local'].models;
        assert.deepEqual(data.map(m => [m.id, m.contextWindow, m.maxTokens]), [
            ['glimmer-df', size, 16384], ['qwen4-unbound', 262144, 16384],
        ]);
        const overrides = JSON.parse(await readFile(settings, 'utf8')).compaction.modelOverrides;
        const { reserveTokens, keepRecentTokens } = overrides['glimmer-local/glimmer-df'];
        assert.equal(reserveTokens, data[0].maxTokens);
        assert.ok(reserveTokens + keepRecentTokens < size);
        assert.equal(keepRecentTokens, { 32768: 8192, 131072: 24576, 262144: 32768 }[size]);
        assert.deepEqual(overrides['glimmer-local/qwen4-unbound'], { reserveTokens: 16384, keepRecentTokens: 32768 });
    }
    const saved = await readFile(models, 'utf8');
    await assert.rejects(configure(account, backups, 65536), /размер окна/);
    assert.equal(await readFile(models, 'utf8'), saved);
});

test('чистый профиль и повторный запуск не создают резервных копий', async t => {
    const { account, backups } = await fixture(t);
    await configure(account, backups);
    await configure(account, backups);
    assert.deepEqual((await readdir(account)).sort(), ['models.json', 'settings.json']);
    await assert.rejects(readdir(backups), { code: 'ENOENT' });
});

test('резервные копии сохраняют исходные байты вне Git и не дублируются', async t => {
    const { account, backups, models, settings } = await fixture(t);
    const original = ['\uFEFF{"providers":{}}\r\n', '{"defaultThinkingLevel":"high"}\n'];
    await writeFile(models, original[0]);
    await writeFile(settings, original[1]);
    await assert.rejects(configure(account, account), /outside Git/);
    await assert.rejects(configure(account, join(backups, 'build-glimmer')), /outside Git/);
    assert.deepEqual(await Promise.all([models, settings].map(path => readFile(path, 'utf8'))), original);
    const previous = process.env.LOCALAPPDATA;
    t.after(() => {
        if (previous === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = previous;
    });
    process.env.LOCALAPPDATA = backups;
    const safe = join(backups, 'glimmer-5070ti', 'pi-backups');
    await configure(account);
    const files = (await readdir(safe)).sort();
    assert.deepEqual(await Promise.all(files.map(name => readFile(join(safe, name), 'utf8'))), original);
    await configure(account);
    assert.deepEqual((await readdir(safe)).sort(), files);
    assert.deepEqual((await readdir(account)).sort(), ['models.json', 'settings.json']);
});

// Имитируем сбой после первых байтов записи без заполнения диска.
async function interceptSettings(t, models, beforeWrite) {
    const file = await open(models, 'r');
    const proto = Object.getPrototypeOf(file);
    await file.close();
    const write = proto.writeFile;
    t.mock.method(proto, 'writeFile', async function (data, options) {
        if (data.includes('"modelOverrides"')) await beforeWrite(this);
        return write.call(this, data, options);
    });
}

for (const existing of [false, true]) {
    test('сбой записи settings.json с откатом models.json, существующий файл = ' + existing, async t => {
        const { account, backups, models, settings } = await fixture(t);
        const original = '{"providers":{"keep":{}}}\n';
        await writeFile(models, original);
        if (existing) await writeFile(settings, '{}');
        await interceptSettings(t, models, async file => {
            await file.write('{');
            throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
        });
        await assert.rejects(configure(account, backups), { code: 'ENOSPC' });
        assert.equal(await readFile(models, 'utf8'), original);
        if (existing) assert.equal(await readFile(settings, 'utf8'), '{}');
        assert.deepEqual((await readdir(account)).sort(), existing ? ['models.json', 'settings.json'] : ['models.json']);
    });
}

test('параллельно созданный файл остаётся у владельца', async t => {
    const { account, backups, models, settings } = await fixture(t);
    await writeFile(models, '{}');
    const external = '{"external":true}';
    await interceptSettings(t, models, () => writeFile(settings, external, { flag: 'wx' }));
    await assert.rejects(configure(account, backups), { code: 'EEXIST' });
    assert.equal(await readFile(models, 'utf8'), '{}');
    assert.equal(await readFile(settings, 'utf8'), external);
    assert.deepEqual((await readdir(account)).sort(), ['models.json', 'settings.json']);
});

test('обновляет тюнингованные параметры glimmer-local без ошибки конфликта, но защищает чужой baseUrl', async t => {
    const { account, backups, models, settings } = await fixture(t);
    await writeFile(models, JSON.stringify({
        providers: {
            'glimmer-local': {
                baseUrl: 'http://127.0.0.1:9931/v1',
                api: 'openai-completions',
                apiKey: 'local',
                models: [{ id: 'glimmer-df', contextWindow: 65536, maxTokens: 4096 }],
            },
        },
    }));
    await writeFile(settings, JSON.stringify({
        compaction: { modelOverrides: { 'glimmer-local/glimmer-df': { reserveTokens: 10000, keepRecentTokens: 20000 } } },
    }));
    await configure(account, backups);
    const updated = JSON.parse(await readFile(models, 'utf8'));
    assert.equal(updated.providers['glimmer-local'].models[0].contextWindow, profile(defaultProfile).context);

    await writeFile(models, JSON.stringify({
        providers: {
            'glimmer-local': {
                baseUrl: 'http://example.com/v1',
                api: 'openai-completions',
                models: [{ id: 'glimmer-df' }],
            },
        },
    }));
    await assert.rejects(configure(account, backups), /unchanged/);
});
