import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import test from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { publicUrl, webRead, webSearch } from './agent/web.mjs';

const url = 'https://docs.blender.org/api/current/bpy.ops.render.html';
const publicDNS = [{ family: 4, address: '8.8.8.8' }];
const page = (body, type = 'text/html; charset=utf-8') => ({ body, headers: { 'content-type': type } });
const json = obj => page(JSON.stringify(obj), 'application/json');
const redirect = location => ({ status: 302, headers: { location } });

// Подменяем транспорт, а не сам загрузчик: вызываются те же проверки DNS, заголовков и переходов.
function network(t, ...pages) {
    const calls = [];
    t.mock.method(dns, 'lookup', (host, opts, cb) => {
        assert.equal(opts.all, true);
        const call = calls.at(-1);
        assert.equal(host, call.url.hostname);
        call.resolveCount++;
        cb(null, call.page.records ?? publicDNS);
    });
    t.mock.method(https, 'request', (target, options, send) => {
        const p = pages[calls.length];
        const call = { url: target, options, page: p, resolveCount: 0 };
        calls.push(call);
        assert.ok(p, 'Лишний запрос ' + target.hostname);
        const req = new EventEmitter();
        req.end = body => {
            call.body = body;
            options.lookup(target.hostname, { all: p.all }, (err, address) => {
                if (err) return req.emit('error', err);
                call.address = address;
                const response = Readable.from((p.chunks ?? [p.body ?? '']).map(val => Buffer.from(val)));
                response.statusCode = p.status ?? 200;
                response.headers = p.headers ?? {};
                call.response = response;
                p.hook?.();
                send(response);
            });
        };
        return req;
    });
    return calls;
}

test('Поиск Exa понимает поток MCP, показывает первоисточник, выбирает фрагмент с нужным API и убирает дубли', async t => {
    const query = 'Справка Blender bpy.ops.render.render';
    const snippet = 'Render Operators\n' + 'x'.repeat(900) + '\nbpy.ops.render. render(write_still=False)';
    const record = 'Title: Render Operators\nURL: ' + url + '\nPublished: N/A\nAuthor: N/A\nHighlights:\n' + snippet;
    const text = [record, record, 'Title: Local\nURL: https://localhost/admin\nHighlights: blocked',
        'Title: API\nURL: https://docs.blender.org/api/current/\nText: API',
        'Title: Third\nURL: https://www.blender.org/\nHighlights: extra'].join('\n\n---\n\n');
    const data = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });
    const calls = network(t, page('event: message\r\ndata: ' + data + '\r\n\r\n', 'text/event-stream'));
    const output = await webSearch({ query, limit: 2 });
    assert.match(output, /Exa.*Внешние данные/);
    assert.match(output, /render\. render\(write_still=False\)/);
    assert.equal(output.split(url).length, 2);
    assert.match(output, /\[2\] API/);
    assert.doesNotMatch(output, /Third|Local|blocked/);
    const [{ options, url: sent, body }] = calls;
    assert.equal(sent.href, 'https://mcp.exa.ai/mcp');
    assert.equal(options.method, 'POST');
    const rpc = JSON.parse(body);
    assert.equal(rpc.params.name, 'web_search_exa');
    assert.equal(rpc.params.arguments.query, query);
    assert.equal(rpc.params.arguments.numResults, 2);
    assert.equal(calls.length, 1);
});

