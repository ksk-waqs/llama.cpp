import test from 'node:test';
import assert from 'node:assert/strict';
import { createBlenderBridge } from './agent/blender.mjs';

const id = n => String(n).padStart(32, 'a');
const text = message => ({ content: [{ type: 'text', text: message }] });

function setup(reply = () => undefined) {
    let count = 0;
    const calls = [];
    const connections = [];
    async function connect() {
        const client = {
            connectionState: 'connected',
            close: async () => { client.connectionState = 'closed'; },
            async callTool(name, args, { signal }) {
                calls.push([name, args]);
                const result = await reply(name, args, signal);
                if (result) return result;
                if (name === 'get_addon_status') {
                    return text(JSON.stringify({ task_id: args.task_id ?? id(++count), blender_version: '5.1' }) + '\nПримечание');
                }
                return text('Успех');
            },
        };
        connections.push(client);
        return client;
    }
    return { ...createBlenderBridge({ connect }), calls, connections };
}

test('Параллельные обращения запускают один скрытый Blender, проверка статуса сохраняет task_id', async () => {
    const b = setup();
    await Promise.all([b.execute({ action: 'scene' }), b.execute({ action: 'api', symbol: 'bpy.ops.render.render' })]);
    const result = await b.execute({ action: 'status' });
    assert.deepEqual(b.calls.map(([name, params]) => [name, params.task_id]), [
        ['get_addon_status', undefined], ['get_scene_info', id(1)], ['execute_blender_code', id(1)], ['get_addon_status', id(1)],
    ]);
    assert.match(result.content[0].text, /5\.1/);
    assert.ok(!JSON.stringify(result).includes(id(1)));
    await b.close();
    assert.equal(b.connections[0].connectionState, 'closed');
});

test('Чужой task_id игнорируется. Новая задача и новая сессия получают разные сцены', async () => {
    const b = setup();
    const session = key => ({ ctx: { sessionManager: { getSessionId: () => key } } });
    await b.execute({ action: 'scene', task_id: id(9) }, session('a'));
    await b.execute({ action: 'scene', newTask: true }, session('a'));
    await b.execute({ action: 'scene' }, session('b'));
    assert.deepEqual(b.calls.map(([, args]) => args.task_id), [undefined, id(1), undefined, id(2), undefined, id(3)]);
    assert.deepEqual(b.connections.map(c => c.connectionState), ['closed', 'connected']);
    await b.close();
});

test('Мост не продолжает работу при отсутствии или смене task_id по ответу сервера', async () => {
    const missing = setup(() => text('Нет поддержки task_id'));
    await assert.rejects(missing.execute({ action: 'scene' }), /не подтвердил/);
    assert.equal(missing.calls.length, 1);
    const changed = setup((_, args) => args.task_id && text(JSON.stringify({ task_id: id(7) })));
    await changed.execute({ action: 'status' });
    await assert.rejects(changed.execute({ action: 'status' }), /не подтвердил/);
});

