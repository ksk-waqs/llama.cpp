import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Pi уже поставляет клиент MCP. Загружаем его только по первому обращению к Blender.
async function connectBlender(signal) {
    const hub = process.env.GLIMMER_SKILLS_DIR || 'E:\\DEV\\skills';
    if (process.platform !== 'win32' || !/^[A-Za-z]:[\\/]/.test(hub)) {
        throw Error('Для Blender нужен локальный каталог навыков в Windows. Проверь GLIMMER_SKILLS_DIR.');
    }
    const server = join(hub, 'mcp', 'blender.py');
    if (!existsSync(server)) throw Error('Не найден сервер отдельных сцен Blender: ' + server);
    const command = [
        join(process.env.ProgramFiles || 'C:\\Program Files', 'WinGet/Links/uvx.exe'),
        join(homedir(), '.local/bin/uvx.exe'),
        join(homedir(), 'AppData/Local/Microsoft/WinGet/Links/uvx.exe'),
    ].find(existsSync);
    if (!command) throw Error('Для установленного Blender MCP не найден uvx.exe.');
    const pi = join(process.env.APPDATA || join(homedir(), 'AppData/Roaming'),
        'npm/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-mcp/dist/index.js');
    if (!existsSync(pi)) throw Error('Не найден клиент MCP в установленном пакете Pi.');
    const { McpClient, StdioTransport } = await import(pathToFileURL(pi).href);
    signal.throwIfAborted();
    const rpc = new McpClient({ name: 'glimmer-blender', version: '1', connectTimeoutMs: 120000, requestTimeoutMs: 300000 });
    // Повторяем параметры рабочего сервера хаба. Из каталога проекта ничего не исполняем.
    const transport = new StdioTransport({
        command, cwd: hub,
        args: ['--offline', '--no-python-downloads', '--no-config', '--from=mcp-for-blender==2.5.2', 'python', '-I', server, '--codex'],
        env: { BLENDER_MCP_SAFE_MODE: '1', PYTHONDONTWRITEBYTECODE: '1' },
    });
    let interrupted;
    const cancel = () => { interrupted = rpc.close(); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        await rpc.connect(transport);
        const tools = await rpc.listTools({ signal });
        for (const name of ['get_addon_status', 'get_scene_info', 'look', 'execute_blender_code']) {
            const schema = tools.find(t => t.name === name)?.inputSchema;
            if (schema?.properties?.task_id?.type !== 'string' ||
                (name !== 'get_addon_status' && !schema.required?.includes('task_id'))) {
                throw Error('Сервер Blender не поддерживает изоляцию задач. Проверь mcp/blender.py.');
            }
        }
        return rpc;
    } catch (error) {
        await (interrupted ?? rpc.close());
        signal.throwIfAborted();
        throw Error('Не удалось запустить локальный Blender MCP. ' + error.message, { cause: error });
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}

// Собираем обращение только из проверенных идентификаторов. Вызывается метод
// получения описания RNA, сам оператор и значения свойств сцены не используются.
function apiCode(symbol) {
    if (typeof symbol !== 'string' || symbol.length > 180 ||
        !/^bpy\.(?:ops\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*|(?:data|context)\.[A-Za-z]\w*|types\.[A-Za-z]\w*(?:\.[A-Za-z]\w*)?)$/.test(symbol)) {
        throw Error('Укажи полное имя без скобок, например bpy.ops.render.render, bpy.data.objects или bpy.types.Object.select_set.');
    }
    const [, group, owner, name] = symbol.split('.');
    const operator = group === 'ops';
    const struct = operator
        ? 'bpy.ops.' + owner + '.' + name + '.get_rna_type()'
        : group === 'types' ? 'bpy.types.' + owner + '.bl_rna'
        : group === 'data' ? 'bpy.data.bl_rna' : 'bpy.context.bl_rna';
    const field = operator ? '' : group === 'types' ? name || '' : owner;
    return [
        'import bpy',
        'def describe(p):',
        '    target = getattr(p, "fixed_type", None)',
        '    flags = " -> " + target.identifier if target else ""',
        '    if p.type == "ENUM": flags += " [" + ", ".join(v.identifier for v in p.enum_items)[:240] + "]"',
        '    print(p.identifier + ": " + p.type + flags, p.description[:280])',
        'print("Blender", bpy.app.version_string, "|", ' + JSON.stringify(symbol) + ')',
        'try:',
        '    rna = ' + struct,
        '    field = ' + JSON.stringify(field),
        '    if not field:',
        '        print(rna.name, rna.description)',
        '        for p in list(rna.properties)[:70]:',
        '            if p.identifier != "rna_type": describe(p)',
        '    elif field in rna.properties: describe(rna.properties[field])',
        '    else:',
        '        f = rna.functions[field]',
        '        print(f.identifier, f.description)',
        '        for p in f.parameters: describe(p)',
        'except (AttributeError, KeyError, RuntimeError):',
        '    print("Символ не найден в RNA этой версии Blender.")',
    ].join('\n');
}

const sceneArgs = () => ({ fields: ['settings', 'location', 'size', 'details', 'materials', 'hidden'] });

function request({ action, mode = 'viewport', shading = 'solid', symbol, code, newTask }) {
    if (newTask !== undefined && typeof newTask !== 'boolean') throw Error('newTask должен быть логическим значением.');
    if (code !== undefined && action !== 'execute') throw Error('Код допускается только в execute.');
    switch (action) {
        case 'status': return ['get_addon_status', {}];
        case 'scene': return ['get_scene_info', sceneArgs()];
        case 'look':
            if (!['viewport', 'camera', 'angles'].includes(mode) ||
                !['solid', 'material', 'wireframe', 'xray', 'rendered'].includes(shading)) throw Error('Неизвестный режим просмотра Blender.');
            return ['look', { mode, shading, max_size: 960 }];
        case 'api': return ['execute_blender_code', { code: apiCode(symbol) }];
        case 'execute':
            if (typeof code !== 'string' || !code.trim() || code.length > 8192 ||
                /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/.test(code)) {
                throw Error('Нужен короткий скрипт Blender без управляющих символов, до 8192 знаков.');
            }
            return ['execute_blender_code', { code }];
        default: throw Error('Доступны status, scene, look, api и execute.');
    }
}

class ClosedScene extends Error {}

async function call(rpc, name, args, signal) {
    signal.throwIfAborted();
    const reply = await rpc.callTool(name, args, { signal });
    let text = reply.content.filter(x => x.type === 'text').map(x => x.text).join('\n').trim();
    if (reply.isError && text.startsWith('Blender закрыт. Повтори get_addon_status')) throw new ClosedScene(text);
    if (reply.isError || /^(?:Error\b|Rejected by safe mode\b)/i.test(text)) {
        throw Error(text.slice(0, 2048) || 'Blender MCP вернул ошибку.');
    }
    if (name === 'execute_blender_code' && text.startsWith('Code executed successfully:')) {
        text = text.slice('Code executed successfully:'.length).trim() || 'Скрипт завершился без вывода. Проверь результат через scene или look.';
    }
    const content = [];
    if (text) content.push({ type: 'text', text: text.length <= 12000 ? text : text.slice(0, 12000) + '\n… вывод обрезан' });
    if (name === 'look') {
        const image = reply.content.find(x => x.type === 'image' && typeof x.data === 'string' &&
            ((x.mimeType === 'image/png' && x.data.startsWith('iVBORw0KGgo')) ||
             (x.mimeType === 'image/jpeg' && x.data.startsWith('/9j/'))));
        if (!image) throw Error('Blender не вернул кадр. ' + text.slice(0, 490));
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
    }
    if (!content.length) throw Error('Пустой ответ Blender MCP.');
    return { content };
}

export function createBlenderBridge({ connect = connectBlender } = {}) {
    let rpc, task, session;
    let lifetime = new AbortController();
    let tail = Promise.resolve();
    // Два параллельных вызова Pi должны получить одну сцену и согласованный порядок операций.
    function enqueue(work) {
        const next = tail.then(work);
        tail = next.then(() => {}, () => {});
        return next;
    }
    async function disconnect() {
        const old = rpc;
        rpc = task = session = undefined;
        await old?.close();
    }
    async function checkTask(signal) {
        const { content } = await call(rpc, 'get_addon_status', task ? { task_id: task } : {}, signal);
        const text = content[0].text;
        const id = text.match(/^\{\s*"task_id"\s*:\s*"([0-9a-f]{32})"/)?.[1];
        if (!id || (task && id !== task)) throw Error('Blender не подтвердил отдельную сцену. Запрос остановлен.');
        task = id;
        return text.match(/"blender_version"\s*:\s*"([^"]{1,60})"/)?.[1] || '';
    }
    async function run(params, ctx, signal) {
        signal.throwIfAborted();
        const [name, args] = request(params);
        if (params.action === 'execute') {
            if (!ctx?.hasUI || typeof ctx.ui?.confirm !== 'function' ||
                await ctx.ui.confirm('Запустить Python в отдельной сцене Blender?',
                    'Скрипт может изменить сцену и записать файлы.\n\n' + args.code, { signal }) !== true) {
                throw Error('Пользователь не подтвердил выполнение Python в Blender. Код не запускался.');
            }
            signal.throwIfAborted();
        }
        const current = ctx?.sessionManager?.getSessionId?.();
        if (session !== current) await disconnect();
        session = current;
        if (!rpc || rpc.connectionState === 'closed') rpc = await connect(signal);
        if (params.newTask) task = undefined;
        if (!task || name === 'get_addon_status') {
            const version = await checkTask(signal);
            if (name === 'get_addon_status') {
                return { content: [{ type: 'text', text: 'Blender ' + version + '. Отдельный сеанс доступен. Проверь сцену через scene.' }] };
            }
        }
        try {
            return await call(rpc, name, { ...args, task_id: task }, signal);
        } catch (error) {
            // После штатного простоя возвращаемся к своему task_id. Предыдущий файл
            // мог выгрузиться. Не воспроизводим разрешённый для другой сцены код.
            if (!(error instanceof ClosedScene)) throw error;
            await checkTask(signal);
            const info = await call(rpc, 'get_scene_info', { ...sceneArgs(), task_id: task }, signal);
            const message = 'Blender перезапущен после простоя. Сверь сцену с задачей.\n' + info.content[0].text;
            if (params.action === 'execute') throw Error('Код не запускался.\n' + message);
            const result = name === 'get_scene_info' ? [] : (await call(rpc, name, { ...args, task_id: task }, signal)).content;
            return { content: [{ type: 'text', text: message }, ...result] };
        }
    }
    return {
        execute(params, { ctx, signal } = {}) {
            const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
            return enqueue(() => run({ ...params }, ctx, active));
        },
        close() {
            lifetime.abort();
            lifetime = new AbortController();
            return enqueue(disconnect);
        },
    };
}
