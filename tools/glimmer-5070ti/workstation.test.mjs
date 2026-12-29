import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkstation } from './agent/workstation.mjs';
import { begin, record, requirements, decide, reviewing, startCall, webIntent } from './agent/task.mjs';

const options = { ctx: { cwd: process.cwd(), hasUI: true, ui: { confirm: async () => true } } };
const headless = { ctx: { cwd: process.cwd(), hasUI: false } };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const opened = { action: 'open', url: 'http://localhost:5173' };
const win = { pid: 117, windowId: 2345 };
const state = { action: 'state', ...win };
const action = { ...win, action: 'set', element: 9, text: 'Документы' };

function rig() {
    const log = [];
    const current = { title: 'Начало', role: 'button', name: 'Ок', url: 'http://localhost:5173/', line: '9 поле Запрос' };
    const call = async (args, context) => {
        log.push({ args, context });
        const [area, command] = args;
        if (area === 'computer') {
            const snapshot = { app: { pid: win.pid }, window: { id: win.windowId }, treeText: current.line };
            return { snapshot, screenshot: { data: png } };
        }
        if (command === 'snapshot') return { browserPageId: 'own-tab', snapshot: 'button ref=e1', url: current.url,
            title: current.title, refs: { e1: { role: current.role, name: current.name } } };
        if (command === 'screenshot') return { data: png };
        return { browserPageId: 'own-tab' };
    };
    return { ...createWorkstation({ call }), log, current };
}

test('Orca работает только со своей вкладкой и закрывает её по идентификатору', async () => {
    const r = rig();
    await assert.rejects(r.browser({ action: 'snapshot' }, options), /Сначала/);
    await r.browser(opened, options);
    assert.ok(!r.log[0].args.includes('--focus'));
    assert.ok(r.log[0].args.includes('--worktree'));
    const shot = await r.browser({ action: 'screenshot' }, options);
    assert.equal(shot.content[1].data, png);
    await assert.rejects(r.browser({ action: 'screenshot' }, { ctx: { cwd: 'other' } }), /вкладку/);
    await r.close();
    assert.deepEqual(r.log.at(-1).args, ['browser', 'tab', 'close', '--page', 'own-tab']);
    assert.ok(r.log.slice(1).every(line => line.args.includes('own-tab')));
    await assert.rejects(r.browser({ action: 'screenshot' }, options));
});

test('Ввод попадает в stdin. Нельзя нажать по устаревшей ссылке, заполнить пароль или исполнить произвольную команду', async () => {
    const r = rig();
    await r.browser(opened, options);
    await r.browser({ action: 'fill', ref: '@e1', text: 'значение' }, options);
    const fill = r.log.find(entry => entry.args.includes('fill'));
    assert.equal(fill.context.input, 'значение');
    assert.ok(!fill.args.includes('значение'));
    await assert.rejects(r.browser({ action: 'eval' }, options));
    await assert.rejects(r.browser({ action: 'click', ref: 'e2' }, options));
    r.current.name = 'Пароль';
    await assert.rejects(r.browser({ action: 'click', ref: 'e1' }, options), /изменилась/);
    await assert.rejects(r.browser({ action: 'fill', ref: 'e1', text: 'X' }, options), /пользователь/);
    assert.equal(r.log.filter(e => e.args.includes('click')).length, 0);
});

test('Отказ, отмена, произвольная сеть и локальные файлы не дают браузеру команд', async () => {
    const r = rig();
    await assert.rejects(r.browser(opened, headless), /не подтверждено/);
    await assert.rejects(r.browser(opened, { ...options, signal: AbortSignal.abort() }));
    for (const url of ['file:///D:/log','http://127.0.0.1:80','http://localhost:1234@remote.ru',
        'https://192.168.0.5','http://localhost.evil:8000/','javascript:42','https://a.ru/?token=123']) {
        await assert.rejects(r.browser({ ...opened, url }, options));
    }
    await assert.rejects(r.windows(state, headless), /не подтверждено/);
    assert.equal(r.log.length, 0);
});

