// Временная фикстура для настоящего Pi. Сгенерированный текст не выполняется.
import { provider as localProvider } from './pi.mjs';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const usage = 'node pi-test.mjs [--model glimmer-df|glimmer-base|qwen4-unbound]';
const exec = promisify(execFile);

// При запуске все инструменты выключены. Это расширение включает только read и edit.
const guard = `export default function (pi) {
    let calls = 0;
    pi.on('tool_call', e => {
        if (++calls > 6 || !['read','edit'].includes(e.toolName) || e.input?.path !== 'ticket.txt')
            return { block: true, terminate: true, reason: 'Only ticket.txt is allowed.' };
    });
    pi.on('session_start', () => pi.setActiveTools(['read','edit']));
}`;

// В Windows запускаем точку входа npm напрямую, без командной оболочки.
export function findPi() {
    for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
        const exe = join(dir, process.platform === 'win32' ? 'pi.exe' : 'pi');
        if (existsSync(exe)) return [exe];
        const cli = join(dir, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
        if (existsSync(cli)) return [process.execPath, cli];
    }
    throw Error('Pi missing from PATH. Install @earendil-works/pi-coding-agent globally and reopen the terminal.');
}

export function verify(log, model, nonce, contents) {
    let read = false, edited = false, done = false;
    for (const line of log.split(/\r?\n/).filter(Boolean)) {
        const event = JSON.parse(line);
        if (event.type === 'message_end' && event.message.role === 'assistant') {
            const m = event.message;
            if (m.provider !== 'glimmer-test' || m.model !== model) throw Error('Wrong Pi provider or model');
            done = edited && m.stopReason === 'stop' && m.content?.some(c => c.type === 'text' && c.text.trim());
        }
        if (event.type !== 'tool_execution_end') continue;
        if (event.isError !== false || !['read', 'edit'].includes(event.toolName)) throw Error('Failed or forbidden tool');
        if (event.toolName === 'read') {
            read ||= event.result.content.some(c => c.type === 'text' && c.text.includes(nonce));
        } else {
            if (!read) throw Error('Edit before confirmed read');
            edited = true;
        }
    }
    if (!done || contents !== `key=${nonce}\ncopy=${nonce}\n`) throw Error('Missing read, edit, final response or correct file contents');
}

// Тот же RPC через JSONL, что в графическом клиенте. Текст передаём в поле сообщения.
async function rpc(execution, model, baseUrl) {
    const { stdin, stdout } = execution.child;
    let buffer = '', phase = 'get_available_models', failure;
    const matches = m => m?.provider === 'glimmer-test' && m.id === model && m.baseUrl === baseUrl;
    const send = (type, message) => stdin.write(JSON.stringify({ id: type, type, message }) + '\n');
    stdin.on('error', e => { failure ??= e; });
    stdout.setEncoding('utf8').on('data', chunk => {
        if (failure) return;
        const lines = (buffer + chunk).split('\n');
        buffer = lines.pop();
        try {
            for (const line of lines) {
                const event = JSON.parse(line);
                if (event.type === 'response') {
                    if (!event.success || event.id !== phase || event.command !== phase) throw Error('RPC failed at ' + phase);
                    if (phase === 'get_available_models') {
                        if (!event.data?.models?.some(matches)) throw Error('Missing preset in the Pi RPC catalog');
                        phase = 'get_state';
                        send('get_state');
                    } else if (phase === 'get_state') {
                        if (!matches(event.data?.model) || event.data.thinkingLevel !== 'low')
                            throw Error('RPC selected a different model, endpoint or effort');
                        phase = 'prompt';
                        send('prompt', 'Read ticket.txt with read. Then use edit on ticket.txt to replace only pending with the exact value after key=. Keep everything else intact. Finally reply OK.');
                    } else if (event.data?.disposition === 'started') phase = 'running';
                    else throw Error('RPC prompt did not start');
                } else if (event.type === 'agent_settled' && phase === 'running') {
                    phase = 'done';
                    stdin.end();
                }
            }
        } catch (e) {
            failure = e;
            stdin.end();
        }
    });
    send('get_available_models');
    const result = await execution;
    if (failure) throw failure;
    if (phase !== 'done' || buffer.trim()) throw Error('Incomplete Pi RPC conversation');
    return result.stdout;
}

