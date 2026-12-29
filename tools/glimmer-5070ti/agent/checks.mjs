import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// Команду исполняет штатный инструмент Pi. Здесь разбираем только свидетельство о проверке.
// Нельзя засчитывать код последнего звена конвейера или вывод echo вместо результата тестов.
const word = /^[\p{L}\p{N}_:./@=,+\\ -]+$/u;

function purpose(values) {
    if (!values.length) return;
    const [executable, ...args] = values;
    const tool = executable.split(/[\\/]/).at(-1).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    if (tool === 'timeout' && args.length >= 2) {
        let i = 0;
        while (i < args.length && /^-/.test(args[i])) {
            i += ['-k', '-s', '--kill-after', '--signal'].includes(args[i]) ? 2 : 1;
        }
        if (i + 1 < args.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(args[i])) return purpose(args.slice(i + 1));
        return;
    }
    let [action, sub, option] = args;
    if (tool === 'glimmer' && ['check', 'verify'].includes(action?.toLowerCase())) return 'check';
    if (/^\.[\\/]check\.cmd$/i.test(executable) && !args.length) return 'check';
    if (tool === 'npx') return purpose(args.slice(action === '--no-install' ? 1 : 0));
    if (['uv', 'poetry'].includes(tool) && action === 'run' && sub) return purpose(args.slice(1));
    if (['pwsh', 'powershell'].includes(tool) && args.length) {
        let i = 0;
        while (i < args.length) {
            const flag = args[i].toLowerCase();
            if (['-noprofile', '-noninteractive', '-nologo', '-sta', '-mta'].includes(flag)) { i++; continue; }
            if (['-executionpolicy', '-ep', '-windowstyle'].includes(flag)) { i += 2; continue; }
            if (['-file', '-f'].includes(flag)) { i++; break; }
            if (['-command', '-c'].includes(flag) && /^invoke-pester(?:\s|$)/i.test(args[i + 1] ?? '')) return 'test';
            break;
        }
        const psFile = /^(?:(?:[\p{L}\p{N}_.:/\\-]+)[\\/])?(test|check|verify)(?:[-._][\w.-]+)*\.ps1$/iu.exec(args[i] ?? '');
        if (psFile) return psFile[1].toLowerCase() === 'test' ? 'test' : 'check';
    }
    if (['gradle', 'gradlew'].includes(tool) && args.length) {
        const tasks = [];
        for (let i = 0; i < args.length; i++) {
            if (['-x', '--exclude-task', '-p', '--project-dir'].includes(args[i])) { i++; continue; }
            if (args[i].startsWith('-')) continue;
            tasks.push(args[i].toLowerCase());
        }
        if (tasks.some(t => /(?:^|:)test(?:s|classes)?$/.test(t))) return 'test';
        if (tasks.some(t => /(?:^|:)(?:check|lint|spotlesscheck)$/.test(t))) return 'check';
        if (tasks.some(t => /(?:^|:)(?:build|assemble|compilejava|compilekotlin)$/.test(t))) return 'build';
    }
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(tool)) {
        if (action === 'run') action = sub;
        if (action === 'exec' || action === 'x') return purpose(args.slice(1));
        if (/^test(?::[\w-]+)?$/.test(action)) return 'test';
        if (/^build(?::[\w-]+)?$/.test(action)) return 'build';
        if (/^(?:check|verify|validate|lint|typecheck)(?::[\w-]+)?$/.test(action)) return 'check';
        if (['pnpm', 'yarn', 'bun'].includes(tool) &&
            ['vitest', 'jest', 'playwright', 'tsc', 'eslint', 'svelte-check', 'oxlint', 'oxfmt', 'biome'].includes(action?.toLowerCase())) {
            return purpose(args);
        }
    }
    if (tool === 'node' && action) {
        if (action === '--test') return 'test';
        if (action === '--check' && sub) return 'check';
        const file = /^(?:(?:[\p{L}\p{N}_.:/\\-]+)[\\/])?(test|check|verify|shot-ui)(?:[-._][\w.-]+)*\.[cm]?[jt]s$/iu.exec(action);
        if (file) return file[1].toLowerCase() === 'test' ? 'test' : 'check';
    }
    if (['py', 'python', 'python3'].includes(tool) && action) {
        if (action === '-m') {
            if (['pytest', 'unittest'].includes(sub)) return 'test';
            if (['mypy', 'pyright'].includes(sub)) return 'check';
            if (sub === 'ruff' && option === 'check') return 'check';
            if (['py_compile', 'compileall', 'json.tool'].includes(sub) && option) return 'check';
        }
        const file = /^(?:(?:[\p{L}\p{N}_.:/\\-]+)[\\/])?(test|check|verify|bench_gate)(?:[-._][\w.-]+)*\.py$/iu.exec(action);
        if (file) return file[1].toLowerCase() === 'test' ? 'test' : 'check';
    }
    if (tool === 'cargo') {
        if (action === 'test' || (action === 'nextest' && sub === 'run')) return 'test';
        if (action === 'build') return 'build';
        if (action === 'check' || action === 'clippy' || (action === 'fmt' && args.includes('--check'))) return 'check';
    }
    if (tool === 'cmake' && action === '--build' && sub) return 'build';
    if (['dotnet', 'go'].includes(tool) && ['test', 'build'].includes(action)) return action;
    if (tool === 'go' && action === 'vet') return 'check';
    if (['pytest', 'vitest', 'jest', 'ctest', 'invoke-pester'].includes(tool)) return 'test';
    if (tool === 'playwright' && action === 'test') return 'test';
    if (['tsc', 'eslint', 'svelte-check', 'oxlint', 'mypy', 'pyright'].includes(tool) ||
        (tool === 'golangci-lint' && action === 'run') ||
        (tool === 'biome' && ['check', 'lint', 'ci'].includes(action)) ||
        (tool === 'oxfmt' && args.includes('--check')) ||
        (tool === 'ruff' && action === 'check')) return 'check';
}