test('Windows требует свежий индекс и сверяет конкретное окно перед вводом', async () => {
    const r = rig();
    await assert.rejects(r.windows(action, options));
    assert.equal((await r.windows({ ...state, capture: true }, options)).content[1].mimeType, 'image/png');
    await assert.rejects(r.windows({ ...action, windowId: 44 }, options));
    await assert.rejects(r.windows({ ...action, pid: 118 }, options));
    await assert.rejects(r.windows(action, headless));
    r.current.line = '9 поле Новый запрос';
    await assert.rejects(r.windows(action, options), /изменилось/);
    await r.windows(state, options);
    await r.windows(action, options);
    const writes = r.log.filter(x => x.args.includes('set-value'));
    assert.equal(writes.length, 1);
    assert.ok(writes[0].args.includes('pid:117') && writes[0].args.includes('2345'));
    assert.equal(writes[0].context.input, 'Документы');
    assert.ok(!writes[0].args.includes('Документы'));
    assert.ok(!r.log.some(x => x.args.includes('--restore-window')));
    await assert.rejects(r.windows(action, options));
});

test('Новый чат в том же проекте не наследует окно и вкладку прошлого', async () => {
    const r = rig();
    await r.browser(opened, options);
    await r.windows(state, options);
    const other = { ctx: { ...options.ctx, sessionManager: { getSessionId: () => 'new' } } };
    const calls = r.log.length;
    await assert.rejects(r.browser({ action: 'screenshot' }, other), /вкладку/);
    await assert.rejects(r.windows(action, other), /state/);
    assert.equal(r.log.length, calls);
    await r.close();
});

test('При одновременных командах повторный ввод требует нового чтения', async () => {
    const r = rig();
    await r.windows(state, options);
    const results = await Promise.allSettled([r.windows(action, options), r.windows(action, options)]);
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
});

const photo = [{ type: 'image', data: png, mimeType: 'image/png' }];
const task = content => begin({ content, timestamp: 1 });
const observe = (job, toolName, action, content = photo, isError = false, cwd = '.') =>
    record(job, cwd, { toolName, input: { action }, result: { content }, isError });
const ok = (job, cwd = '.') => decide(job, cwd, 'Готово.').outcome;

test('Объёмная иконка и вёрстка требуют кадра. Обсуждение, явное исключение и работа с API не требуют', () => {
    for (const prompt of ['Переделай иконку настроек по образцу карты.', 'Сверстай панель календаря.', 'Убери подпись в интерфейсе.']) {
        const { target } = task(prompt);
        assert.equal(target.change, true);
        assert.deepEqual(target.proof, ['visual']);
    }
    for (const prompt of ['Как сверстать панель календаря?', 'Сверстай панель без скриншота.',
        'Исправь сигнатуру интерфейса событий.', 'Отредактируй этот текст в чате: «Переделай иконку».']) {
        assert.equal(task(prompt).target.proof, undefined, prompt);
    }
    const shot = task('Сделай скриншот плеера в браузере.');
    assert.equal(shot.target.change, false);
    assert.equal(ok(shot), 'retry');
    observe(shot, 'browser', 'screenshot');
    assert.equal(ok(shot), 'pass');
    observe(shot, 'powershell', undefined, []);
    assert.equal(ok(shot), 'retry');
});

test('Для новой сцены недостаточно показать стартовый куб. После действия нужен новый кадр', () => {
    const job = task('Сделай в Blender объёмную иконку.');
    assert.equal(job.target.change, false);
    observe(job, 'blender', 'look');
    assert.match(requirements(job, '.').issue, /изменения сцены/);
    observe(job, 'blender', 'execute', [], true);
    assert.equal(ok(job), 'retry');
    observe(job, 'blender', 'execute', []);
    assert.match(requirements(job, '.').issue, /кадра/);
    observe(job, 'blender', 'look');
    assert.equal(ok(job), 'pass');
    record(job, '.', { toolName: 'blender', input: { action: 'look', newTask: true }, result: { content: photo } });
    assert.match(requirements(job, '.').issue, /изменения сцены/);
    assert.equal(task('Сделай снимок кадра в Blender.').target.proof.includes('sceneEdit'), false);
    assert.equal(task('Сделай скрипт для запуска в Blender.').target.change, true);
});