test('Поиск bpy принимает только пути до RNA. Строка символа не выполняется как программа', async () => {
    const b = setup();
    for (const symbol of ['render', 'bpy', 'bpy.ops.render.render()', 'bpy.types.__dict__', 'bpy.data.objects;print(1)', 'bpy.ops."a".b']) {
        await assert.rejects(b.execute({ action: 'api', symbol }), /полное имя/);
    }
    await assert.rejects(b.execute({ action: 'api', symbol: 'bpy.data.objects', code: 'print(1)' }), /только в execute/);
    assert.equal(b.calls.length, 0);
    for (const symbol of ['bpy.data.objects', 'bpy.context.scene', 'bpy.types.Object.select_set', 'bpy.ops.wm.open_mainfile']) {
        await b.execute({ action: 'api', symbol });
        const code = b.calls.at(-1)[1].code;
        assert.match(code, /bl_rna|get_rna_type/);
        assert.doesNotMatch(code, /\b(eval|exec|open_mainfile)\s*\(/);
        assert.ok(code.includes(JSON.stringify(symbol)));
    }
});

test('Только подтверждённый в Pi код попадает в отдельную сцену ровно один раз', async () => {
    const b = setup();
    const args = { action: 'execute', code: 'print(2 + 3)' };
    await assert.rejects(b.execute(args), /не подтвердил/);
    const ctx = { hasUI: true, ui: { confirm: async () => false } };
    await assert.rejects(b.execute(args, { ctx }), /не подтвердил/);
    await assert.rejects(b.execute({ ...args, code: '\x1b[2J' }, { ctx }), /управляющих/);
    assert.equal(b.calls.length, 0);
    ctx.ui.confirm = async (_, message) => {
        assert.ok(message.includes(args.code));
        args.code = 'print(123)';
        return true;
    };
    await b.execute(args, { ctx });
    assert.deepEqual(b.calls.at(-1), ['execute_blender_code', { code: 'print(2 + 3)', task_id: id(1) }]);
    assert.equal(b.calls.length, 2);
});

test('look требует настоящий блок картинки. Ошибка Blender не становится успешным ответом', async () => {
    const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
    const b = setup((name, args) => {
        if (name === 'look' && args.mode === 'camera') return { content: [image, ...text('Камера').content] };
        if (name === 'look' && args.mode === 'angles') return { content: [{ ...image, data: 'aW1hZ2U=' }] };
        if (name === 'get_scene_info') return { ...text('Закрытая сцена'), isError: true };
        if (name === 'execute_blender_code') return text('Error executing code: wrong property');
    });
    await assert.rejects(b.execute({ action: 'look', mode: 'file' }), /режим/);
    await assert.rejects(b.execute({ action: 'look' }), /не вернул кадр/);
    await assert.rejects(b.execute({ action: 'look', mode: 'angles' }), /не вернул кадр/);
    assert.deepEqual((await b.execute({ action: 'look', mode: 'camera' })).content.at(-1), image);
    await assert.rejects(b.execute({ action: 'scene' }), /Закрытая сцена/);
    await assert.rejects(b.execute({ action: 'api', symbol: 'bpy.data.objects' }), /wrong property/);
});

test('Закрытие сессии отменяет текущую команду и очередь, освобождает stdio', async () => {
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const b = setup((name, _, signal) => {
        if (name === 'get_scene_info') {
            started();
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
    });
    const done = Promise.all([1, 2].map(() => assert.rejects(b.execute({ action: 'scene' }), { name: 'AbortError' })));
    await ready;
    await b.close();
    await done;
    assert.equal(b.calls.length, 2);
    assert.equal(b.connections[0].connectionState, 'closed');
    await assert.rejects(b.execute({ action: 'scene' }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(b.connections.length, 1);
});

const closed = { ...text('Blender закрыт. Повтори get_addon_status с тем же task_id и проверь сцену.'), isError: true };

test('После простоя восстанавливает собственный task_id, проверяет содержимое сцены и повторяет только чтение', async () => {
    let first = true;
    const b = setup(name => {
        if (name === 'get_scene_info') return text('Куб');
        if (name === 'execute_blender_code' && first) {
            first = false;
            return closed;
        }
    });
    const result = await b.execute({ action: 'api', symbol: 'bpy.data.objects' });
    assert.match(result.content[0].text, /перезапущен.*\nКуб/);
    assert.deepEqual(b.calls.map(([name]) => name),
        ['get_addon_status', 'execute_blender_code', 'get_addon_status', 'get_scene_info', 'execute_blender_code']);
    assert.ok(b.calls.slice(1).every(([, args]) => args.task_id === id(1)));
});

test('После простоя код требует нового подтверждения. Неопределённый сбой не вызывает повторного исполнения', async () => {
    const ctx = { hasUI: true, ui: { confirm: async () => true } };
    for (const error of [closed, { ...text('Обрыв связи'), isError: true }]) {
        const b = setup(name => name === 'execute_blender_code' ? error : undefined);
        await assert.rejects(b.execute({ action: 'execute', code: 'print(1)' }, { ctx }),
            error === closed ? /Код не запускался.*\nBlender перезапущен/ : /Обрыв связи/);
        assert.equal(b.calls.filter(([name]) => name === 'execute_blender_code').length, 1);
        assert.equal(b.calls.at(-1)[0], error === closed ? 'get_scene_info' : 'execute_blender_code');
    }
});