export const script = name => name === 'bash' || name === 'powershell';
export const editor = name => name === 'edit' || name === 'write';
export const codeFile = path => !/(?:^|[\\/])(?:\.(?:gitignore|gitattributes|editorconfig|dockerignore|npmignore|prettierignore|eslintignore)|LICENSE(?:\.[\w-]+)?)$|\.(?:mdx?|rst|txt|adoc|log|svg|csv)$/i.test(path);

// Только буквальные пути. Сохраняем папку в поручении и в записях до и после правок.
const location = String.raw`(?:cd|Set-Location(?:[ \t]+-(?:Literal)?Path)?)[ \t]+([\p{L}\p{N}_.:/\\-]+|"[\p{L}\p{N}_.:/\\ -]+"|'[\p{L}\p{N}_.:/\\ -]+')`;
const guardedLocation = new RegExp(`^${location}[ \\t]*&&[ \\t]*`, 'iu');
const precedingLocation = new RegExp(`\\b${location}[ \\t]*&&[ \\t]*$`, 'iu');
const plainLocation = new RegExp(`\\b${location}[ \\t]*;[ \\t]*`, 'giu');

export function commandText({ dir, cmd }) {
    if (!dir) return cmd;
    return 'cd ' + (dir.includes(' ') ? '"' + dir + '"' : dir) + ' && ' + cmd;
}

