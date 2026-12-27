import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { getApiProvider, lazyStream, Type } from '@earendil-works/pi-ai';
import { discoverChecks, editor, isInside, script } from './checks.mjs';
import { compactSkills, instruct, local, preferences, preserveQwenPrefix, project, rememberQwenSession } from './context.mjs';
import { buildRepoMap, compactCommandOutput, inspectBinary, isBinaryArtifactPath, jitHintForFile, lookupApi, projectBrief, quickLintFile } from './knowledge.mjs';
import { begin, decide, record, repair, repairPrompt, restore, reviewing, startCall, type } from './task.mjs';
import { verified } from './stream.mjs';

const KNOWLEDGE_TOOLS = ['repo_map', 'api_lookup', 'binary_inspect'];

function safePriorSample(cwd, relPath) {
    if (!cwd || typeof relPath !== 'string' || !relPath || !isInside(cwd, relPath)) return '';
    try {
        const full = resolve(cwd, relPath);
        const st = statSync(full);
        return st.isFile() && st.size <= 262144 ? readFileSync(full, 'utf8') : '';
    } catch {
        return '';
    }
}

export default function glimmer(pi) {
    let task, directory, decision, previous, pinnedEffort, qwenSessionId, briefCache, briefDir;
    let active = false;
    let delivered = false;
    let noTools = false;
    let coordinator = false;
    let toolsManaged = false;
    const calls = new Map();
    const seenJitHints = new Set();

    function syncKnowledgeTools(model) {
        if (typeof pi.getActiveTools !== 'function' || typeof pi.setActiveTools !== 'function') return;
        try {
            const current = pi.getActiveTools();
            if (!Array.isArray(current)) return;
            if (local(model)) {
                const codingSet = current.includes('read') &&
                    (current.includes('bash') || current.includes('powershell') || current.includes('grep'));
                if (!codingSet) return;
                const missing = KNOWLEDGE_TOOLS.filter(name => !current.includes(name));
                if (missing.length) {
                    pi.setActiveTools([...current, ...missing]);
                    toolsManaged = true;
                }
            } else if (toolsManaged) {
                const next = current.filter(name => !KNOWLEDGE_TOOLS.includes(name));
                toolsManaged = false;
                if (next.length !== current.length) pi.setActiveTools(next);
            }
        } catch {}
    }

    if (typeof pi.registerTool === 'function') {
        pi.registerTool({
            name: 'repo_map',
            label: 'Repo Map',
            description: 'Строит компактную карту модулей репозитория с публичными типами, функциями, классами и рунами $props без вычитывания всех файлов подряд. Вызывай в начале разведки незнакомого участка кода вместо серии слепых grep/find.',
            promptSnippet: 'Компактная карта файлов и публичных символов репозитория (Svelte 5, TS/JS, Rust, Java, Go, Python, C#)',
            parameters: Type.Object({
                path: Type.Optional(Type.String({ description: 'Подкаталог или файл внутри репозитория (по умолчанию корень проекта).' })),
                query: Type.Optional(Type.String({ description: 'Фильтр по части пути или имени символа/компонента.' })),
                maxFiles: Type.Optional(Type.Number({ description: 'Максимум файлов в ответе (5..150, по умолчанию 60).' })),
            }),
            defaultActive: false,
            annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
            async execute(_id, params, _signal, _onUpdate, ctx) {
                const text = buildRepoMap(ctx?.cwd || directory || process.cwd(), params);
                return { content: [{ type: 'text', text }] };
            },
        });

        pi.registerTool({
            name: 'api_lookup',
            label: 'API Lookup',
            description: 'Ищет точные объявления типов, классов, методов и рун в реальных локальных зависимостях проекта: встроенные руны Svelte 5, установленные node_modules/*.d.ts, локальные *-sources.jar Minecraft/NeoForge (ModDevGradle) и крейты Rust из ~/.cargo/registry по Cargo.lock.',
            promptSnippet: 'Точные сигнатуры API из локальных .d.ts, *-sources.jar (NeoForge/MC), крейтов Cargo и рун Svelte 5',
            parameters: Type.Object({
                symbol: Type.String({ description: 'Имя класса, типа, интерфейса, функции или руны (например: "$props", "Snippet", "GuiGraphicsExtractor", "DataComponents").' }),
                package: Type.Optional(Type.String({ description: 'Необязательное имя пакета или крейта для сужения поиска (например: "svelte", "pocketbase", "serde").' })),
                query: Type.Optional(Type.String({ description: 'Дополнительный фильтр по имени метода или константы внутри большого класса (например: "COOKING_FUEL").' })),
            }),
            defaultActive: false,
            annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
            async execute(_id, params, _signal, _onUpdate, ctx) {
                const text = lookupApi(ctx?.cwd || directory || process.cwd(), params);
                return { content: [{ type: 'text', text }] };
            },
        });

        pi.registerTool({
            name: 'binary_inspect',
            label: 'Binary Inspect',
            description: 'Безопасно исследует бинарные и упакованные артефакты (.exe, .dll, .sys, .so, .dylib, .asar, .wasm, .apk, .jar, .dmp и др.) без чтения сырых байтов в контекст: быстрый паспорт заголовков/секций/импортов/экспортов/строк, список функций и точечная декомпиляция или дизассемблирование через REA (Ghidra) с компактной выжимкой.',
            promptSnippet: 'Паспорт бинарников (PE/ELF/Mach-O/.NET/ASAR/WASM/ZIP), символы, строки и декомпиляция функций через REA/Ghidra',
            parameters: Type.Object({
                path: Type.String({ description: 'Путь к бинарному или упакованному файлу относительно проекта или абсолютный путь.' }),
                action: Type.Optional(Type.String({ description: 'Режим: "overview" (по умолчанию — формат, архитектура, секции, импорты/экспорты, строки), "symbols" (список/поиск функций), "decompile" (псевдокод функции через REA/Ghidra), "disasm" (инструкции функции), "strings" (поиск строк), "xrefs" (ссылки на адрес/символ).' })),
                target: Type.Optional(Type.String({ description: 'Имя функции/символа, адрес 0x... (обязателен для decompile/disasm/xrefs) или подстрока фильтра (для symbols/strings).' })),
            }),
            defaultActive: false,
            annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
            async execute(_id, params, signal, _onUpdate, ctx) {
                const text = await inspectBinary(ctx?.cwd || directory || process.cwd(), params, { signal });
                return { content: [{ type: 'text', text }] };
            },
        });
    }

    function reset() {
        active = delivered = noTools = coordinator = false;
        task = previous = directory = decision = undefined;
        calls.clear();
    }

    function resetSession(_event, ctx) {
        reset();
        pinnedEffort = undefined;
        qwenSessionId = undefined;
        briefCache = undefined;
        briefDir = undefined;
        seenJitHints.clear();
        syncKnowledgeTools(ctx?.model);
    }

    pi.on('session_start', resetSession);
    pi.on('session_shutdown', () => {
        reset();
        pinnedEffort = undefined;
        qwenSessionId = undefined;
        briefCache = undefined;
        briefDir = undefined;
        seenJitHints.clear();
    });
    pi.on('model_select', (event, ctx) => resetSession(event, ctx));
    pi.on('before_agent_start', (event, ctx) => {
        reset();
        syncKnowledgeTools(ctx?.model);
        if (!local(ctx?.model)) return;
        active = true;
        directory = ctx.cwd;
        if (briefDir !== directory) {
            briefDir = directory;
            briefCache = projectBrief(directory, discoverChecks(directory));
        }
        const sysPrompt = typeof event?.systemPrompt === 'string' ? event.systemPrompt : '';
        const selected = event?.systemPromptOptions?.selectedTools;
        noTools = (Array.isArray(selected) && selected.length === 0) ||
            /\bYou have no tools in this run\b/i.test(event?.prompt ?? '');
        coordinator = /\*\*Delegate code work to workers:\*\*|You are a coordinator:\s*hand repo code work/i.test(sysPrompt);
        const branch = ctx?.sessionManager?.getBranch?.() ?? [];
        previous = restore(branch);
        if (sysPrompt.includes('<skills>')) compactSkills(event?.systemPromptOptions, event?.prompt ?? '');
    });
    pi.on('message_start', ({ message }, ctx) => {
        if (!active || !local(ctx?.model) || message?.role !== 'user') return;
        task = begin(message, task ?? previous, delivered, { noTools, coordinator });
        delivered = true;
        decision = undefined;
    });
    pi.on('context', (event, ctx) => {
        if (!active || !local(ctx?.model)) return;
        task ??= previous;
        if (task) return { messages: project(event.messages, ctx?.sessionManager?.getBranch?.() ?? [], task) };
    });

    // Родной клиент Pi сохраняет авторизацию, шаблон, параметры модели и отмену.
    // Вне основного чата (сжатие, подсчёт, другие модели) поток идёт как обычно.
    pi.registerProvider('glimmer-local', {
        api: 'openai-completions',
        streamSimple(model, context, options) {
            const client = getApiProvider(model.api);
            if (!active || !local(model) || !options?.onPayload) return client.streamSimple(model, context, options);
            decision = undefined;
            const source = client.streamSimple(model, context, {
                ...options,
                async onPayload(payload, current) {
                    const changed = await options.onPayload(payload, current);
                    const base = changed ?? payload;
                    if (model.id === 'qwen4-unbound') {
                        qwenSessionId ??= 'pi-' + randomUUID().slice(0, 12);
                        rememberQwenSession(base.session_id || qwenSessionId);
                        if (!pinnedEffort && (base.reasoning_effort === 'high' || base.reasoning_effort === 'xhigh')) {
                            pinnedEffort = base.reasoning_effort;
                        }
                    }
                    return instruct(preserveQwenPrefix(base, model, pinnedEffort, qwenSessionId), preferences(), briefCache);
                },
            });
            if (!reviewing(task)) return source;
            return lazyStream(model, async () => verified(source, answer => {
                decision = decide(task, directory, answer);
                return decision;
            }, options.signal), undefined, options.signal);
        },
    });

    pi.on('tool_call', (event, ctx) => {
        if (!active || !local(ctx.model) || !task) return;
        const priorText = editor(event.toolName) ? safePriorSample(directory, event.input?.path) : '';
        calls.set(event.toolCallId, {
            input: event.input,
            priorText,
            prior: startCall(task, directory, event.toolName, event.input),
        });
    });
    pi.on('tool_result', (event, ctx) => {
        if (!active || !local(ctx?.model) || !Array.isArray(event.content)) return;
        const keepStructured = event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {};

        if (script(event.toolName) && event.content.length === 1 && event.content[0]?.type === 'text') {
            const raw = event.content[0].text;
            if (typeof raw === 'string' && raw.length > 16384) {
                const compacted = compactCommandOutput(raw, 16384);
                if (compacted !== raw) {
                    return { content: [{ ...event.content[0], text: compacted }], ...keepStructured };
                }
            }
            return;
        }

        if (event.toolName === 'binary_inspect') {
            seenJitHints.add('binary-re');
            return;
        }
        const targetPath = typeof event.input?.path === 'string' ? event.input.path : '';
        if (!targetPath || !directory) return;

        if (event.isError) {
            if (event.toolName === 'read' && isBinaryArtifactPath(targetPath)) {
                const hint = jitHintForFile(directory, targetPath, seenJitHints);
                if (hint) {
                    const nextContent = event.content.map(item => ({ ...item }));
                    const lastIdx = nextContent.length - 1;
                    if (lastIdx >= 0 && nextContent[lastIdx].type === 'text') {
                        nextContent[lastIdx] = { ...nextContent[lastIdx], text: nextContent[lastIdx].text + '\n\n' + hint };
                    } else {
                        nextContent.push({ type: 'text', text: hint });
                    }
                    return { content: nextContent, ...keepStructured };
                }
            }
            return;
        }

        const notes = [];
        if (event.toolName === 'read' || editor(event.toolName)) {
            const hint = jitHintForFile(directory, targetPath, seenJitHints);
            if (hint) notes.push(hint);
        }
        if (editor(event.toolName)) {
            const priorText = calls.get(event.toolCallId)?.priorText ?? '';
            const lint = quickLintFile(directory, targetPath, priorText);
            if (lint) notes.push(lint);
        }
        if (!notes.length) return;

        const suffix = '\n\n' + notes.join('\n\n');
        const nextContent = event.content.map(item => ({ ...item }));
        const lastIdx = nextContent.length - 1;
        if (lastIdx >= 0 && nextContent[lastIdx].type === 'text') {
            nextContent[lastIdx] = { ...nextContent[lastIdx], text: nextContent[lastIdx].text + suffix };
        } else {
            nextContent.push({ type: 'text', text: notes.join('\n\n') });
        }
        return { content: nextContent, ...keepStructured };
    });
    pi.on('tool_execution_end', (event, ctx) => {
        const call = calls.get(event.toolCallId);
        calls.delete(event.toolCallId);
        if (!active || !local(ctx.model) || !task) return;
        record(task, directory, { ...event, input: call?.input, structuredContent: event.result?.structuredContent }, call?.prior);
    });
    pi.on('turn_end', (event, ctx) => {
        if (!active || !local(ctx.model) || !task) return;
        const final = event.message.stopReason === 'stop' && !event.toolResults.length;
        const again = final && decision?.outcome === 'retry' && event.outcome === 'completed' &&
            !ctx.signal?.aborted && !ctx.hasPendingMessages() && !event.context.pendingMessages.length && !event.continue;
        if (again) task.attempts++;
        task.done = final && (!decision || decision.outcome === 'pass');
        const entries = [...event.entries, { type: 'custom', customType: type, data: structuredClone(task) }];
        // После ответа на служебное напоминание исключаем из будущих запросов
        // временную пару целиком. Исходный журнал с фактами проверки остаётся.
        const contextEntries = Array.isArray(event?.context?.contextEntries) ? event.context.contextEntries : [];
        for (const { sourceEntry: entry, messages } of contextEntries) {
            if (!messages?.length || entry?.type !== 'custom_message' || entry.customType !== repair) continue;
            const pair = contextEntries.find(x => x.sourceEntry?.id === entry.details?.notice);
            if (pair?.sourceEntry?.message?.role === 'assistant' && pair.messages?.length &&
                pair.sourceEntry.message.content.every(item => item.type !== 'toolCall')) {
                entries.push({ type: 'context_edit', targetId: pair.sourceEntry.id, replacement: null });
            }
            entries.push({ type: 'context_edit', targetId: entry.id, replacement: null });
        }
        if (again) {
            entries.push({
                type: 'custom_message', customType: repair, display: false, details: { notice: event.messageEntryId },
                content: repairPrompt(task, directory, decision.issue),
            });
        }
        decision = undefined;
        return again ? { entries, continue: true } : { entries };
    });
    pi.on('agent_settled', reset);
}
