import { textOf } from './task.mjs';

function visible(event) {
    // Pi переиспользует partial и дописывает его на следующих шагах потока.
    const { partial } = event;
    if (!partial) return event;
    const content = partial.content.filter(item => item.type !== 'text').map(item => ({ ...item }));
    return { ...event, partial: { ...partial, content } };
}

function replace(message, text) {
    const content = message.content.filter(item => item.type === 'thinking');
    return { ...message, content: [...content, { type: 'text', text }] };
}

function* notice(message) {
    const partial = { ...message, content: message.content.map(item => ({ ...item })) };
    const contentIndex = partial.content.length - 1;
    const text = partial.content[contentIndex].text;
    const first = replace(message, '');
    yield { type: 'text_start', contentIndex, partial: first };
    yield { type: 'text_delta', contentIndex, delta: text, partial };
    yield { type: 'text_end', contentIndex, content: text, partial };
}

// Удерживаем текст только до решения по конкретному ответу. Ошибки транспорта,
// отмена, вызовы инструментов и статистика остаются под управлением Pi.
export async function* verified(source, review, signal) {
    const pending = [];
    for await (const event of source) {
        if (event.type === 'error') {
            yield { ...event, error: { ...event.error, content: event.error.content.filter(item => item.type !== 'text') } };
            return;
        }
        if (event.type !== 'done') {
            if (pending.length || event.type.startsWith('text_')) pending.push(event);
            else yield visible(event);
            continue;
        }
        const { message } = event;
        if (signal?.aborted) {
            yield { type: 'error', reason: 'aborted', error: { ...replace(message, ''), stopReason: 'aborted', errorMessage: 'Отменено' } };
            return;
        }
        if (message.content.some(item => item.type === 'toolCall')) {
            // Текст перед вызовом ещё не может сообщить о его результате.
            // Передаём сами вызовы и рассуждения с непрерывной нумерацией блоков.
            const content = message.content.filter(item => item.type !== 'text');
            for (const part of pending) {
                if (part.type.startsWith('text_')) continue;
                const next = visible(part);
                if (part.contentIndex !== undefined) {
                    next.contentIndex = message.content.slice(0, part.contentIndex).filter(item => item.type !== 'text').length;
                }
                yield next;
            }
            yield { ...event, message: { ...message, content } };
            return;
        }
        const decision = message.stopReason === 'stop' ? review(textOf(message)) : { outcome: 'interrupted' };
        if (decision.outcome === 'retry' || decision.outcome === 'blocked' || decision.outcome === 'interrupted') {
            const retry = decision.outcome === 'retry';
            const text = decision.outcome === 'interrupted' ? 'Ответ оборван. Результат не подтверждён.' :
                (retry ? 'Требуется проверка. ' : 'Задача не завершена. ') + decision.issue + '.';
            const next = replace(message, text);
            yield* notice(next);
            if (decision.outcome === 'blocked') {
                yield { type: 'error', reason: 'error', error: { ...next, errorMessage: text, stopReason: 'error' } };
            } else yield { ...event, message: next };
        } else {
            yield* pending;
            yield event;
        }
        return;
    }
    throw Error('Поток Glimmer завершился без подтверждения. Результат неизвестен.');
}