export function commandInfo(raw) {
    if (typeof raw !== 'string' || raw.length > 512 || /[\n\r\0]/.test(raw)) return;
    let cmd = raw.trim();
    let dir = '';
    // После «;» оболочка может выполнить тесты в прежнем каталоге и вернуть 0.
    // Успех команды с && подтверждает также переход в каталог.
    const cd = guardedLocation.exec(cmd);
    if (cd) {
        dir = cd[1].replace(/^["']|["']$/g, '');
        if (!dir.trim() || dir.startsWith('-')) return;
        cmd = cmd.slice(cd[0].length);
    }
    cmd = cmd.replace(/(?: +2>(?:&1|\/dev\/null|nul))+$/i, '');
    // Пробелы внутри кавычек относятся к одному пути. Подстановки, операторы
    // оболочки и незакрытые кавычки не принимаем за отдельные аргументы.
    const args = cmd.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    if (!args.length || args.join(' ') !== cmd.replace(/[ \t]+/g, ' ')) return;
    const values = args.map(x => /^["']/.test(x) ? x.slice(1, -1) : x);
    if (args.some((x, i) => !word.test(values[i]) ||
        (/^["']/.test(x) && (x.length < 3 || x.at(-1) !== x[0] || values[i].endsWith('\\'))) ||
        (values[i].includes(' ') && !/[./\\]/.test(values[i])))) return;
    cmd = values.map(x => x.includes(' ') ? '"' + x + '"' : x).join(' ');
    if (/(?:^| )(?:-h|--help|--version|--list(?:Tests)?|--collect-only|--no-run|--dry-run|--if-present|--watch|--fix|--write|--passWithNoTests)(?: |$|=)/i.test(cmd)) return;
    const kind = purpose(values);
    if (!kind) return;
    // Только способ запуска и оформление. Фильтр набора или другой каталог
    // делают проверку отдельной, даже если у команд совпало начало.
    const suite = cmd.replace(/(?: (?:--runInBand|--no-color|--color=(?:never|always)|--quiet|--verbose))+$/g, '').replace(/ --$/, '');
    return {
        cmd, dir, suite, key: (dir ? dir + ' / ' : '') + suite, tests: kind === 'test', build: kind === 'build',
    };
}

// При успешном && известно, что выполнены все шаги. Если шаги смешаны
// с произвольными командами или нельзя отнести счётчики к одному набору,
// не считаем всю строку доказательством отдельных проверок.
export function commandList(raw) {
    const single = commandInfo(raw);
    if (single) return [single];
    if (typeof raw !== 'string' || raw.length > 512 || /[\n\r\0]/.test(raw)) return [];
    const psGuarded = /^(.+?)\s*;\s*if\s*\(\s*(?:\$LASTEXITCODE\s*-eq\s*0|\$\?)\s*\)\s*\{\s*([^{};]+?)\s*\}$/iu.exec(raw.trim());
    if (psGuarded) {
        const first = commandInfo(psGuarded[1]);
        // Set-Location не обновляет LASTEXITCODE. Для вложенного каталога
        // вся цепочка должна использовать &&.
        if (first?.dir) return [];
        const second = commandInfo(psGuarded[2]);
        return first && second && [first, second].filter(c => c.tests).length <= 1 ? [first, second] : [];
    }
    const text = raw.trim();
    const prefix = guardedLocation.exec(text)?.[0] ?? '';
    const parts = text.slice(prefix.length).split(/\s*&&\s*/);
    if (parts.length < 2 || parts.length > 8) return [];
    const commands = parts.map(part => commandInfo(prefix + part));
    return commands.every(Boolean) && commands.filter(c => c.tests).length <= 1 ? commands : [];
}

// В поручении сохраняем нужную папку даже при небезопасном разделителе.
// Фактически выполненные команды через это преобразование не проходят.
export function requestedDirectories(prompt) {
    return prompt.replace(plainLocation, 'cd $1 && ');
}

export function requestedCommands(prompt) {
    const explicit = [];
    const prose = prompt.replace(/[`«]([^`»\r\n]+)[`»]/g, (match, raw) => {
        const members = commandList(raw);
        if (!members.length) return match;
        explicit.push(...members.map(commandText));
        return ' ';
    });
    const candidates = prose.matchAll(/(?:\.[\\/]check\.cmd\b|\bpwsh (?:-NoProfile )?-File [\w./\\-]+\.ps1|\bnode (?:--check [\w./\\-]+\.[cm]?[jt]s|--test(?: (?:[\w./\\-]+\.[cm]?[tj]s|"[^"\r\n]+\.[cm]?[tj]s"|'[^'\r\n]+\.[cm]?[tj]s'))*|(?:[\w./\\-]+[\\/])?(?:test|verify|check)(?:[-.][\w.-]+)*\.[cm]?[jt]s)|\b(?:pnpm|npm|yarn|bun) (?:run )?(?:test|typecheck|lint|check|build|verify|validate)(?::[\w-]+)?(?: (?:-- )?--run\b)?|(?:(?:\.[\\/])?gradlew(?:\.bat)?|\bgradle) (?:test|check|build)|\buv run (?:pytest|ruff check)\b|\bbiome (?:check|lint|ci)\b|\boxlint\b|\boxfmt --check\b|\bcargo (?:test|check|build|clippy)(?: (?:(?:-p|--package|--test|--bin|--features) [\w-]+|--(?:lib|workspace|all-features|release|tests)))*|\b(?:python3? -m )?pytest\b|\bgo (?:test|vet)\b|\bdotnet test\b)/gi);
    let end = 0, prefix = '';
    for (const match of candidates) {
        const between = prose.slice(end, match.index);
        if (!/^\s*&&\s*$/.test(between)) {
            prefix = precedingLocation.exec(between)?.[0] ?? '';
        }
        end = match.index + match[0].length;
        const command = commandInfo(prefix + match[0]);
        if (command) explicit.push(commandText(command));
    }
    return [...new Set(explicit)].slice(0, 12);
}

// 42s и idle_farm используют локальные SDK из ~/sdk даже без Go в PATH.
// Путь строим из имён установленных SDK. Текст из go.mod не является командой.
export function goExecutable(cwd, sdk = join(homedir(), 'sdk')) {
    const bin = process.platform === 'win32' ? 'go.exe' : 'go';
    try {
        const mod = readFileSync(join(cwd, 'go.mod'), 'utf8');
        const version = /^toolchain go(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(mod)?.[1] ??
            /^go (\d+\.\d+(?:\.\d+)?)\s*$/m.exec(mod)?.[1];
        const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true });
        const versions = readdirSync(sdk).filter(name => /^go\d+\.\d+(?:\.\d+)?$/.test(name))
            .filter(name => (!version || compare(name, 'go' + version) >= 0) && existsSync(join(sdk, name, 'bin', bin)));
        const exact = versions.find(v => v === 'go' + version);
        if (exact) return join(sdk, exact, 'bin', bin);
        if (versions.length && !process.env.PATH?.split(delimiter).some(dir => isAbsolute(dir) && existsSync(join(dir, bin)))) {
            return join(sdk, versions.sort(compare).at(-1), 'bin', bin);
        }
    } catch { /* Вне каталога SDK используем обычный поиск через PATH. */ }
    return 'go';
}

// Авторазведка штатных команд проверки проекта, когда пользователь поставил цель
// без диктовки конкретной команды запуска.
export function discoverChecks(cwd) {
    if (typeof cwd !== 'string' || !cwd) return [];
    const found = [];
    const add = cmd => { if (cmd && !found.includes(cmd) && found.length < 4) found.push(cmd); };
    try {
        if (existsSync(join(cwd, 'Glimmer.cmd'))) add(process.platform === 'win32' ? '.\\Glimmer.cmd check' : './Glimmer.cmd check');
        if (existsSync(join(cwd, 'check.cmd'))) add('.\\check.cmd');
        if (existsSync(join(cwd, 'verify.ps1'))) add('pwsh -NoProfile -File verify.ps1');
        if (existsSync(join(cwd, 'tools', 'tasks', 'check.py'))) add('python tools/tasks/check.py');
        const pkgPath = join(cwd, 'package.json');
        if (existsSync(pkgPath)) {
            const pkg = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
            const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
            const pmField = String(pkg?.packageManager ?? '');
            const pm = ['pnpm', 'bun', 'yarn', 'npm'].find(n => pmField.startsWith(n + '@')) ??
                (existsSync(join(cwd, 'pnpm-lock.yaml')) ? 'pnpm' :
                    (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) ? 'bun' :
                        existsSync(join(cwd, 'yarn.lock')) ? 'yarn' : 'npm');
            for (const key of ['test', 'check', 'typecheck', 'validate', 'lint', 'verify', 'build']) {
                const script = scripts[key];
                if (typeof script !== 'string' || !script.trim()) continue;
                // Проверка с автозаписью может изменить и чужие файлы. Учитываем также pre/post.
                const related = [scripts['pre' + key], script, scripts['post' + key]].join(' ');
                if (/(?:^|\s)--(?:fix|write|watch)(?:\s|=|$)/.test(related)) continue;
                // bun test выбирает встроенный раннер, bun run test — скрипт из package.json.
                const cmd = key === 'test' && pm !== 'bun' ? `${pm} test` : `${pm} run ${key}`;
                const once = pm === 'npm' ? ' -- --run' : ' --run';
                add(script.trim() === 'vitest' ? cmd + once : cmd);
            }
        }
        if (existsSync(join(cwd, 'Cargo.toml'))) {
            add('cargo test');
            add('cargo check');
        }
        if (existsSync(join(cwd, 'gradlew.bat')) || existsSync(join(cwd, 'gradlew'))) {
            const gw = process.platform === 'win32' && existsSync(join(cwd, 'gradlew.bat')) ? '.\\gradlew.bat' : './gradlew';
            add(`${gw} check`);
        }
        if (existsSync(join(cwd, 'pyproject.toml')) || existsSync(join(cwd, 'pytest.ini'))) {
            add(existsSync(join(cwd, 'uv.lock')) ? 'uv run pytest' : 'python -m pytest');
        }
        if (existsSync(join(cwd, 'go.mod'))) {
            const tool = goExecutable(cwd);
            add((word.test(tool) && !tool.includes(' ') ? tool : 'go') + ' test ./...');
        }
    } catch {}
    return found;
}

// Счётчики Node в форматах TAP и spec. Если несколько пакетов напечатали
// свои итоги или клиент обрезал вывод, не выдаём часть за общий результат.
function summary(output, truncated) {
    if (truncated) return {};
    const rows = new Map();
    for (const [, name, n] of output.matchAll(/(?:^|\n)\s*(?:ℹ |# )?(pass|tests|skipped|todo|cancelled) (\d+)\b/g)) {
        if (rows.has(name)) return {};
        rows.set(name, Number(n));
    }
    const count = rows.get('pass');
    const total = rows.get('tests');
    const omitted = (rows.get('skipped') ?? 0) + (rows.get('todo') ?? 0) + (rows.get('cancelled') ?? 0);
    return { count, total, executed: total === undefined ? undefined : total - omitted };
}

export function checkResult(data, isError, tests = false) {
    const exit = Number.isSafeInteger(data?.exit_code) ? data.exit_code : null;
    const output = typeof data?.output === 'string' ? data.output : '';
    const passed = /(?:^|\n)\s*(?:(?:ℹ |# )?pass [1-9]\d*\b)|\b[1-9]\d* passed\b/i.test(output);
    const empty = !passed && ((tests && !output.trim()) ||
        /(?:^|\n)\s*(?:ℹ |# )?(?:tests? 0\b|pass 0\b|no tests? (?:found|ran|collected)|1\.\.0\b)|\b0 passed\b/i.test(output));
    const red = /(?:^|\n)\s*(?:not ok\b|(?:ℹ |# )?(?:fail|cancelled) [1-9]\d*\b)|\b[1-9]\d* (?:failed|failures)\b|\btest result: FAILED\b/i.test(output);
    return {
        exit, ...summary(output, data?.truncated),
        ok: !isError && exit === 0 && !empty && !red,
        reason: isError && !exit ? 'ошибка инструмента' : exit === null ? 'нет кода выхода' :
            exit ? 'код выхода ' + exit : red ? 'есть сбои или отмена' : empty ? 'нет подтверждения пройденных тестов' : '',
    };
}

function inside(root, path) {
    const rel = relative(root, path);
    return rel && !isAbsolute(rel) && !rel.startsWith('..' + sep) && rel !== '..';
}

export function isInside(root, name) {
    if (typeof name !== 'string' || !name || name.length > 2048) return false;
    try {
        return inside(root, resolve(root, name));
    } catch {
        return false;
    }
}

// Проверяем только обычные файлы, явно изменённые через Pi. Обход всего дерева
// на каждой реплике и чтение внешних ссылок не нужны.
const absent = 'absent';

export function fingerprint(cwd, name, allowAbsent = false) {
    if (typeof name !== 'string' || !name || name.length > 2048) return null;
    try {
        const path = resolve(cwd, name);
        if (!inside(cwd, path)) return null;
        const root = realpathSync(cwd);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat) {
            if (!allowAbsent) return null;
            // Отсутствие подтверждаем только в доступной папке внутри проекта.
            // Оборванная ссылка, запрет чтения или пропавшая папка не подходят.
            const parent = realpathSync(dirname(path));
            return parent === root || inside(root, parent) ? absent : null;
        }
        if (!inside(root, realpathSync(path))) return null;
        if (!stat.isFile()) return null;
        if (stat.size > 4 * 1024 * 1024) return [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join('/');
        return createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch {
        return null;
    }
}

export function revision(cwd, files, originals, initial) {
    const hash = createHash('sha256');
    for (const [index, name] of files.entries()) {
        const value = originals ? originals[index] : fingerprint(cwd, name, initial?.[index] === absent);
        if (value == null) return null;
        hash.update(JSON.stringify([name, value]));
    }
    return hash.digest('hex');
}

// Наблюдаем только чтение. Сохранение в файл и внешние обработчики
// способны изменить результат уже после последнего теста.
function reads(raw) {
    if (typeof raw !== 'string' || raw.length > 2048 || /--(?:output|ext-diff|exec)(?:[ =]|$)/i.test(raw)) return;
    const commands = raw.trim().split(/\s*(?:;|&&|\r?\n)\s*/);
    if (commands.length > 1 && /^cd [\p{L}\p{N}_.:/\\-]+$/u.test(commands[0]) &&
        /^cd [\p{L}\p{N}_.:/\\-]+ && /u.test(raw.trim())) commands.shift();
    if (commands.every(cmd => /^(?:git (?:diff|status|log|show|ls-files)|ls|pwd|dir|cat|rg|findstr|Get-Content|Get-ChildItem)(?: [\p{L}\p{N}_ .:@*\\/-]+)?$/iu.test(cmd))) return commands;
}

export function diff(raw) {
    const last = reads(raw)?.at(-1);
    return !!last && /^git diff(?: (?:--(?:no-color|cached|staged|no-ext-diff|no-textconv)?|[\p{L}\p{N}_.][\p{L}\p{N}_.\/\\-]*))*$/u.test(last);
}

export function inspection(raw) {
    return !!reads(raw);
}

// Разбиваем команду по верхнеуровневым разделителям (вне кавычек), чтобы безопасно
// отличать чтение, коммиты и вызовы Orca от скриптов, меняющих файлы проекта.
function splitTopLevel(raw) {
    const parts = [];
    let cur = '';
    let quote = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote) {
            cur += ch;
            if (ch === '\\' && quote === '"' && i + 1 < raw.length) { cur += raw[++i]; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '\'' || ch === '"') { quote = ch; cur += ch; continue; }
        if (ch === '&' && raw[i + 1] === '&') { parts.push(cur.trim()); cur = ''; i++; continue; }
        if (ch === ';' || ch === '\n' || ch === '\r') { parts.push(cur.trim()); cur = ''; continue; }
        cur += ch;
    }
    if (quote) return null;
    if (cur.trim()) parts.push(cur.trim());
    return parts.filter(Boolean);
}

function unquoted(segment) {
    return segment.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
}

function harmlessPipePart(part) {
    const plain = unquoted(part);
    // Запрещаем перенаправление stdout в файл (кроме stderr 2>&1 / 2>/dev/null / 2>NUL) и флаги записи.
    if (/(?:^|[^2])>|>>|--(?:output|ext-diff|exec)(?:[ =]|$)/i.test(plain)) return false;
    if (/^(?:git(?: -C (?:""|[\p{L}\p{N}_.:/\\-]+))? (?:diff|status|log|show|ls-files|add|commit|rev-parse|remote|tag|worktree list|branch(?: (?:--show-current|--list|-l|-a|-v))?|config(?: (?:--get|--list|user\.[a-z]+))?)|orca (?:orchestration|bot|repo|worktree|status)|cd|Set-Location|ls|pwd|dir|cat|rg|grep|egrep|fgrep|head|tail|wc|echo|sleep|true|findstr|Get-Content|Get-ChildItem|Select-String|Select-Object|Measure-Object|Test-Path|Resolve-Path)(?: |$)/iu.test(plain.trim())) {
        return true;
    }
    return false;
}

// Команды, которые не меняют исходники в рабочем дереве (чтение, коммит, отчёт в Orca).
// Любая реальная правка файлов дополнительно отслеживается по SHA-256 через revision().
export function harmless(raw) {
    if (reads(raw)) return true;
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 16384) return false;
    const segments = splitTopLevel(raw);
    if (!segments || !segments.length) return false;
    for (const seg of segments) {
        const plain = unquoted(seg);
        if (/\|\|/.test(plain)) return false;
        const pipes = [];
        let cur = '', quote = '';
        for (let i = 0; i < seg.length; i++) {
            const ch = seg[i];
            if (quote) {
                cur += ch;
                if (ch === '\\' && quote === '"' && i + 1 < seg.length) { cur += seg[++i]; continue; }
                if (ch === quote) quote = '';
                continue;
            }
            if (ch === '\'' || ch === '"') { quote = ch; cur += ch; continue; }
            if (ch === '|') { pipes.push(cur.trim()); cur = ''; continue; }
            cur += ch;
        }
        if (cur.trim()) pipes.push(cur.trim());
        if (!pipes.length || !pipes.every(harmlessPipePart)) return false;
    }
    return true;
}
