import { randomUUID } from 'node:crypto';
import { getApiProvider, lazyStream } from '@earendil-works/pi-ai';
import { discoverChecks } from './checks.mjs';
import { compactSkills, instruct, local, preferences, preserveQwenPrefix, project, rememberQwenSession } from './context.mjs';
import { begin, decide, record, repair, restore, reviewing, startCall, type } from './task.mjs';
import { verified } from './stream.mjs';

export default function glimmer(pi) {
    let task, directory, decision, previous, pinnedEffort, qwenSessionId;
    let active = false;
    let delivered = false;
    let noTools = false;
    let coordinator = false;
    const calls = new Map();

    function reset() {
        active = delivered = noTools = coordinator = false;
        task = previous = directory = decision = undefined;
        calls.clear();
    }

    function resetSession() {
        reset();
        pinnedEffort = undefined;
        qwenSessionId = undefined;
    }

    pi.on('session_start', resetSession);
    pi.on('session_shutdown', resetSession);
    pi.on('model_select', resetSession);
    pi.on('before_agent_start', (event, ctx) => {
        reset();
        if (!local(ctx?.model)) return;
        active = true;
        directory = ctx.cwd;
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
                    return instruct(preserveQwenPrefix(base, model, pinnedEffort, qwenSessionId), preferences());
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
        calls.set(event.toolCallId, { input: event.input, prior: startCall(task, directory, event.toolName, event.input) });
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
            const discovered = !task.target.commands?.length && /нет проверки актуальной версии/i.test(decision?.issue ?? '')
                ? discoverChecks(directory)
                : [];
            const discoveredHint = discovered.length
                ? ' Штатные проверки проекта: ' + discovered.join(', ') + '.'
                : '';
            const checkHint = /проверк|запуска на текущих файлах/i.test(decision?.issue ?? '')
                ? ' Запусти проверку отдельной командой без пайпов (|) и перенаправления вывода (>), чтобы подтвердить код выхода.' + discoveredHint
                : '';
            const actionHint = task.target.readonly
                ? 'Режим только для чтения — файлы проекта не изменяй. Проверь причину и дай точный отчёт.'
                : 'Изучи причину, исправь и перепроверь.';
            entries.push({
                type: 'custom_message', customType: repair, display: false, details: { notice: event.messageEntryId },
                content: 'Продолжи исходную задачу с учётом замечания к проверке. ' + actionHint + checkHint +
                    ' Не повторяй без изменений действие с тем же результатом. Если есть реальное препятствие, ' +
                    'прямо назови его и укажи, что осталось. Соблюдай исходные ограничения.',
            });
        }
        decision = undefined;
        return again ? { entries, continue: true } : { entries };
    });
    pi.on('agent_settled', reset);
}
