import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { normalize, relative, resolve } from 'node:path';
import { checkResult, codeFile, commandInfo, commandList, commandText, diff, discoverChecks, editor, fingerprint, harmless, inspection, isInside, requestedCommands, requestedDirectories, revision, script } from './checks.mjs';

const editRequest = /(?:^|[^\p{L}])(?:исправь|почини|поправь|устрани|вылечи|реализуй|сделай(?!\s+(?:кратк|пересказ|резюме|обзор|разбор|вывод))|создай|собери(?!\s+(?:сводк|пересказ|отч[её]т в чате))|спроектируй|внедри|настрой|подключи|автоматизируй|оптимизируй|ускорь|сократи|уменьши|доведи|убери|удали|избавься|приведи в порядок|замени|обнови|перепиши|внеси (?:правки|изменения)|добавь (?:в|тесты?|поддержку|кнопку|функцию)|измени (?:в|файл|код)|отредактируй|отрефактори|обеспечь|fix|resolve|eliminate|implement|build|create|design|make(?!\s+(?:a summary|an overview))|configure|automate|optimize|speed up|reduce|remove|clean up|replace|update|upgrade|refactor|patch)(?![\p{L}\d])/iu;
const checkRequest = /(?:запусти|прогони|выполни (?:тест|команд|провер|сборк|прогон)|протестируй|проверь (?:тест|сборк)|run (?:the )?(?:tests?|checks?|npm|node|cargo|pytest))/iu;
const noEdit = /(?:только (?:для )?чтени[ея]|только анализ|без (?:изменений|правок)(?:[.,!\s]*$|[.,!]| в (?:файлах|коде|проекте))|(?:ничего|файлы|код) не (?:меняй|исправляй|редактируй|трогай)|не (?:меняй|редактируй|трогай) (?:файлы|код)(?: проекта)?(?=$|[.,;!?\n])|read[- ]only|do not (?:change|edit|modify) (?:files|code|anything))/iu;
const noRun = /(?:(?:не (?:запускай|выполняй|прогоняй)|без запуска|do not run)(?=$|[,.!;\n]| (?:провер|тест|команд|сборк|ничего|tests?|checks?|npm|pnpm|node|cargo|pytest|python))|(?:запускать|гонять) не (?:надо|нужно)|без (?:проверок|тестов)|skip tests)/iu;
const question = /^(?:как |что |почему |зачем |расскажи|объясни|переведи|напиши (?:пример|текст|письмо)|how |what |explain )/iu;
const follow = /^(?:продолж[аи]|доделай|повтори|теперь |ещ[её] |заодно |вернись |да[,.! ]|исправь это|continue|resume|try again|also )/iu;

