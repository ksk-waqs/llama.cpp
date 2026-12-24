import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { filterSkillsForProject } from './knowledge.mjs';
import { repair, textOf } from './task.mjs';

export function local(model) {
    return model?.provider === 'glimmer-local' &&
        (model.id === 'glimmer-df' || model.id === 'qwen4-unbound') &&
        model.api === 'openai-completions' && /^http:\/\/127\.0\.0\.1:9931\/v1\/?$/.test(model.baseUrl);
}

export function preferences(root = process.env.LOCALAPPDATA) {
    if (!root) return '';
    const path = join(root, 'glimmer-5070ti', 'preferences.md');
    try {
        const info = lstatSync(path);
        return info.isFile() && info.nlink === 1 && info.size <= 8192 ? readFileSync(path, 'utf8').trim() : '';
    } catch {
        return '';
    }
}

const rules = [
    'Отвечай на языке пользователя — живо, ясно и по делу, как опытный инженер-соавтор. Отделяй проверенные факты от предположений; если данных нет, проверь доступный источник или прямо скажи, чего не знаешь.',
    'Работай от высокоуровневой цели без пошаговой опеки: сам разведай устройство проекта, штатные проверки и логи CI, устрани первопричины (без слепых retry/sleep и гашения ошибок) и закрой весь класс запрошенных дефектов исчерпывающе, не останавливаясь на списке «подтверди, что чинить».',
    'В задачах численной оптимизации (время отклика, размер бандла, FPS, время CI) сначала сними воспроизводимый базовый замер и профиль узкого места, затем веди цикл «гипотеза → правка → замер + тесты» с откатом пустых шагов до достижения порога (навык goal-loop). Для наглядного объяснения сложных систем собирай локальный интерактивный HTML-стенд или видео (навык whiteboard).',
    'Перед правкой кода прочти целевые исходники и тесты; для быстрой разведки структуры модулей используй repo_map, а точные сигнатуры типов и зависимостей (.d.ts, NeoForge/MC, крейты Rust) сверяй через api_lookup или доступные MCP вместо угадывания по памяти. Для исправления ошибки воспроизведи её, по возможности начни с падающего теста, затем исправь код, изучи актуальный вывод штатных проверок проекта и diff. Для веб-интерфейсов и HTML-стендов при визуальных правках проверяй рендер снимком (shot-ui.mjs) и чтением PNG.',
    'Сохраняй строгость проверок и честность данных. При реальном препятствии назови причину, что уже сделано и что нужно для продолжения. В итоге кратко укажи изменения, фактические замеры/проверки и оставшиеся ограничения.',
].join('\n');

export function rememberQwenSession(sessionId, root = process.env.LOCALAPPDATA) {
    if (!root || !sessionId) return;
    try {
        const dir = join(root, 'glimmer-5070ti');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'active-qwen4-session.txt'), sessionId + '\n', 'utf8');
    } catch {}
}

// У Qwen4 в Basalt смена reasoning_effort меняет префикс до system prompt и сбрасывает KV-кэш.
// При понижении effort до low внутри прогретой сессии (high/xhigh) сохраняем effort и ограничиваем бюджет токенов.
export function preserveQwenPrefix(payload, model, pinnedEffort, sessionId) {
    if (model?.id !== 'qwen4-unbound') return payload;
    let next = payload;
    if (sessionId && !next.session_id) {
        next = { ...next, session_id: sessionId };
    }
    if (!pinnedEffort || !Array.isArray(next?.messages) || next.messages.length <= 2) return next;
    if (next.reasoning_effort !== 'low' || next.reasoning_budget_tokens !== undefined) return next;
    if (pinnedEffort !== 'high' && pinnedEffort !== 'xhigh') return next;
    return { ...next, reasoning_effort: pinnedEffort, reasoning_budget_tokens: 768 };
}

// Пользовательские настройки попадают только в запрос к локальному серверу.
// В истории, файле сессии и запросах на сжатие их нет.
export function instruct(payload, profile, brief = '') {
    if (!Array.isArray(payload?.messages)) throw Error('Неизвестный формат запроса Pi');
    const messages = payload.messages.slice();
    const first = messages[0];
    const content = [rules, profile, brief].filter(Boolean).join('\n');
    if (first?.role === 'system' && typeof first.content === 'string') {
        messages[0] = { ...first, content: first.content + '\n\n' + content };
    } else messages.unshift({ role: 'system', content });
    return { ...payload, messages };
}

function escape(value) {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\s+/g, ' ');
}

// Сжимаем повторяющиеся пути и разметку, оставляем все доступные названия.
// Каталог не зависит от текста текущего хода, чтобы не сбрасывать KV-кэш префикса.
export function compactSkills(options, _prompt = '') {
    if (!options || !Array.isArray(options.skills) || !options.sections || typeof options.sections !== 'object' ||
        !Array.isArray(options.selectedTools)) return;
    const available = options.skills.filter(skill => skill && !skill.disableModelInvocation);
    const skills = filterSkillsForProject(available, options.cwd);
    if (!skills.length || (available.length < 8 && skills.length === available.length) ||
        options.sections.skills || options.forceSystemPrompt ||
        !options.selectedTools.some(name => ['read', 'bash', 'powershell'].includes(name))) return;
    const groups = new Map();
    for (const { name, description, filePath } of skills) {
        const folder = dirname(filePath);
        const standard = basename(folder) === name && basename(filePath) === 'SKILL.md';
        const root = standard ? dirname(folder) : '';
        if (!groups.has(root)) groups.set(root, []);
        const desc = escape(description);
        const brief = desc.length <= 92 ? desc : desc.slice(0, 90).replace(/\s+\S*$/, '') + '…';
        groups.get(root).push([escape(name), standard ? '' : escape(filePath), brief].filter(Boolean).join(' — '));
    }
    const lines = ['Навыки. При совпадении задачи прочти соответствующий SKILL.md по абсолютному пути. Относительные файлы ищи рядом с ним.'];
    for (const [root, entries] of groups) {
        lines.push(root ? escape(join(root, '{имя}', 'SKILL.md')) : 'Путь указан рядом с именем.', ...entries);
    }
    options.sections.skills = lines.join('\n');
}