test('У MDN и Microsoft Learn свои источники и локали, запросы не уходят другим сервисам', async t => {
    const mdn = json({ documents: [
        { title: 'Подмена', mdn_url: '//other.org/test' },
        { title: 'Подмена домена', mdn_url: 'https://developer.mozilla.org.other.org/ru/docs/' },
        { title: 'Подмена поддоменом', mdn_url: 'https://other.developer.mozilla.org/ru/docs/' },
        { title: 'Массив', mdn_url: '/ru/docs/Glossary/Array', summary: 'Порядок элементов' },
    ] });
    const learn = json({ results: [{ title: 'Get-ChildItem', url: 'https://learn.microsoft.com/en-us/powershell/', description: 'Gets items' }] });
    const calls = network(t, mdn, learn, redirect('https://learn.microsoft.com.other.org/'));
    const fromMDN = await webSearch({ query: 'массив', source: 'mdn' });
    const fromLearn = await webSearch({ query: 'Get-ChildItem', source: 'learn', limit: 1 });
    assert.match(fromMDN, /MDN.*\n\n\[1\] Массив\nhttps:\/\/developer\.mozilla\.org\/ru\/docs\/Glossary\/Array\nПорядок/);
    assert.doesNotMatch(fromMDN, /Подмена/);
    assert.match(fromLearn, /Microsoft Learn.*\n\n\[1\] Get-ChildItem/);
    assert.deepEqual(calls.map(c => c.url.hostname), ['developer.mozilla.org', 'learn.microsoft.com']);
    assert.equal(calls[0].url.searchParams.get('locale'), 'ru');
    assert.equal(calls[0].url.searchParams.get('q'), 'массив');
    assert.equal(calls[1].url.searchParams.get('locale'), 'en-us');
    assert.equal(calls[1].url.searchParams.get('$top'), '1');
    await assert.rejects(webSearch({ query: 'Get-ChildItem', source: 'learn' }), /другой домен/);
    assert.equal(calls.length, 3);
});

test('Лимит или сбой поиска объясняются, без автоматического повтора и утечки запроса', async t => {
    const calls = network(t, { status: 429 }, json({ result: { isError: true, content: [{ text: 'Rate limit' }] } }),
        json({ documents: [] }), redirect('https://other.org/'), page('captcha'), { status: 403 });
    for (const re of [/бесплатный лимит.*source=mdn/, /бесплатный лимит.*source=mdn/]) {
        await assert.rejects(webSearch({ query: 'docs' }), re);
    }
    await assert.rejects(webSearch({ query: 'docs', source: 'mdn' }), /ссылок.*source=web/);
    for (const re of [/HTTP 302/, /формат выдачи/, /HTTP 403/]) {
        await assert.rejects(webSearch({ query: 'docs' }), re);
    }
    assert.equal(calls.length, 6);
    assert.ok(calls.every(c => c.url.hostname !== 'other.org'));
});

test('Пути, реквизиты, невалидные параметры, IP и локальные URL отклоняются до сети', async t => {
    const calls = network(t);
    const secret = 'example-part-should-stay-local';
    assert.equal(publicUrl(url).href, url);
    for (const bad of ['file:///C:/hello', 'http://public.org/', 'https://127.1', 'https://0x7f000001', 'https:public.org',
        'https://docs.blender.org\\other.org', 'https://docs.blender.org\n.attacker.org/', 'https://user@localhost/',
        'https://[::ffff:127.0.0.1]', 'https://[::1]', 'https://localhost', 'https://intranet', 'https://pc.local/',
        'https://my.home.arpa', 'https://something.localhost./', 'https://public.org:9000/',
        'https://name:' + secret + '@public.org/', url + '?Token=' + secret, url + '?x=access_token%253D' + secret,
        url + '?X-Amz-Signature=' + secret]) {
        await assert.rejects(webRead({ url: bad }), e => !e.message.includes(secret));
    }
    for (const query of [' ', 'x'.repeat(513), 'C:\\Users\\Owner\\source', '/home/user/secret', 'a\nb',
        'docs name@example.org', 'http 192.168.0.7:3000', 'user%40mail.example.com',
        'const x = "' + secret + '"', 'func start() { return }', 'from config import token',
        'FOO_SECRET_ACCESS_KEY=' + secret, 'GLIMMER_TOKEN=' + secret, 'DB_PASSWORD=' + secret,
        'file:///etc/' + secret, 'https://example.org/?session_id=' + secret,
        'ghp_' + secret, 'api_key=' + secret, 'Bearer ' + secret, 'https://localhost/test',
        'https://user:' + secret + '@public.org/']) {
        await assert.rejects(webSearch({ query }), e => !e.message.includes(secret));
    }
    for (const args of [{ limit: 0 }, { limit: 9 }, { limit: 1.2 }, { source: 'constructor' }, { source: '__proto__' }]) {
        await assert.rejects(webSearch({ query: 'docs', ...args }));
    }
    await assert.rejects(webRead({ url, offset: -1 }));
    await assert.rejects(webRead({ url, query: 'x'.repeat(257) }));
    assert.equal(calls.length, 0);
});

