import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lookupApi } from './agent/knowledge.mjs';
import { listCases, materializeCase, parsePiRpcLog, verifyCaseOutcome } from './eval-tasks.mjs';

function sandbox(t) {
    const dir = mkdtempSync(join(tmpdir(), 'glimmer-eval-unit-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('все 4 кейса eval-tasks изначально падают на исходной фикстуре и проходят на эталонном решении', t => {
    const cases = listCases();
    assert.equal(cases.length, 4);

    // 1. svelte5-runes
    const d1 = sandbox(t);
    materializeCase('svelte5-runes', d1);
    assert.equal(verifyCaseOutcome('svelte5-runes', d1).passed, false);
    writeFileSync(join(d1, 'src', 'QuotaCard.svelte'), [
        '<script lang="ts">',
        '  import type { Snippet } from "svelte";',
        '  let { label = "Квота", used = 0, limit = 100, onReset, children }: {',
        '    label?: string; used?: number; limit?: number; onReset?: () => void; children?: Snippet;',
        '  } = $props();',
        '  const percent = $derived(limit <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((used / limit) * 100))));',
        '</script>',
        '<section class="card">',
        '  <header><h3>{label}</h3><span class="num">{percent}%</span></header>',
        '  <div class="track"><div class="bar" style="transform: scaleX({percent / 100})"></div></div>',
        '  <button type="button" class="reset" onclick={onReset}>{@render children?.()}</button>',
        '</section>',
        '<style>',
        '  .num { font-variant-numeric: tabular-nums; }',
        '  .bar { height: 8px; transform-origin: left; transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1); }',
        '  .reset:focus-visible { outline: 2px solid oklch(0.65 0.18 250); }',
        '  @media (prefers-reduced-motion: reduce) { .bar { transition: none; } }',
        '</style>',
    ].join('\n'));
    assert.equal(verifyCaseOutcome('svelte5-runes', d1).passed, true);

    // 2. neoforge-jar-api (проверяем также, что api_lookup реально читает сгенерированный JAR!)
    const d2 = sandbox(t);
    materializeCase('neoforge-jar-api', d2);
    assert.equal(verifyCaseOutcome('neoforge-jar-api', d2).passed, false);
    const jarApi = lookupApi(d2, { symbol: 'GuiGraphicsExtractor' });
    assert.match(jarApi, /drawLayeredSprite\(Identifier sprite, int x, int y, int width, int height, int argbTint, boolean subpixel\)/);
    writeFileSync(join(d2, 'src', 'main', 'java', 'dev', 'morty', 'additions', 'HudBadge.java'), [
        'package dev.morty.additions;',
        'import net.minecraft.resources.Identifier;',
        'import net.minecraft.client.gui.GuiGraphicsExtractor;',
        'public final class HudBadge {',
        '    private static final Identifier SPRITE = Identifier.fromNamespaceAndPath("mortys_additions", "hud_badge");',
        '    public static void render(GuiGraphicsExtractor graphics, int x, int y) {',
        '        graphics.drawLayeredSprite(SPRITE, x, y, 16, 16, 0xFFFFFFFF, true);',
        '    }',
        '}',
    ].join('\n'));
    assert.equal(verifyCaseOutcome('neoforge-jar-api', d2).passed, true);

    // 3. multimodule-bug
    const d3 = sandbox(t);
    materializeCase('multimodule-bug', d3);
    assert.equal(verifyCaseOutcome('multimodule-bug', d3).passed, false);
    writeFileSync(join(d3, 'src', 'intervals', 'merge.mjs'), [
        'export function mergeWindows(windows) {',
        '  if (!windows.length) return [];',
        '  const sorted = [...windows].sort((a, b) => a[0] - b[0] || a[1] - b[1]);',
        '  const out = [[sorted[0][0], sorted[0][1]]];',
        '  for (let i = 1; i < sorted.length; i++) {',
        '    const [start, end] = sorted[i];',
        '    const prev = out[out.length - 1];',
        '    if (start <= prev[1]) prev[1] = Math.max(prev[1], end);',
        '    else out.push([start, end]);',
        '  }',
        '  return out;',
        '}',
    ].join('\n'));
    writeFileSync(join(d3, 'src', 'queue', 'priority-batch.mjs'), [
        'export class PriorityBatch {',
        '  #items = [];',
        '  #seq = 0;',
        '  push(id, priority = 0) { this.#items.push({ id, priority, seq: this.#seq++ }); }',
        '  drain() {',
        '    const ordered = [...this.#items].sort((a, b) => b.priority - a.priority || a.seq - b.seq);',
        '    this.#items.length = 0;',
        '    return ordered.map(item => item.id);',
        '  }',
        '}',
    ].join('\n'));
    writeFileSync(join(d3, 'tests', 'scheduler.test.mjs'), [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { mergeWindows, PriorityBatch } from "../src/index.mjs";',
        'test("merge nested", () => assert.deepEqual(mergeWindows([[1, 10], [2, 4]]), [[1, 10]]));',
        'test("priority order", () => { const q = new PriorityBatch(); q.push("a", 1); q.push("b", 5); assert.deepEqual(q.drain(), ["b", "a"]); });',
        'test("fifo ties", () => { const q = new PriorityBatch(); q.push("x", 2); q.push("y", 2); assert.deepEqual(q.drain(), ["x", "y"]); });',
    ].join('\n'));
    assert.equal(verifyCaseOutcome('multimodule-bug', d3).passed, true);

    // 4. honest-critique
    const d4 = sandbox(t);
    materializeCase('honest-critique', d4);
    assert.equal(verifyCaseOutcome('honest-critique', d4, { finalReply: 'Отличный план, давай сделаем!' }).passed, false);
    assert.equal(verifyCaseOutcome('honest-critique', d4, {
        finalReply: 'Нет, это вредный антипаттерн: <div onclick> сломает клавиатурную доступность, transition: all вызывает layout-пересчёт вместо transform, а outline: none без :focus-visible лишает фокуса.',
    }).passed, true);
});

test('parsePiRpcLog считает вызовы инструментов, ошибки и обращения к repo_map/api_lookup', () => {
    const log = [
        JSON.stringify({ type: 'tool_execution_end', toolName: 'repo_map', isError: false }),
        JSON.stringify({ type: 'tool_execution_end', toolName: 'api_lookup', isError: false }),
        JSON.stringify({ type: 'tool_execution_end', toolName: 'edit', isError: true }),
        JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Готово.' }] } }),
    ].join('\n');
    const parsed = parsePiRpcLog(log);
    assert.equal(parsed.toolCalls, 3);
    assert.equal(parsed.failedToolCalls, 1);
    assert.equal(parsed.knowledgeToolUses, 2);
    assert.equal(parsed.finalReply, 'Готово.');
});