const crashpadNoise = /^\[[0-9/.]+:ERROR:third_party[\\/]crashpad[\\/][^\r\n]*\r?\n?/gm;

// Оригиналы остаются в журнале. Первое чтение сохраняем нетронутым ради KV-кэша,
// а повторные точные дубли в хвосте сокращаем, сохраняя каждый id и пару «вызов — ответ».
export function project(messages, branch, task) {
    if (!Array.isArray(messages)) return messages;
    const safeBranch = Array.isArray(branch) ? branch : [];
    const seen = new Set();
    const seenOutputs = new Set();
    const seenImages = new Set();
    const pending = new Set(task?.requests ?? []);
    const result = [];
    for (let i = 0; i < messages.length; i++) {
        let message = messages[i];
        if (message.role === 'custom' && message.customType === repair && i !== messages.length - 1) continue;
        if (message.role === 'user') pending.delete(message.timestamp);
        if (message.role === 'toolResult' && !message.isError && Array.isArray(message.content)) {
            if (message.toolName === 'read' && message.content.length === 1 && message.content[0].type === 'text') {
                const value = textOf(message);
                if (value.length >= 2048) {
                    if (seen.has(value)) message = { ...message, content: [{ type: 'text', text: 'Точный повтор чтения. Полный результат уже выше в истории.' }] };
                    else seen.add(value);
                }
            } else if ((message.toolName === 'bash' || message.toolName === 'powershell') &&
                message.content.length === 1 && message.content[0].type === 'text') {
                let value = textOf(message);
                if (value.includes('third_party') && crashpadNoise.test(value)) {
                    crashpadNoise.lastIndex = 0;
                    const cleaned = value.replace(crashpadNoise, '');
                    if (cleaned !== value) {
                        value = cleaned;
                        message = { ...message, content: [{ ...message.content[0], text: cleaned }] };
                    }
                }
                if (value.length >= 4096) {
                    if (seenOutputs.has(value)) {
                        const tail = value.trim().split(/\r?\n/).slice(-3).join('\n').slice(-320);
                        message = {
                            ...message,
                            content: [{ type: 'text', text: 'Точный повтор вывода команды. Полный результат уже выше в истории.' + (tail ? '\nХвост вывода:\n' + tail : '') }],
                        };
                    } else seenOutputs.add(value);
                }
            } else {
                let modified = false;
                const nextContent = message.content.map(item => {
                    if (item?.type === 'image' && typeof item.data === 'string' && item.data.length >= 4096) {
                        const imgHash = createHash('sha256').update(item.data).digest('hex');
                        if (seenImages.has(imgHash)) {
                            modified = true;
                            return { type: 'text', text: 'Точный повтор снимка. Изображение уже выше в истории.' };
                        }
                        seenImages.add(imgHash);
                        return item;
                    }
                    if (item?.type === 'text' && typeof item.text === 'string' && item.text.includes('third_party') && crashpadNoise.test(item.text)) {
                        crashpadNoise.lastIndex = 0;
                        const cleaned = item.text.replace(crashpadNoise, '');
                        if (cleaned !== item.text) {
                            modified = true;
                            return { ...item, text: cleaned };
                        }
                    }
                    return item;
                });
                if (modified) message = { ...message, content: nextContent };
            }
        }
        result.push(message);
    }
    if (task?.loopWarning && result.length) {
        const last = result.at(-1);
        if (last.role === 'toolResult') {
            const note = `\n\n[glimmer-local: повтор неуспешного вызова «${task.loopWarning.label}» (${task.loopWarning.count}× без изменения файлов). Не повторяй тот же шаг — разбери причину, прочти исходник и смени подход.]`;
            const content = Array.isArray(last.content)
                ? [...last.content, { type: 'text', text: note }]
                : [{ type: 'text', text: String(last.content ?? '') + note }];
            result[result.length - 1] = { ...last, content };
        }
    }
    if (pending.size) {
        // Сжатие может убрать запрос вместе со старыми ходами. Восстанавливаем его
        // из активной ветки на уровне пользователя, не повышая приоритет инструкций.
        const compacted = safeBranch.findLastIndex(entry => entry.type === 'compaction');
        if (compacted < 0) return result;
        // Явные правки контекста Pi сохраняют приоритет, включая скрытие сообщения.
        const edits = new Map();
        for (const entry of safeBranch) {
            if (entry.type === 'context_edit') edits.set(entry.targetId, entry.replacement);
        }
        const missing = safeBranch.slice(0, compacted).filter(x => x.type === 'message' &&
            x.message.role === 'user' && pending.has(x.message.timestamp) && edits.get(x.id) !== null);
        const texts = missing.map(x => textOf(edits.get(x.id) ?? x.message)).filter(Boolean);
        if (texts.length) {
            const body = texts.join('\n\n');
            const restored = body.length <= 6000 ? body : body.slice(0, 3000) + '\n[… часть исходного запроса сокращена …]\n' + body.slice(-2600);
            result.unshift({ role: 'user', timestamp: missing[0].message.timestamp,
                content: [{ type: 'text', text: 'Исходные требования до сжатия. Учитывай последующие уточнения.\n' + restored }] });
        }
    }
    return result;
}