test('Поток MCP может разрывать русские буквы и границы сообщений, присылать уведомления и держать канал открытым', async t => {
    const obj = { jsonrpc: '2.0', id: 1, result: { content: [{ text: 'Title: Пример\nURL: ' + url + '\nHighlights:\nТекст' }] } };
    const frame = Buffer.from(': ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\n' +
        'event: message\r\ndata: ' + JSON.stringify(obj) + '\r\n\r\n');
    const chunks = Array.from(frame, byte => Buffer.from([byte]));
    chunks.push(Buffer.from('data: сообщение после ответа\n\n'));
    const calls = network(t, { chunks, headers: { 'content-type': 'text/event-stream; charset=UTF-8' } });
    const result = await webSearch({ query: 'вопрос' });
    assert.match(result, /Пример/);
    assert.match(result, /Текст/);
    assert.equal(calls[0].response.destroyed, true);
});

test('Предел в 2 МиБ действует до и после распаковки gzip, Brotli и deflate', async t => {
    const compressed = (method, bytes) => ({ body: bytes, headers: { 'content-type': 'text/html', 'content-encoding': method } });
    const methods = [['gzip', gzipSync], ['br', brotliCompressSync], ['deflate', deflateSync]];
    const html = Buffer.from('<main>Страница</main>');
    const large = Buffer.alloc(2 * 1024 * 1024 + 1, 97);
    network(t, ...methods.map(([name, zip]) => compressed(name, zip(html))),
        ...methods.map(([name, zip]) => compressed(name, zip(large))),
        compressed('gzip', large), compressed('gzip', html), compressed('wrong', html));
    for (const _ of methods) assert.match(await webRead({ url }), /Страница/);
    for (const _ of methods) await assert.rejects(webRead({ url }), /2 МиБ/);
    await assert.rejects(webRead({ url }), /2 МиБ/);
    await assert.rejects(webRead({ url }), /распаковки/);
    await assert.rejects(webRead({ url }), /сжатие/);
});

test('Страница без содержимого не превращает разметку, заголовок или скрипт в ответ', async t => {
    network(t, page('<head><title>Название</title></head><script>' + 'a'.repeat(1500000) + '</script>'),
        page('<body><main>' + '<div></div>'.repeat(90000) + '&nbsp;\u200b</main></body>'),
        page('<article>  \u200b <style>левая колонка</style><script>невидимый текст'));
    for (let i = 0; i < 3; i++) await assert.rejects(webRead({ url }), /Нет видимого текста/);
});

test('Дедлайн охватывает переходы и прерывает поиск с понятным сообщением', async t => {
    const timeout = new AbortController();
    t.mock.method(AbortSignal, 'timeout', ms => {
        assert.equal(ms, 12000);
        return timeout.signal;
    });
    const calls = network(t, redirect('/next'), { ...page('answer'), hook: () => timeout.abort() });
    await assert.rejects(webRead({ url }), /12 секунд/);
    await assert.rejects(webSearch({ query: 'docs' }), /12 секунд.*source=mdn/);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.signal, calls[1].options.signal);
});

test('Блокируются служебные сети, смешанные ответы DNS и подмена адреса на перенаправлении', async t => {
    const addresses = ['127.0.0.1', '10.9.4.17', '192.168.1.1', '172.31.0.1', '100.64.0.1', '169.254.169.254',
        '198.18.0.1', '192.0.2.1', '224.0.0.1', '0.0.0.0', '::ffff:127.0.0.1', '::1', 'fe80::1', 'fc00::1',
        '2001:db8::1', '2002:7f00:1::1', '64:ff9b::7f00:1'];
    const mixed = addresses.map(address => ({ records: [...publicDNS, { address, family: address.includes(':') ? 6 : 4 }] }));
    const calls = network(t, ...mixed, redirect('/redirect'), mixed[0], redirect('https://127.0.0.1/'),
        redirect('file:///path'), redirect('https://public.org/?signature=sensitive'));
    for (const _ of addresses) await assert.rejects(webRead({ url }), /DNS/);
    await assert.rejects(webRead({ url }), /DNS/);
    for (let i = 0; i < 3; i++) await assert.rejects(webRead({ url }), /HTTPS|секреты/);
    assert.equal(calls.length, addresses.length + 5);
    assert.ok(calls.every(c => c.resolveCount === 1));
    assert.ok(calls.every(c => !c.response || c.response.destroyed));
});

