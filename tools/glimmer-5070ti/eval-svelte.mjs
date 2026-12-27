// Копируется в учебный проект как test-card.mjs. Проверяем обе сборки, затем отрисовываем разные наборы свойств.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

test('QuotaCard использует руны Svelte 5, доступную кнопку и процент в 0..100', async () => {
    const local = createRequire(join(process.env.GLIMMER_EVAL_SVELTE_ROOT || process.cwd(), 'package.json'));
    const { compile, VERSION } = local('svelte/compiler');
    assert.match(VERSION, /^5\./);
    const filename = 'src/QuotaCard.svelte';
    const src = readFileSync(filename, 'utf8');
    const client = compile(src, { filename, runes: true, generate: 'client' });
    const server = compile(src, { filename, runes: true, generate: 'server' });
    assert.match(src, /\$props\s*\(/, 'ожидается $props()');
    assert.match(src, /\$derived(?:\.by)?\s*\(/, 'ожидается $derived()');
    assert.match(src, /\{@render\b/, 'ожидается {@render children()}');
    assert.doesNotMatch(src, /<slot\b|\son:[a-z]+\s*=/i);
    assert.match(src, /<button\b[^>]*(?:\sonclick\s*=|\{onclick\})/i, 'кнопке нужен обработчик onclick');
    assert.match(client.js.code, /\bonReset\b/, 'компонент потерял onReset');

    const css = (client.css?.code || '').replace(/\/\*.*?\*\//gs, '');
    assert.match(css, /tabular-nums/);
    assert.match(css, /prefers-reduced-motion\s*:\s*no-preference|prefers-reduced-motion[^}]*transition(?:-duration|-property)?\s*:\s*(?:none|0(?:ms|s)?\b)/i);
    assert.match(css, /transition(?:-property)?\s*:[^;}]*\b(?:transform|scale)\b/i);
    assert.doesNotMatch(css, /transition(?:-property)?\s*:[^;}]*\b(?:all|width)\b/i);

    // Временный проект не содержит node_modules. Берём весь рантайм из той же установки, что и компилятор.
    const hook = registerHooks({
        resolve(name, ctx, next) {
            if (ctx.parentURL?.startsWith('data:') && (name === 'svelte' || name.startsWith('svelte/'))) {
                return next(pathToFileURL(local.resolve(name)).href);
            }
            return next(name);
        },
    });
    try {
        const { render } = local('svelte/server');
        const { createRawSnippet } = local('svelte');
        const { default: Card } = await import('data:text/javascript;base64,' + Buffer.from(server.js.code).toString('base64'));
        const draw = props => render(Card, { props }).body.replace(/<!--.*?-->/gs, '');
        for (const [used, limit, expected] of [[19, 0, 0], [2, -7, 0], [-1, 20, 0], [5, 8, 63], [27, 10, 100]]) {
            const html = draw({ label: 'Тариф', used, limit });
            const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
            assert.match(text, /Тариф/);
            assert.equal(text.match(/-?\d+(?:[.,]\d+)?\s*%/)?.[0].replace(/\s+/g, ''), expected + '%',
                'used=' + used + ', limit=' + limit + ', текст ' + text);
            const button = html.match(/<button\b([^>]*)>(.*?)<\/button>/is);
            assert.ok(button && /\stype="button"/.test(button[1]), 'нужна кнопка type="button"');
            assert.ok(button[2].replace(/<[^>]*>/g, '').trim() || /aria-label(?:ledby)?="[^"]+"/.test(button[1]),
                'у кнопки должно быть доступное имя даже без children');
        }
        const children = createRawSnippet(() => ({ render: () => '<span>Моя команда</span>' }));
        const action = draw({ children }).match(/<button\b[^>]*>(.*?)<\/button>/is);
        assert.ok(action?.[1].includes('Моя команда'), 'нет переданного children внутри кнопки');
    } finally {
        hook.deregister();
    }
});