export async function run(model, port = 9931) {
    if (!['glimmer-df', 'glimmer-base', 'qwen4-unbound'].includes(model)) throw Error(usage);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid loopback port');
    const [file, ...prefix] = findPi();
    const origin = 'http://127.0.0.1:' + port;
    const opts = { redirect: 'error', signal: AbortSignal.timeout(180000) };
    let contextWindow;
    if (model === 'qwen4-unbound') {
        const healthRes = await fetch(origin + '/health', opts);
        const health = healthRes.ok ? await healthRes.json() : null;
        if (health?.service !== 'basalt' || health.loaded !== true || health.model !== model)
            throw Error('Basalt could not confirm loaded ' + model);
        const list = await fetch(origin + '/v1/models', opts);
        if (!list.ok || !(await list.json()).data?.some(m => m.id === model))
            throw Error('Missing Basalt model ' + model);
        contextWindow = health.max_context;
        if (!Number.isSafeInteger(contextWindow) || contextWindow < 32768)
            throw Error('Invalid Basalt context window for ' + model);
    } else {
        const list = await fetch(origin + '/models', opts);
        if (!list.ok || !(await list.json()).data?.some(m => m.id === model)) throw Error('Missing router preset ' + model);
        const props = await fetch(origin + '/props?model=' + model, opts);
        if (!props.ok) throw Error('Router could not load ' + model + ' (HTTP ' + props.status + ')');
        const info = await props.json();
        contextWindow = info.default_generation_settings?.n_ctx;
        if (![32768, 131072, 262144].includes(contextWindow) || info.total_slots !== 1 || info.model_alias !== model)
            throw Error('Expected one 32768-token slot (or 131072 / 262144) for ' + model);
    }

    const cwd = await mkdtemp(join(tmpdir(), 'glimmer-pi-'));
    try {
        const agent = join(cwd, 'agent');
        const ticket = join(cwd, 'ticket.txt');
        const nonce = randomBytes(6).toString('hex');
        await mkdir(agent);
        await writeFile(ticket, `key=${nonce}\ncopy=pending\n`);
        await writeFile(join(agent, 'guard.ts'), guard);
        // Явно задаём одну локальную модель и не полагаемся на автообнаружение.
        const provider = localProvider(model, origin + '/v1', contextWindow, 2048);
        await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { 'glimmer-test': provider } }));
        await writeFile(join(agent, 'settings.json'), JSON.stringify({
            defaultTools: [], retry: { enabled: false }, compaction: { enabled: false },
        }));
        const env = { HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, TMPDIR: cwd };
        for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'WINDIR']) {
            if (process.env[key]) env[key] = process.env[key];
        }
        const execution = exec(file, [...prefix, '--agent-dir', agent, '--provider', 'glimmer-test',
            '--model', model, '--mode', 'rpc', '--thinking', 'low', '--no-session', '--no-approve', '--offline',
            '--exclude-tools', 'bash,powershell,write,find,grep,ls',
            '--no-extensions', '-e', join(agent, 'guard.ts'), '--no-skills', '--no-mcp', '--no-context-files',
            '--no-themes', '--no-prompt-templates'],
            { cwd, env, windowsHide: true, timeout: 300000, killSignal: 'SIGKILL', maxBuffer: 8 << 20 });
        const stdout = await rpc(execution, model, provider.baseUrl);
        verify(stdout, model, nonce, await readFile(ticket, 'utf8'));
    } finally {
        await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const { values } = parseArgs({ options: {
            model: { type: 'string', default: 'glimmer-df' }, help: { type: 'boolean', short: 'h' },
        } });
        if (values.help) console.log(usage);
        else {
            await run(values.model);
            console.log('PASS', values.model, 'Pi RPC read and edited the isolated fixture correctly.');
        }
    } catch (e) {
        console.error('Pi test failed:', (e.stderr || e.cause?.message || e.message).slice(0, 500));
        process.exitCode = 1;
    }
}