test('Запрет сети и упоминание поиска в цитате не дают разрешения на передачу данных', async () => {
    assert.equal(webIntent('Найди в интернете тип результата Blender.'), 'allow');
    assert.equal(webIntent('На странице есть кнопка «Веб-поиск».'), 'ask');
    assert.equal(webIntent('Переведи «погугли render».'), 'ask');
    for (const text of ['Не ищи в интернете.', 'Без интернета.', 'Только локально.', 'Не выходи в сеть.']) {
        assert.equal(webIntent(text), 'deny');
    }
    const r = createWorkstation({ call: () => assert.fail('Не обращаться к Orca') });
    await assert.rejects(r.browser({ action: 'open', url: 'https://example.org/' }, { ...options, offline: true }), /запретил сеть/);
    await r.close();
});

test('Снимок обязателен по явному запросу. Ошибка, заголовок и сообщение о снимке не доказывают результат', () => {
    const job = task('Посмотри скриншот страницы в браузере, только анализ.');
    assert.ok(reviewing(job));
    assert.equal(ok(job), 'retry');
    assert.equal(decide(job, '.', 'Не удалось получить снимок.').outcome, 'reported');
    observe(job, 'browser', 'snapshot', [{ type: 'text', text: 'Снимок готов' }]);
    assert.equal(ok(job), 'retry');
    observe(job, 'browser', 'screenshot', photo, true);
    assert.equal(ok(job), 'retry');
    observe(job, 'browser', 'screenshot');
    assert.equal(ok(job), 'pass');
    observe(job, 'browser', 'click', []);
    assert.equal(ok(job), 'retry');
    observe(job, 'read', undefined);
    assert.equal(ok(job), 'pass');
});

test('Снимок до правки и ссылка на начало чата не подтверждают текущее состояние', t => {
    const cwd = mkdtempSync(join(tmpdir(), 'glimmer-visual-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const job = task('Исправь файл demo.md и проверь визуально по снимку.');
    const input = { path: 'demo.md' };
    const write = data => {
        const prior = startCall(job, cwd, 'write', input);
        writeFileSync(join(cwd, input.path), data);
        record(job, cwd, { toolName: 'write', input }, prior);
    };
    observe(job, 'read', undefined, photo, false, cwd);
    write('Первая версия');
    assert.match(requirements(job, cwd).issue, /снимка/);
    const shot = join(cwd, 'preview.png');
    writeFileSync(shot, Buffer.from(png, 'base64'));
    const inspect = () => record(job, cwd, { toolName: 'read', input: { path: shot }, result: { content: photo } });
    utimesSync(shot, 1, 1);
    inspect();
    assert.match(requirements(job, cwd).issue, /снимка/);
    const fresh = new Date(job.lastEditAt + 1000);
    utimesSync(shot, fresh, fresh);
    inspect();
    assert.equal(ok(job, cwd), 'pass');
    observe(job, 'browser', 'screenshot', photo, false, cwd);
    assert.equal(ok(job, cwd), 'pass');
    writeFileSync(join(cwd, input.path), 'Правка другими средствами');
    assert.match(requirements(job, cwd).issue, /снимка/);
});

test('Blender и поиск подтверждаются каждый своим инструментом, отказ не требует нового действия', () => {
    const rejected = task('Проверь скриншот в браузере.');
    observe(rejected, 'browser', 'open', [{ type: 'text', text: 'Действие не подтверждено.' }], true);
    assert.equal(ok(rejected), 'blocked');
    assert.match(decide(rejected, '.', 'Готово').issue, /не подтверждено/);
    const job = task('Проверь в Blender через look. Найди в интернете справку. Только анализ.');
    observe(job, 'read');
    assert.match(requirements(job, '.').issue, /Blender/);
    observe(job, 'blender', 'look');
    assert.match(requirements(job, '.').issue, /веб/);
    observe(job, 'web_search', undefined, [{ type: 'text', text: 'Ничего не нашлось.' }]);
    assert.equal(ok(job), 'retry');
    observe(job, 'web_read', undefined, [{ type: 'text', text: 'https://docs.blender.org/api/' }]);
    assert.equal(ok(job), 'pass');
    observe(job, 'blender', 'execute', []);
    assert.equal(ok(job), 'retry');
    for (const prompt of ['Как проверить снимок в браузере?', 'Не запускай браузер.', 'Не ищи в интернете.',
        'Переведи: «Проверь скриншот в браузере»', 'Найди api_lookup в исходниках.']) {
        assert.equal(reviewing(task(prompt)), false, prompt);
    }
});