const explorer = name => ['read', 'ls', 'find', 'grep', 'glob', 'repo_map', 'api_lookup', 'web_search', 'web_read'].includes(name);
export const type = 'glimmer.task.v1';
export const repair = 'glimmer.recheck.v1';
export const textOf = message => typeof message?.content === 'string' ? message.content :
    (message?.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('\n');

const emptyTarget = () => ({
    readonly: false, change: false, skip: false, run: false,
    diff: false, addTests: false, commands: [], before: false, tests: false, build: false,
});

// Служебные уведомления и почта воркеров Orca цитируют названия задач,
// но сами по себе не требуют от получателя прямых правок файлов.
function stripOrcaMail(raw) {
    const trimmed = raw.trim();
    if (/^\[Orca:\s/u.test(trimmed) || /^──── From:\s[^\n]+────/u.test(trimmed)) return '';
    return raw;
}

// «После сборки запусти тесты» требует тестов, а «после тестов запусти сборку»
// требует сборки. Явно названные команды проверяются отдельно от вводных слов.
function requestedChecks(intent) {
    const text = intent
        .replace(/(?<![\p{L}])(?:после|перед|до|при|для|из-за|во время)\s+(?:сборк[ие]|сборкой|тестов|тестах|тестами|тестирования)(?![\p{L}])/giu, '')
        .replace(/\b(?:after|before|during|for) (?:the )?(?:build|tests?)\b/giu, '')
        .split('\n')
        .filter(line => /(?<![\p{L}])(?:запусти|прогони|выполни|проверь|сделай|пересобери|собери|протестируй|run|execute|check|verify)(?![\p{L}])/iu.test(line))
        .join('\n');
    return {
        tests: /(?:протестируй|(?<![\p{L}])тест(?:ы|ирование|а|ов)?(?![\p{L}])|\btests?\b)/iu.test(text),
        build: /(?:(?:пере)?собери|сборку|(?:запусти|прогони|выполни|проверь) сборки|\bbuild\b)/iu.test(text),
    };
}

// Упоминание сети в тексте для редактуры не даёт разрешения отправить запрос.
export function webIntent(text = '') {
    if (/(?:без (?:доступа [кв] )?(?:интернета|сети|веб[- ]?поиска|поиска в сети)|только (?:локально|офлайн)|(?:^|\s)офлайн|не (?:ищи|отправляй|заходи|передавай|используй|выходи|обращайся|подключайся)[^.,!?\n]{0,45}(?:интернет|сеть|сети|наружу|веб|web_)|offline|no network|do not (?:browse|search online))/iu.test(text)) return 'deny';
    if (/^(?:переведи|отредактируй|объясни|как |что |translate|explain)/iu.test(text.trim())) return 'ask';
    return /(?:найди|поищи|посмотри|проверь|сверь|прочти|открой|используй)[^.!?\n]{0,90}(?:в интернете|в сети|в вебе|через поиск|веб[- ]?поиск|web_search|web_read)|погугли|search (?:online|the web)/iu.test(text) ? 'allow' : 'ask';
}

const visualChange = /(?:сверстай|перерисуй|измени|сделай|создай|обнови|переделай|поправь|оформи|нарисуй|добавь|убери|сократи|редизайн)[^.!?\n]{0,70}(?:внешний вид|интерфейс|дизайн|в[её]рстк|иконк|макет|палитр|анимаци|оформлени|шрифт|скруглени|отступы|визуал|стили кноп|объ[её]мн\p{L}+ кноп)|сверстай (?:панель|форму|экран|кнопку|страницу|компонент)/iu;
const sceneChange = /(?:создай|сделай|собери|построй|измени|смоделируй|добавь|переставь)[^.!?\n]{0,90}(?:в blender|в блендере)|(?:в blender|в блендере)[^.!?\n]{0,50}(?:создай|сделай|собери|построй|измени|смоделируй|добавь|переставь)/iu;
const onlyCapture = /(?:сделай|создай) (?:мне )?(?:снимок|скриншот|кадр|рендер)|(?:take|make) a screenshot/giu;

function requestedProof(body, sceneEdit) {
    const needs = new Set();
    const search = webIntent(body) === 'allow';
    if (sceneEdit) needs.add('sceneEdit');
    const skipVisual = /(?:без (?:снимк|скриншот|визуальной проверки|запуска)|не (?:делай|снимай|показывай|проверяй|запускай) (?:сним|скрин|визуально|браузер|blender)|только код|no screenshots?)/iu.test(body);
    if (!skipVisual && sceneEdit) needs.add('blender');
    else if (!skipVisual && visualChange.test(body) && !noEdit.test(body)) needs.add('visual');
    for (const part of body.split(/[!?\n;]|[.,]\s+/u)) {
        if (/(?:^|\s)(?:не (?:\S+ )?(?:проверяй|смотри|показывай|открывай|запускай|ищи|используй|делай|надо|нужно)|без (?:поиска|браузера|интернета|запуска|скриншот|снимк)|do not |don't |without )/iu.test(part)) continue;
        if (search && webIntent(part) === 'allow') needs.add('web');
        if (skipVisual || !/(?:проверь|посмотри|покажи|сверь|открой|(?:сделай|создай) (?:мне )?(?:снимок|скриншот|кадр|рендер)|сними|найди|поищи|погугли|загляни|check|inspect|verify|search|look up|capture|take a screenshot)/iu.test(part)) continue;
        if (/(?:через look|blender.{0,35}(?:кадр|рендер|look)|(?:рендер|кадр).{0,35}blender)/iu.test(part)) needs.add('blender');
        else if (/(?:скриншот|сним[оа]к|визуально|screenshot)/iu.test(part)) needs.add('visual');
        else if (/(?:в браузере|in (?:the )?browser)/iu.test(part)) needs.add('browser');
        if (/(?:окн[аое].{0,32}windows|windows.{0,32}окн[аое]|windows window)/iu.test(part)) needs.add('windows');
    }
    return [...needs];
}

const proofIssues = {
    sceneEdit: 'нет подтверждённого действия для изменения сцены Blender. Проверь свой сеанс',
    web: 'нет найденного веб-источника. Сверь публичный источник через web_search или web_read',
    browser: 'нет результата просмотра страницы. Проверь её через browser',
    windows: 'нет наблюдения нужного окна. Получи его состояние через windows',
    visual: 'нет снимка после последней правки. Посмотри актуальный кадр через browser, windows или read',
    blender: 'нет кадра Blender после последней правки. Проверь сцену через blender с действием look',
};

function recordProof(task, cwd, name, input, result) {
    if (!task.target.proof?.length) return;
    const proof = task.proof ??= {};
    if (name === 'blender' && input.newTask) {
        delete proof.sceneEdit;
        delete proof.blender;
        delete proof.visual;
    }
    if (['browser', 'windows', 'blender'].includes(name) &&
        ['open', 'fill', 'click', 'set', 'scroll', 'viewport', 'execute'].includes(input.action)) {
        delete proof.visual;
        delete proof[name];
    }
    const parts = Array.isArray(result?.content) ? result.content : [];
    if ((name === 'web_search' || name === 'web_read') && parts.some(p => p.type === 'text' && /https:\/\/\S+/.test(p.text))) {
        proof.web = true;
    }
    const image = parts.some(p => p.type === 'image' && p.data?.length > 0 && p.mimeType?.startsWith('image/'));
    const state = image || parts.some(p => p.type === 'text' && p.text?.trim());
    const sceneEdit = name === 'blender' && input.action === 'execute';
    if (!state && !sceneEdit) return;
    const mark = { tree: currentTree(task, cwd), edits: task.edits, version: task.revision };
    if (sceneEdit) proof.sceneEdit = true;
    if (image && name === 'read' && task.lastEditAt !== undefined) {
        // Повторное чтение старого референса после edit не подтверждает новый рендер.
        if (typeof input.path !== 'string') return;
        try {
            const source = statSync(resolve(cwd, input.path));
            if (!source.isFile() || source.mtimeMs < task.lastEditAt) return;
        } catch { return; }
    }
    if (image && ['read', 'browser', 'windows', 'blender'].includes(name)) proof.visual = mark;
    if (name === 'blender' && input.action === 'look' && image) proof.blender = mark;
    if (name === 'windows' && input.action === 'state') proof.windows = mark;
    if (name === 'browser' && ['open', 'snapshot', 'screenshot'].includes(input.action)) proof.browser = mark;
}

// Требования к инструментам относятся к поручению, а не к цитате
// для редактуры, вопросу или прямо исключённому действию.
function plan(raw) {
    const cleaned = stripOrcaMail(raw);
    if (!cleaned) return emptyTarget();
    raw = cleaned;
    const header = raw.split(/[:«\n]/u, 1)[0];
    const inChat = /(?:текст|фраз[уы]|сообщени[ея]|абзац|опечатк|в чате|в ответе)/iu.test(header) &&
        /(?:эт(?:от|у|ой|ом|о)|в чате|в ответе|[:«\n])/iu.test(raw) &&
        !/(?:файл|проект|репозитори|исходник|[\p{L}\d_-]+\.[a-z]{1,8}\b)/iu.test(header);
    const body = raw.split(/(?<=[?!.])\s+|\n/u).filter(line => !question.test(line.trim())).join('\n');
    const ordinary = !body || (inChat && editRequest.test(header));
    const readonly = noEdit.test(raw);
    const prompt = requestedDirectories(body).split(/[,;!\n]|\s+(?:и|но|а|затем)\s+(?=запусти|выполни|прогони|run )/iu)
        .map(part => part.replace(/(?:не (?:запускай|выполняй|прогоняй)|do not run).*/iu, ''))
        .join('\n');
    const commands = requestedCommands(prompt);
    const intent = commands.reduce((text, cmd) => text.replaceAll(cmd, ' '), prompt);
    const editIntent = intent.replace(/\b(?:before|after|during|run|verify|check) (?:the )?build\b/giu, '').replace(onlyCapture, '');
    const sceneEdit = !ordinary && !readonly && sceneChange.test(editIntent) && !/(?:скрипт|файл|код|аддон|плагин|\.py\b)/iu.test(editIntent);
    const change = !ordinary && !readonly && !sceneEdit && (editRequest.test(editIntent) || visualChange.test(editIntent));
    const explicitRun = checkRequest.test(prompt) || (commands.length > 0 && /выполни|проверь/iu.test(prompt));
    const skip = noRun.test(raw) && !explicitRun;
    const run = !ordinary && !skip && (explicitRun || (change && commands.length > 0));
    const checks = requestedChecks(intent);
    const proof = ordinary ? [] : requestedProof(body, sceneEdit);
    return {
        readonly, change, skip, run,
        ...(proof.length && { proof }),
        diff: !ordinary && /(?:покажи|сверь|выполни|проверь|посмотри|show|review) (?:итоговый )?[\x60«]?(?:git )?(?:diff|дифф)(?![\p{L}-])/iu.test(prompt),
        addTests: change && /(?:добавь|допиши|напиши|создай|add) (?:(?!и |запусти|прогони|run )[\p{L}\d-]+ ){0,5}(?:тест|регрессионн|tests?)/iu.test(intent),
        commands: run ? commands : [],
        before: run && /(?:до (?:и после|правок|исправлени[яй]|изменени[яй])|перед (?:правк|изменени)|before and after)/iu.test(prompt),
        tests: run && (commands.some(cmd => commandInfo(cmd)?.tests) || checks.tests),
        build: run && (commands.some(cmd => commandInfo(cmd)?.build) || checks.build),
    };
}

export function begin(message, previous, steering = false, options = {}) {
    const prompt = textOf(message).trim();
    const noTools = Boolean(options.noTools);
    const coordinator = Boolean(options.coordinator || previous?.coordinator);
    const resume = !noTools && previous && !previous.done && (steering || follow.test(prompt));
    const target = noTools || coordinator ? emptyTarget() : plan(prompt);
    const task = resume ? structuredClone(previous) : {
        requests: [], files: [], checks: [], changed: false, edits: 0, actions: 0, errors: [],
        before: [], revision: 0, attempts: 0, failures: 0, recentCalls: [], loopWarning: null,
    };
    if (resume && !coordinator) {
        const old = previous.target;
        delete task.denied;
        target.readonly ||= old.readonly && !target.change;
        target.change ||= old.change && !target.readonly;
        if (target.run) {
            task.ran = false;
            task.revision++;
        }
        target.skip ||= old.skip && !target.run;
        target.run ||= old.run && !target.skip;
        target.before ||= old.before;
        target.diff ||= old.diff;
        target.addTests ||= old.addTests;
        target.tests ||= old.tests;
        target.build ||= old.build;
        if (old.proof) target.proof = [...new Set([...old.proof, ...(target.proof ?? [])])];
        if (!target.skip) target.commands = [...new Set([...old.commands, ...target.commands])];
        task.attempts = 0;
        task.failures = 0;
        task.recentCalls = [];
        task.loopWarning = null;
    } else if (resume && coordinator) {
        task.attempts = 0;
        task.failures = 0;
        task.recentCalls = [];
        task.loopWarning = null;
    }
    if (target.readonly && !task.target?.readonly) task.readonlyFrom = task.edits;
    task.target = target;
    if (noTools) task.noTools = true;
    else delete task.noTools;
    if (coordinator) task.coordinator = true;
    task.requests.push(message.timestamp);
    task.done = false;
    return task;
}

export function restore(branch) {
    for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type === 'custom' && entry.customType === type) return structuredClone(entry.data);
        if (entry.type === 'message' && entry.message.role === 'user') break;
    }
}

// Удаление собственного черновика меняет версию, поэтому после него нужна
// новая проверка. Пропажа исходного файла по-прежнему блокирует подтверждение.
function currentTree(task, cwd) {
    return revision(cwd, task.files, undefined, task.originals);
}

export function startCall(task, cwd, name, input) {
    if (editor(name)) return { file: fingerprint(cwd, input.path, true) };
    if (script(name)) {
        const commands = commandList(input.command);
        if (commands.length || diff(input.command)) {
            const prior = { tree: currentTree(task, cwd), version: task.revision };
            // Ненулевой код цепочки до правок может означать, что папки
            // ещё не было и оболочка остановилась до запуска проверки.
            if (!task.changed && commands[0]?.dir) {
                try { prior.directoryReady = statSync(resolve(cwd, commands[0].dir)).isDirectory(); }
                catch { prior.directoryReady = false; }
            }
            return prior;
        }
    }
    return {};
}

function failed(task, kind, name) {
    task.failures++;
    task.errors = [...task.errors.filter(x => x.kind !== kind || x.name !== name), { kind, name }].slice(-8);
}

// Хэшируем вызов вместе с ревизией файлов: повтор провала после правки — обычная
// отладка, а повтор того же сбоя на неизменённых файлах — зацикливание.
function trackCall(task, name, input, key, failedCall) {
    task.recentCalls ??= [];
    if (!failedCall) {
        task.loopWarning = null;
        return;
    }
    let serialized = '';
    try {
        const entries = input && typeof input === 'object' ? Object.entries(input).sort(([a], [b]) => a.localeCompare(b)) : [];
        serialized = JSON.stringify(entries).slice(0, 1024);
    } catch {
        serialized = String(key);
    }
    const sig = createHash('sha256').update(`${task.edits}|${name}|${serialized}`).digest('hex').slice(0, 16);
    const label = key && key !== name ? `${name}: ${key}` : name;
    task.recentCalls = [...task.recentCalls, { sig, label }].slice(-6);
    const sameCount = task.recentCalls.filter(item => item.sig === sig).length;
    task.loopWarning = sameCount >= 2 ? { sig, label, count: sameCount } : null;
}

export function record(task, cwd, event, prior = {}) {
    const { toolName: name, input = {}, structuredContent } = event;
    const isError = event.isError || event.result?.isError;
    if (!isError) recordProof(task, cwd, name, input, event.result);
    else if (['browser', 'windows', 'blender', 'web_read', 'web_search'].includes(name) &&
        /(?:действие не подтверждено|не подтвердил выполнение|запрос не подтверждён|пользователь запретил сеть)/iu.test(textOf(event.result))) {
        task.denied = name;
    }
    const path = typeof input.path === 'string' ? input.path : '';
    const commands = script(name) ? commandList(input.command) : [];
    const key = commands.length === 1 ? commands[0].key : path ? normalize(path) : name;
    const current = editor(name) && !isError ? fingerprint(cwd, path) : undefined;
    if (editor(name) && !isError && Object.hasOwn(prior, 'file') && path && !isInside(cwd, path)) {
        // Успешная запись временного файла вне проекта (например, в %TEMP%) не является
        // ни правкой репозитория, ни ошибкой редактирования.
        task.actions++;
        trackCall(task, name, input, key, false);
        return;
    }
    if (editor(name) && (!current || !Object.hasOwn(prior, 'file'))) {
        failed(task, name, key);
        trackCall(task, name, input, key, true);
        return;
    }
    if (isError && !commands.length) {
        if (explorer(name)) {
            // Ошибка чтения/поиска (например, ENOENT при проверке пути) не должна
            // навсегда блокировать завершение задачи, но учитывается в Anti-Loop Guard.
            task.failures++;
            trackCall(task, name, input, key, true);
            return;
        }
        failed(task, name, key);
        trackCall(task, name, input, key, true);
        return;
    }
    task.actions++;
    if (script(name) && structuredContent?.exit_code === 0 && !isError && !inspection(input.command)) task.ran = true;
    task.errors = task.errors.filter(x => x.name !== key || (x.kind !== name && !(editor(name) && editor(x.kind))));
    if (script(name) && diff(input.command) && structuredContent?.exit_code === 0) {
        const tree = currentTree(task, cwd);
        task.diff = prior.version === task.revision && tree && tree === prior.tree ? { tree, version: task.revision } : null;
    }
    if (commands.length) {
        const result = checkResult(structuredContent, isError, commands.some(c => c.tests));
        if (commands.length > 1 && !result.ok) {
            // Для группы с ненулевым кодом неизвестно, где остановился запуск.
            // Не записываем ошибку последней команды как результат каждой.
            failed(task, name, key);
            trackCall(task, name, input, key, true);
            task.revision++;
            return;
        }
        const tree = currentTree(task, cwd);
        const stable = prior.version === task.revision && tree && tree === prior.tree;
        for (const command of commands) {
            const earlier = task.checks.find(x => x.key === command.key);
            const baseline = earlier?.baseline ?? (!task.changed && stable && command.tests ? result.executed : undefined);
            const data = command.tests ? result : { exit: result.exit, ok: result.ok, reason: result.reason };
            const check = { ...command, ...data, baseline, tree: stable ? tree : null, version: task.revision };
            if (!task.changed && result.exit !== null && (!command.dir || result.ok || prior.directoryReady)) {
                const cmd = commandText(command);
                if (!task.before.includes(cmd)) task.before.push(cmd);
            }
            task.checks = [...task.checks.filter(x => x.key !== command.key), check].slice(-32);
        }
        task.failures = result.ok ? 0 : task.failures + 1;
        trackCall(task, name, input, key, !result.ok);
        return;
    }
    task.failures = 0;
    if (editor(name)) {
        if (current === prior.file) {
            trackCall(task, name, input, key, true);
            return;
        }
        // Храним отпечаток до первой записи, в том числе при повторном обращении
        // через другой вариант пути. История правок сама по себе не доказывает результат.
        if (!task.files.some(file => relative(resolve(cwd, file), resolve(cwd, path)) === '')) {
            task.originals ??= [];
            task.originals[task.files.length] = prior.file;
            task.files.push(path);
        }
        task.changed = true;
        task.edits++;
        task.revision++;
        if (task.target.proof?.length) task.lastEditAt = Date.now();
        trackCall(task, name, input, key, false);
    } else if (script(name) && !inspection(input.command)) {
        const nonZero = Number.isSafeInteger(structuredContent?.exit_code) && structuredContent.exit_code !== 0;
        trackCall(task, name, input, key, nonZero);
        if (!harmless(input.command)) task.revision++;
    } else {
        trackCall(task, name, input, key, false);
    }
}

function matches(check, command, cwd = process.cwd()) {
    const wanted = commandInfo(command);
    return wanted && check && wanted.suite === check.suite &&
        relative(resolve(cwd, wanted.dir), resolve(cwd, check.dir ?? '')) === '';
}

export function requirements(task, cwd) {
    const { target, checks, changed, files } = task;
    const suites = checks.filter(x => x.tests);
    if (target.readonly && task.edits > task.readonlyFrom) return { issue: 'нарушен запрос только для чтения', stop: true };
    if (target.before && changed && (!task.before.length ||
        target.commands.some(cmd => !task.before.some(actual => matches(commandInfo(actual), cmd, cwd))))) {
        return { issue: 'нет запрошенного запуска до правок. Не откатывай изменения ради отчёта', stop: true };
    }
    const tree = currentTree(task, cwd);
    const valid = check => check.ok && check.version === task.revision && tree && check.tree === tree;
    const red = checks.filter(check => !check.ok).at(-1);
    const missing = target.commands.filter(cmd => !checks.some(check => matches(check, cmd, cwd) && valid(check)));
    const needCheck = !target.skip && (target.commands.length > 0 || target.tests || (changed && files.some(codeFile)));
    let issue;
    if (red) issue = red.key + ' — ' + red.reason +
        (red.version !== task.revision || red.tree !== tree ? ' в предыдущей версии. Проверь текущие файлы' : '');
    else if (missing.length) issue = 'нет успешного запуска на текущих файлах — ' + missing.join(', ');
    else if (!target.skip && target.build && !checks.some(x => x.build && valid(x))) {
        issue = 'нет подтверждённой сборки текущей версии';
    } else if (needCheck && !checks.some(x => valid(x) && (!target.tests || x.tests))) {
        issue = checks.length ? 'проверка устарела или не подтверждает требуемый тест' : 'нет проверки актуальной версии';
    } else if (target.change && (!changed || !tree)) issue = 'нет подтверждённой правки';
    else if (target.change && task.originals && tree === revision(cwd, files, task.originals)) {
        issue = 'содержимое изменённых файлов вернулось к исходному, проверь результат';
    } else if (target.addTests && suites.length === 1 && suites[0].baseline > 0 &&
        suites[0].executed <= suites[0].baseline) issue = 'число выполненных тестов не выросло, проверь требование добавить проверки';
    else if (target.diff && (!tree || task.diff?.tree !== tree || task.diff.version !== task.revision)) issue = 'нет запрошенного git diff после последней правки';
    else if (task.errors.some(x => editor(x.kind))) issue = 'не удалось изменить файл';
    else if (target.run && !task.ran) issue = 'нет подтверждённого запуска команды';
    else if ((target.run || target.change) && !task.actions) issue = 'нет выполненных действий';
    else if (task.errors.length && !checks.some(valid)) issue = 'есть неустранённая ошибка инструмента ' + task.errors.at(-1).kind;
    if (issue) return { issue, stop: !!(red && (target.readonly || target.skip)) };
    for (const key of target.proof ?? []) {
        const mark = task.proof?.[key];
        if (!mark || (mark !== true && (mark.edits !== task.edits || mark.version !== task.revision || !tree || mark.tree !== tree))) {
            return { issue: proofIssues[key] };
        }
    }
    return {};
}

export function repairPrompt(task, cwd, issue = '') {
    const bounds = task.target.readonly ? ' Файлы проекта не изменяй.' : '';
    const blocked = ' Если есть препятствие, укажи его и что осталось сделать. Соблюдай исходные ограничения.';
    if (Object.values(proofIssues).includes(issue)) return issue + '.' + bounds + blocked;
    if (/нет успешного запуска на текущих файлах|проверка устарела|нет проверки актуальной версии/iu.test(issue)) {
        const commands = task.target.commands ?? [];
        const choices = commands.length ? commands : discoverChecks(cwd);
        const hint = commands.length ? ' Запрошенные команды — ' + commands.map(c => '«' + c + '»').join(', ') + '.' :
            choices.length ? ' Выбери подходящую проверку проекта из ' + choices.join(', ') + '.' : '';
        // Обычный запрет повторяться здесь противоречит требованию заново проверить текущие файлы.
        return 'Подтверди результат на текущих файлах.' + bounds + hint +
            ' Заверши дополнительные проверки до итогового запуска. Каждую итоговую команду выполни отдельно и дословно, без пайпов и перенаправлений.' +
            ' Для подпапки используй «cd папка && команда». При успехе сразу ответь без новых вызовов инструментов. При ошибке выясни причину.' + blocked;
    }
    return 'Продолжи исходную задачу с учётом замечания к проверке.' + bounds +
        ' Выясни причину и перепроверь результат. Не повторяй без изменений действие с тем же результатом.' + blocked;
}

export function reviewing(task) {
    if (!task || task.noTools) return false;
    return Boolean(task.target.change || task.target.run || task.target.diff || task.target.proof?.length ||
        task.changed || task.checks.length || task.errors.length);
}

export function decide(task, cwd, answer) {
    const { issue, stop } = requirements(task, cwd);
    if (!issue) {
        if (!task.checks.some(check => check.ok && check.tests) &&
            /(?:тесты (?:успешно )?(?:пройдены|прошли)|прошл[ио] (?:все )?\d+ тест|all tests passed)/iu.test(answer)) {
            return { outcome: task.attempts < 2 ? 'retry' : 'blocked', issue: 'нет данных об успешных тестах. Исправь отчёт с учётом исходных ограничений' };
        }
        // Сверяем только однозначный итог одного набора. Частичный результат
        // нескольких запусков нельзя автоматически сложить или приравнять к общему.
        const suites = task.checks.filter(x => x.tests);
        const suite = suites.length === 1 ? suites[0] : undefined;
        const total = suite?.count;
        if (suite?.tests && total < suite.total &&
            /(?<!не )(?:все тесты (?:успешно )?(?:прошли|пройдены)|прошли все тесты|all tests passed)/iu.test(answer)) {
            return { outcome: task.attempts < 2 ? 'retry' : 'blocked', issue: 'пройдены не все тесты, сверь пропуски с выводом' };
        }
        const claimed = /(?:прошл[ио] (?:все )?|успешно )(\d+) тест|(\d+) тест[а-я]* (?:успешно )?прошл|(\d+) tests? passed/iu.exec(answer);
        if (claimed && total !== undefined && Number(claimed[1] ?? claimed[2] ?? claimed[3]) !== total) {
            return { outcome: task.attempts < 2 ? 'retry' : 'blocked', issue: 'сверь отчёт с выводом, пройдено тестов — ' + total };
        }
        return { outcome: 'pass' };
    }
    // Отказ пользователя нельзя превращать в автоматическую просьбу повторить то же действие.
    if (task.denied) return { outcome: 'blocked', issue: 'действие ' + task.denied + ' не подтверждено' };
    const listBailout = task.target.change && !task.changed && !stop &&
        /(?:подтверди(?:те)?[, ]+(?:какие|список|что|и я)|какие из них (?:исправ|чин|прав|трога)|жд[уём] подтверждени|приступ(?:ить|лю) к (?:исправлени|правк|реализаци) после|(?:вот|собрал|наш[её]л) список[^.!?\n]{0,80}(?:подтверд|выбер|укажи)|which (?:ones?|tests?|issues?) (?:should I|to) fix|confirm (?:the list|which)|shall I proceed with fixing)/iu.test(answer);
    if (listBailout) {
        return {
            outcome: task.attempts < 2 ? 'retry' : 'blocked',
            issue: 'не останавливайся на промежуточном списке для подтверждения — устрани первопричины и проверь результат',
        };
    }
    const asks = /(?:можно ли|разреши|уточни|нужно (?:получить|разрешение)|нужен (?:доступ|файл)|пришли|предоставь|требуется (?:разрешение|подтверждение)|need (?:approval|permission))/iu.test(answer);
    const negative = /(?:не (?:знаю|удалось|могу|вышло|пройд[ёе]н|выполнен|готов|заверш|прош|провер|исправ|запущ)|невозможн|отсутствует|заблокирован|завершил[а-я]* с ошибк|не хватает|не найден|неуспешн|провален|failed|blocked|unable to|cannot)/iu.test(answer);
    const success = /(?<!не )(?<![\p{L}])(?:готово|успешно|задача (?:решена|завершена|выполнена)|вс[её] (?:работает|прошл|исправлено)|(?:тесты|проверки|сборка|при[её]мка) (?:про[шй]|зел[её]н)|all (?:done|passed)|completed successfully)/iu.test(answer);
    if (!success && (asks || (negative && (stop || !task.target.change || task.attempts > 0)))) {
        return { outcome: 'reported', issue };
    }
    if (stop || task.attempts >= 2) return { outcome: 'blocked', issue };
    return { outcome: 'retry', issue };
}