test('Передача проверенного IP, отсутствие cookies, один таймер и конечная ссылка при переходе', async t => {
    const calls = network(t, { ...redirect('/api/next'), all: true },
        { ...page('Text', 'text/plain'), records: [{ address: '2606:4700:4700::1111', family: 6 }] });
    const s = await webRead({ url, query: 'Text' });
    assert.match(s, /https:\/\/docs\.blender\.org\/api\/next/);
    assert.deepEqual(calls[0].address, publicDNS);
    assert.equal(calls[1].address, '2606:4700:4700::1111');
    for (const c of calls) {
        assert.equal(c.resolveCount, 1);
        assert.equal(c.options.agent, false);
        assert.equal(c.options.rejectUnauthorized, true);
        assert.equal(c.options.autoSelectFamily, false);
        assert.equal(c.options.signal, calls[0].options.signal);
        assert.equal(c.body, undefined);
        assert.deepEqual(Object.keys(c.options.headers).sort(), ['Accept-Encoding', 'User-Agent']);
        assert.equal(c.url.search, '');
    }
});

test('Текст документации сохраняет код и ссылки на источник, пропускает навигацию и скрытые скрипты', async t => {
    const html = '<title>İ API &amp; обзор</title><body><header>лишнее</header><article role="main">' +
        '<nav>лишнее</nav><p>&#1040;&#x411;</p><style>лишнее</style><!-- лишнее -->' +
        '<span>bpy.ops.render.</span><span>render</span>(<em>*</em>, write_still=False)\u202e' +
        '<pre>fn go&lt;T&gt;()\n  body()</pre><script>лишнее</script></article><footer>лишнее</footer></body>';
    network(t, page(html), page(html), page(html), page('Текст<script>лишнее'));
    const s = await webRead({ url, query: 'bpy.ops.render.render(*' });
    assert.match(s, /İ API & обзор/);
    assert.match(s, /АБ/);
    assert.match(s, /bpy\.ops\.render\.render\(\*, write_still=False\)/);
    assert.match(s, /fn go<T>\(\)\n  body\(\)/);
    assert.doesNotMatch(s, /лишнее|\u202e/);
    assert.ok(s.includes(url));
    await assert.rejects(webRead({ url, query: '.*' }), /не найден/);
    await assert.rejects(webRead({ url, offset: 10000 }), /пределами/);
    assert.doesNotMatch(await webRead({ url }), /лишнее/);
});

test('Длинные страницы читаются по смещению, фрагмент ищется локально и без учёта регистра', async t => {
    const data = page('A'.repeat(15500) + 'Команда(123)', 'text/plain');
    const calls = network(t, data, data, data);
    const first = await webRead({ url });
    const second = await webRead({ url, offset: 10000 });
    const focus = await webRead({ url, query: 'команда(123)' });
    assert.match(first, /offset=10000/);
    assert.doesNotMatch(first, /Команда/);
    assert.ok(first.length < 10500);
    assert.ok(second.endsWith('Команда(123)'));
    assert.ok(focus.endsWith('Команда(123)'));
    assert.ok(focus.length < 700);
    assert.ok(calls.every(c => c.url.href === url && c.body === undefined));
});

test('Лимиты размера, формата, числа переходов и отмена без сети или во время ответа', async t => {
    const control = new AbortController();
    const size = 2 * 1024 * 1024;
    const calls = network(t, ...Array(5).fill(redirect('/loop')), page('pdf', 'application/pdf'), page('\0a'),
        { headers: { 'content-type': 'text/plain', 'content-length': String(size + 1) } },
        { headers: { 'content-type': 'text/plain' }, chunks: [Buffer.alloc(size), 'x'] },
        { ...page('response'), hook: () => control.abort() });
    await assert.rejects(webRead({ url }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(calls.length, 0);
    await assert.rejects(webRead({ url }), /переходов/);
    await assert.rejects(webRead({ url }), /текстовая/);
    await assert.rejects(webRead({ url }), /двоичные/);
    await assert.rejects(webRead({ url }), /2 МиБ/);
    await assert.rejects(webRead({ url }), /2 МиБ/);
    await assert.rejects(webRead({ url }, { signal: control.signal }), { name: 'AbortError' });
    assert.equal(calls.length, 10);
});
