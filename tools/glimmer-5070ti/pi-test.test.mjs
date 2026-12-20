import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { findPi, run, verify } from './pi-test.mjs';

const model = 'glimmer-base';
const text = 'key=abcd\ncopy=abcd\n';
const read = { type: 'tool_execution_end', toolName: 'read', isError: false, result: { content: [{ type: 'text', text: 'key=abcd' }] } };
const edit = { type: 'tool_execution_end', toolName: 'edit', isError: false };
const done = { type: 'message_end', message: { role: 'assistant', model, provider: 'glimmer-test', stopReason: 'stop',
    content: [{ type: 'text', text: 'OK' }] } };
const log = (...events) => events.map(e => JSON.stringify(e)).join('\n');

test('require a matching model, read, edit and exact final bytes', async () => {
    await assert.rejects(run('glimmer-other'), /--model/);
    await assert.rejects(run(model, '9931@example.com'), /Invalid loopback port/);
    verify(log(read, edit, done), model, 'abcd', text);
    for (const events of [[done], [edit, read, done], [read, done], [read, edit], [read, { ...edit, isError: true }, done]]) {
        assert.throws(() => verify(log(...events), model, 'abcd', text));
    }
    assert.throws(() => verify(log(read, edit, done), 'glimmer-df', 'abcd', text));
    assert.throws(() => verify(log(read, edit, done), model, 'abcd', text + 'extra'));
    const empty = { ...done, message: { ...done.message, content: [] } };
    assert.throws(() => verify(log(read, edit, empty), model, 'abcd', text));
});

// Настоящий Pi и имитация сервера на отдельном случайном порту.
test('Pi RPC with a mock router and streaming tool calls', async t => {
    try { findPi(); } catch { return t.skip('Pi is not installed'); }
    let mode = 'read';
    async function handle(req, res) {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/models') return res.end(JSON.stringify({ data: [{ id: model }] }));
        if (req.url === '/props?model=' + model) return res.end(JSON.stringify({
            model_alias: mode === 'other' ? 'other-model' : model,
            total_slots: mode === 'parallel' ? 2 : 1,
            default_generation_settings: { n_ctx: mode === 'small' ? 8192 : 32768 },
        }));
        assert.equal(req.url, '/v1/chat/completions');
        let data = '';
        for await (const chunk of req) data += chunk;
        const body = JSON.parse(data);
        assert.equal(body.model, model);
        assert.equal(body.reasoning_effort, 'low');
        assert.deepEqual(body.tools.map(t => t.function.name).sort(), ['edit', 'read']);
        const id = 'call_' + mode;
        const arg = { path: mode === 'blocked' ? 'agent/models.json' : 'ticket.txt' };
        if (mode === 'edit') {
            const key = /key=([a-f0-9]{12})/.exec(JSON.stringify(body.messages.at(-1)))?.[1];
            assert.ok(key, 'read result contains the fresh random value');
            arg.edits = [{ oldText: 'pending', newText: key }];
        }
        const name = mode === 'blocked' ? 'read' : mode;
        const tool = { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(arg) } };
        const final = mode === 'done';
        res.setHeader('Content-Type', 'text/event-stream');
        const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
            id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }],
        }) + '\n\n');
        send({ role: 'assistant', ...(final ? { content: 'OK' } : { tool_calls: [tool] }) });
        send({}, final ? 'stop' : 'tool_calls');
        res.end('data: [DONE]\n\n');
        mode = mode === 'read' ? 'edit' : 'done';
    }
    const server = createServer((req, res) => handle(req, res).catch(e => {
        res.writeHead(400).end();
        throw e;
    }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    await run(model, server.address().port);
    mode = 'blocked';
    await assert.rejects(run(model, server.address().port), /forbidden tool/);
    for (mode of ['small', 'parallel', 'other']) {
        await assert.rejects(run(model, server.address().port), /one 32768-token slot/);
    }
});
