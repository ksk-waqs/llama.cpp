import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { goExecutable } from './checks.mjs';
export const BINARY_ARTIFACT_EXTS = new Set([
    '.exe', '.dll', '.sys', '.ocx', '.cpl', '.efi', '.scr', '.drv',
    '.so', '.ko', '.elf', '.dylib', '.bundle',
    '.asar', '.wasm', '.apk', '.aab', '.ipa', '.msix', '.appx',
    '.jar', '.class', '.dex', '.pyc', '.pyo', '.beam',
    '.dmp', '.mdmp', '.core', '.pdb', '.gguf', '.safetensors',
    '.node', '.pyd',
]);

const VERSIONED_SO_RE = /\.so(?:\.\d+)+$/i;

export function isBinaryArtifactPath(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath) return false;
    const base = basename(targetPath).toLowerCase();
    const ext = extname(base);
    return BINARY_ARTIFACT_EXTS.has(ext) || VERSIONED_SO_RE.test(base);
}

let reMod = null;
let rePromise = null;

export async function inspectBinary(cwd, params, options) {
    if (!reMod) {
        rePromise ??= import('./re.mjs').then(m => (reMod = m));
        await rePromise;
    }
    return reMod.inspectBinary(cwd, params, options);
}

const SKIP_DIRS = new Set([
    '.git', '.agents', 'node_modules', '.pnpm', 'target', 'build', 'dist', 'out', 'coverage',
    '.svelte-kit', '.next', '.nuxt', '.astro', '.turbo', '.gradle', '.idea', '.vscode',
    '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.ruff_cache',
    '.orca', '.orca-workspaces', 'archive', 'control', 'results', 'vendor', 'glimmer-local-backups',
]);

const CODE_EXTS = new Set([
    '.svelte', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
    '.rs', '.java', '.go', '.py', '.cs', '.css',
]);

const MC_SKILLS = new Set([
    'mc-bedrock-addon', 'mc-item-icon', 'mc-lang', 'mc-sound',
    'mob-add', 'neoforge-update', 'neoforge-verify', 'idea-vet', 'todo-add',
]);

const WEB_UI_SKILLS = new Set([
    'animate', 'animation-performance', 'animation-vocabulary', 'apple-design',
    'ask-sonner', 'avoid-ai-design', 'break-ui', 'choreograph', 'chrome-extensions',
    'design-taste-frontend', 'emil-design-eng', 'find-animation-opportunities',
    'fix-layout-shift', 'gestures', 'impeccable', 'improve-animations', 'interrupt-ui',
    'mobile-native', 'modern-web-guidance', 'remove-animations', 'serega-emotional',
    'serega-gentle', 'svelte-ui-craft', 'uikit-extractor',
]);

const SVELTE5_BUILTIN_DOCS = Object.freeze({
    '$props': [
        'Svelte 5 compiler rune: `let { a, b = 1, children, ...rest }: Props = $props();`',
        '- Никогда не импортируй `$props` из `"svelte"` — это встроенная директива компилятора.',
        '- Заменяет `export let` и `$$restProps` / `$$props` из Svelte 4.',
        '- Для уникального DOM ID компонента: `const uid = $props.id();` (только верхним уровнем).',
    ].join('\n'),
    '$props.id': [
        'Svelte 5.20+ compiler rune: `const uid = $props.id();`',
        '- Возвращает SSR-безопасный уникальный строковый ID экземпляра компонента.',
        '- Вызывай только как прямой инициализатор переменной верхнего уровня `<script>`, а суффиксы дописывай ниже: `const labelId = `${uid}-label`;`.',
    ].join('\n'),
    '$state': [
        'Svelte 5 compiler rune: `let count = $state(0);` / `let items = $state<Item[]>([]);`',
        '- Глубокий реактивный прокси для объектов и массивов; `$state.raw(val)` — реактивность только по переприсваиванию ссылки; `$state.snapshot(val)` — снятие прокси.',
        '- Не импортируется из `"svelte"`.',
    ].join('\n'),
    '$derived': [
        'Svelte 5 compiler rune: `const doubled = $derived(count * 2);`',
        '- Для многострочного расчёта используй `$derived.by(() => { ... return result; })`.',
        '- Заменяет `$: doubled = count * 2` из Svelte 4. Не вычисляй производное состояние через `$effect`!',
    ].join('\n'),
    '$derived.by': [
        'Svelte 5 compiler rune: `const summary = $derived.by(() => { ... return value; });`',
        '- Принимает функцию без аргументов и пересчитывает результат при изменении прочитанных реактивных зависимостей.',
    ].join('\n'),
    '$effect': [
        'Svelte 5 compiler rune: `$effect(() => { const sub = subscribe(); return () => sub.close(); });`',
        '- Только для синхронизации с внешним миром (DOM, canvas, таймеры, observers). Выполняется на клиенте после рендера.',
        '- `$effect.pre(() => ...)` выполняется до обновления DOM; `$effect.tracking()` проверяет активный контекст отслеживания.',
    ].join('\n'),
    '$bindable': [
        'Svelte 5 compiler rune: `let { value = $bindable("") }: { value?: string } = $props();`',
        '- Разрешает двустороннюю привязку `bind:value` со стороны родителя. Без `$bindable()` проп доступен только для чтения.',
    ].join('\n'),
    '$inspect': [
        'Svelte 5 dev-only rune: `$inspect(value)` или `$inspect(value).with((type, val) => ...)`',
        '- Работает только в dev-сборке и автоматически вырезается в production.',
    ].join('\n'),
    'snippet': [
        'Svelte 5 Snippets (замена `<slot>` из Svelte 4):',
        '- Тип пропа: `import type { Snippet } from "svelte";` (`children?: Snippet`, `row?: Snippet<[Item, number]>`).',
        '- Объявление: `{#snippet row(item, index)}...{/snippet}`.',
        '- Рендер в разметке: `{@render children?.()}` / `{@render row(item, i)}`.',
    ].join('\n'),
    '@render': [
        'Svelte 5 template tag: `{@render children?.()}` / `{@render header(title)}`',
        '- Рендерит `Snippet`-проп или локальный `{#snippet ...}`. Полностью заменяет `<slot />`.',
    ].join('\n'),
    '@attach': [
        'Svelte 5.29+ attachment directive: `<div {@attach myAttachment}>`',
        '- Тип: `import type { Attachment } from "svelte/attachments";` — `(element: Element) => void | (() => void)`.',
        '- Современная реактивная замена `use:action`: перезапускается при изменении реактивных значений, прочитанных при создании attachment.',
    ].join('\n'),
});

const stackCache = new Map();

function safeReadText(path, maxBytes = 262144) {
    let fd;
    try {
        // На Windows отдельный stat по пути перед каждым чтением повторяет открытие файла.
        fd = openSync(path, 'r');
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > maxBytes) return '';
        return readFileSync(fd, 'utf8').replace(/^\uFEFF/, '');
    } catch {
        return '';
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

function insideDir(root, candidate) {
    try {
        const rel = relative(resolve(root), resolve(root, candidate));
        return Boolean(rel) && !isAbsolute(rel) && !rel.startsWith('..' + sep) && rel !== '..';
    } catch {
        return false;
    }
}

function parsePropsFile(text) {
    const out = {};
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx > 0) out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
    }
    return out;
}

export function clearKnowledgeCache() {
    stackCache.clear();
    reMod?.clearReaCache();
}

export function detectProjectStack(cwd) {
    if (typeof cwd !== 'string' || !cwd) {
        return { recognized: false, labels: [] };
    }
    const key = resolve(cwd);
    const cached = stackCache.get(key);
    if (cached && Date.now() - cached.at < 30000) return cached.value;

    // На Windows обход корня один раз дешевле десятков отдельных stat по путям.
    let rootEntries;
    try { rootEntries = readdirSync(key, { withFileTypes: true }); }
    catch { rootEntries = []; }
    const normalize = name => process.platform === 'win32' ? name.toLowerCase() : name;
    const entries = new Set(rootEntries.map(entry => normalize(entry.name)));
    const has = name => entries.has(normalize(name.split('/', 1)[0])) && (!name.includes('/') || existsSync(join(key, name)));
    const read = (name, bytes) => has(name) ? safeReadText(join(key, name), bytes) : '';
    const pkgRaw = read('package.json');
    let pkg = null;
    if (pkgRaw) {
        try { pkg = JSON.parse(pkgRaw); } catch {}
    }
    const deps = {
        ...(pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
        ...(pkg?.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
        ...(pkg?.peerDependencies && typeof pkg.peerDependencies === 'object' ? pkg.peerDependencies : {}),
    };
    const hasDep = name => Object.hasOwn(deps, name);

    const skillsHub = has('manifest.json') && has('skills.ps1') && has('link.ps1');
    const designWorkspace = has('screens') && has('systems') && has('published.json') &&
        (has('schemes') || has('prototypes'));
    const svelte = has('svelte.config.js') || has('svelte.config.ts') || has('svelte.config.mjs') ||
        hasDep('svelte') || hasDep('@sveltejs/kit');
    const react = hasDep('react') || hasDep('next');
    const sonner = hasDep('sonner') || hasDep('svelte-sonner');
    const pocketbase = hasDep('pocketbase') || has('pb_migrations') || has('pb_hooks');
    const web = Boolean(svelte || react || pocketbase || has('index.html') || has('vite.config.ts') ||
        has('vite.config.js') || has('astro.config.mjs') || hasDep('vite') || hasDep('vue') || hasDep('astro'));
    const tsJs = Boolean(pkg || has('tsconfig.json') || has('jsconfig.json') || has('Glimmer.cmd'));

    const gradleProps = parsePropsFile(read('gradle.properties', 65536));
    const gradleBuild = read('build.gradle', 131072) || read('build.gradle.kts', 131072);
    const java = Boolean(gradleBuild || has('pom.xml') || has('gradlew') || has('gradlew.bat'));
    const minecraft = Boolean(
        gradleProps.neo_version || gradleProps.minecraft_version || gradleProps.mod_id ||
        /(?:neoforged|moddevgradle|fabric-loom| curseforge|modrinth)/i.test(gradleBuild),
    );

    const cargoToml = read('Cargo.toml', 131072);
    const rust = Boolean(cargoToml);
    const goMod = read('go.mod', 65536);
    const go = Boolean(goMod);
    const blenderScripts = has('scripts/blender') || has('tools/blender');
    const python = blenderScripts || has('pyproject.toml') || has('pytest.ini') || has('requirements.txt');

    const folderName = basename(key).toLowerCase();
    const sceneGuide = has('docs/agent/scene3d.md');
    const blender3d = Boolean(
        /murava/i.test(folderName) || /murava/i.test(cargoToml) ||
        hasDep('three') || hasDep('@threlte/core') || has('assets/models') ||
        blenderScripts || sceneGuide || has('src/lib/scene3d') ||
        // Учитываем пути проекта, а не любое упоминание Blender в общих правилах.
        /\b(?:(?:scripts|tools)[\\/]blender|docs[\\/]agent[\\/]scene3d\.md|src[\\/]lib[\\/]scene3d)\b/i
            .test(read('AGENTS.md')),
    );

    const binaryArtifacts = rootEntries.some(entry => entry.isFile() && isBinaryArtifactPath(entry.name));

    const labels = [];
    if (svelte) labels.push('Svelte 5');
    else if (react) labels.push('React');
    else if (web) labels.push('Web');
    if (tsJs) labels.push('TypeScript/Node.js');
    if (minecraft) {
        const ver = [gradleProps.minecraft_version && `MC ${gradleProps.minecraft_version}`,
            gradleProps.neo_version && `NeoForge ${gradleProps.neo_version}`].filter(Boolean).join(', ');
        labels.push(ver ? `Minecraft (${ver})` : 'Minecraft/NeoForge');
    } else if (java) labels.push('Java/Gradle');
    if (rust) labels.push('Rust');
    if (go) labels.push('Go');
    if (python) labels.push('Python');
    if (pocketbase) labels.push('PocketBase');
    if (blender3d) labels.push('3D/Blender');
    if (designWorkspace) labels.push('42s (экраны и дизайн-системы)');
    if (skillsHub) labels.push('Каталог навыков');

    const sourceRecognized = labels.length > 0;
    if (!sourceRecognized && binaryArtifacts) labels.push('Binary/RE');
    const recognized = Boolean(sourceRecognized || binaryArtifacts);
    const value = {
        recognized, skillsHub, designWorkspace, sceneGuide, svelte, react, sonner, web, tsJs,
        java, minecraft, rust, go, python, pocketbase, blender3d, binaryArtifacts,
        neoVersion: gradleProps.neo_version || '',
        mcVersion: gradleProps.minecraft_version || '',
        labels,
    };
    stackCache.set(key, { at: Date.now(), value });
    return value;
}

// В проекте со сценами оставляем в начале контекста общий навык Blender и все
// проектные инструкции. Узкие разделы нужны в ходе работы с соответствующей частью сцены.
export function skillCatalog(available, cwd) {
    const selected = filterSkillsForProject(available, cwd);
    if (!cwd || !selected.some(s => s.name === 'scenario-blender-expert')) return { skills: selected };
    const stack = detectProjectStack(cwd);
    if (!stack.blender3d || stack.skillsHub) return { skills: selected };
    const skills = selected.filter(s => !s.name.startsWith('scenario-blender-') || s.name === 'scenario-blender-expert' ||
        (s.filePath && insideDir(cwd, s.filePath)));
    return { skills, scenes: skills.length !== selected.length };
}

const sceneTopics = {
    'uv-baking': /\buv\b|разв[её]ртк|запек|\bbak(?:e|ing)\b/,
    'lighting-rendering': /освещени|поставь свет|рендер|фокусн\p{L}* расстоян|(?:свет|камер\p{L}*) (?:в |для )?сцен|\b(?:lighting|cycles|eevee|focal length|area light)\b/u,
    'hard-surface': /(?:объ[её]мн|3d).{0,22}икон|фаск|тв[её]рдотельн|хард[ -]?с[еу]рфейс|hard[ -]?surface|из квадов|\b(?:bevel|n-gons?|quads?)\b/,
    export: /(?:экспорт|выгруз).{0,32}(?:сцен|модел|меш|3[дd]|ассет)|\b(?:glb|gltf|fbx|export (?:a |the )?(?:scene|mesh|model))\b/,
    'geometry-nodes': /geometry[ -]?nodes|геометрическ\p{L}* (?:нод|узл)/u,
    'grease-pencil': /grease[ -]?pencil/,
    'texturing-shading': /текстурир|материал\p{L}* (?:сцен|модел)|шейдер\p{L}* (?:blender|материал)|\b(?:pbr|shading|texturing|bsdf|roughness|principled|shader nodes)\b/u,
    'previs-storyboard': /превиз|раскадровк|\b(?:previs|storyboard)\b/,
    retopology: /ретополог|\bretopo/,
    animation: /анимаци\p{L}* (?:сцен|модел|движен|персонаж)|ключев\p{L}* кадр|\b(?:keyframes?|animation)\b/u,
    blockout: /блок[ -]?аут|\bblockout\b/,
    rigging: /риггинг|скелет\p{L}* (?:модел|персонаж)|вес\p{L}* кост|\b(?:rig|rigging|armature)\b/u,
    sculpting: /скульпт|\bsculpt/,
    hair: /волос|прич[её]ск|шерст|\bhair\b/,
};

// Фразы о сохранении UV и запрете рендера не задают дополнительных действий.
function sceneActions(text) {
    return text
        .replace(/(?:не (?:запускай |делай |надо )?|без )рендер\p{L}*|\b(?:do not |don't |no )render(?:ing)?\b/gu, '')
        .replace(/(?:не (?:меняй|трогай)|сохрани|оставь|keep|preserve|without changing) (?:(?:текущ\p{L}*|исходн\p{L}*|the|existing) )?(?:uvs?(?:[ -]разв[её]ртк\p{L}*)?|разв[её]ртк\p{L}*)/gu, '')
        .replace(/\buvs? (?:сохрани|оставь|не (?:меняй|трогай)|unchanged)(?!\p{L})/gu, '');
}

// Тематические подсказки дополняют конкретное сообщение, а не постоянную часть запроса.
export function requestedSkills(skills, prompt, scenes = false) {
    if (typeof prompt !== 'string' || !prompt) return [];
    const text = prompt.toLowerCase();
    const names = new Set(text.match(/[a-z\d]+(?:[-_][a-z\d]+)*/g));
    const includes = (...terms) => terms.some(t => names.has(t));
    const blender = includes('blender', 'bpy', 'glb', 'gltf') || /\.blend\b|блендер|(?:3d|3д)[ -]?(?:сцен|модел|фон|ассет)/.test(text);
    const minecraft = includes('minecraft', 'neoforge', 'forge', 'moddevgradle') || /майнкрафт|неофордж/.test(text);
    const svelte = includes('svelte', 'sveltekit');
    const web = svelte || includes('react', 'css', 'html', 'ui') || /интерфейс|в[её]рстк|дизайн-систем/.test(text);
    const topics = new Set();
    if (blender || scenes) {
        const work = sceneActions(text);
        for (const [suffix, rule] of Object.entries(sceneTopics)) {
            if (rule.test(work)) topics.add('scenario-blender-' + suffix);
        }
        if (blender && /камер|объектив|источник\p{L}* свет|\b(?:camera|render|rendering)\b/u.test(work)) {
            topics.add('scenario-blender-lighting-rendering');
        }
        if (blender && /экспорт|\bexport\b/.test(work)) topics.add('scenario-blender-export');
        if (/карт\p{L}* нормал|\bnormal map\b/u.test(work) && !/запек|\bbak(?:e|ing)\b/.test(work)) {
            topics.add('scenario-blender-texturing-shading');
        }
    }
    return skills.filter(({ name }) => names.has(name) ||
        // В проекте со сценами общий навык остаётся в основном каталоге.
        (topics.size ? topics.has(name) : !scenes && blender && name.startsWith('scenario-blender-')) ||
        (minecraft && MC_SKILLS.has(name)) ||
        (web && ['impeccable', 'avoid-ai-design', 'modern-web-guidance'].includes(name)) ||
        (name === 'svelte-ui-craft' && svelte));
}

export function filterSkillsForProject(skills, cwd, prompt = '') {
    if (!Array.isArray(skills) || typeof cwd !== 'string' || !cwd) return skills;
    const stack = detectProjectStack(cwd);
    if (!stack.recognized || stack.skillsHub) return skills;
    const root = resolve(cwd);
    const requested = prompt && new Set(requestedSkills(skills.filter(s => typeof s?.name === 'string'), prompt));

    return skills.filter(skill => {
        if (!skill || typeof skill.name !== 'string') return false;
        if (requested && requested.has(skill)) return true;
        const name = skill.name;
        const filePath = typeof skill.filePath === 'string' ? skill.filePath : '';
        // Локальные навыки текущего репозитория (.agents/skills, .agents/hub-skills) всегда сохраняем.
        if (filePath && insideDir(root, filePath)) return true;

        if (MC_SKILLS.has(name)) return stack.minecraft || stack.java;
        if (name.startsWith('scenario-blender-') && name !== 'scenario-blender-expert') {
            return stack.blender3d;
        }
        if (name === 'ask-sonner') return stack.sonner || stack.react;
        if (name === 'pocketbase') return stack.pocketbase || stack.go || stack.web || stack.svelte;
        if (WEB_UI_SKILLS.has(name)) return stack.web || stack.tsJs ||
            (stack.designWorkspace && !['svelte-ui-craft', 'chrome-extensions', 'modern-web-guidance'].includes(name));
        return true;
    });
}

export function projectBrief(cwd, checks = []) {
    if (typeof cwd !== 'string' || !cwd) return '';
    const stack = detectProjectStack(cwd);
    if (!stack.recognized && !checks.length) return '';
    const lines = [];
    const header = [];
    if (stack.labels.length) header.push('Стек репозитория: ' + stack.labels.join(', ') + '.');
    if (checks.length) header.push('Штатные проверки: ' + checks.join(', ') + '.');
    if (header.length) lines.push(header.join(' '));
    if (stack.sceneGuide) lines.push('Для работы с 3D-сценами сначала прочти docs/agent/scene3d.md.');
    if (process.platform === 'win32') {
        lines.push('В Windows PowerShell 5.1 не используй `&&` — запускай команды проверки отдельно без пайпов (`|`) и перенаправления (`>`), чтобы подтвердить код выхода.');
    }
    return lines.join('\n');
}

export function jitHintForFile(cwd, targetPath, seenHints) {
    if (typeof cwd !== 'string' || !cwd || typeof targetPath !== 'string' || !targetPath || !(seenHints instanceof Set)) {
        return '';
    }
    const ext = extname(targetPath).toLowerCase();
    const stack = detectProjectStack(cwd);

    if (ext === '.svelte' && !seenHints.has('svelte5')) {
        seenHints.add('svelte5');
        return [
            '[glimmer-local · памятка Svelte 5 (svelte-ui-craft):',
            '- Только руны (`$props`, `$state`, `$derived`, `$bindable`, `$effect`, `$props.id`) — никогда не импортируй их из `"svelte"`; без `export let`, `$:`, `on:event`, `<slot>` и `createEventDispatcher`.',
            '- Цвета в OKLCH / токенах проекта (без Tailwind), числа с `tabular-nums`, анимации только `transform`/`opacity`/`clip-path` с `@media (prefers-reduced-motion: reduce)` и без `transition: all`.',
            '- Спорные сигнатуры сверяй через MCP `svelte` или `api_lookup`; вёрстку экранов проверяй через `shot-ui.mjs` и чтение PNG.]',
        ].join('\n');
    }

    if (ext === '.java' && stack.minecraft && !seenHints.has('neoforge')) {
        seenHints.add('neoforge');
        const ver = [stack.mcVersion && `MC ${stack.mcVersion}`, stack.neoVersion && `NeoForge ${stack.neoVersion}`].filter(Boolean).join(' / ');
        return [
            `[glimmer-local · памятка NeoForge${ver ? ' (' + ver + ')' : ''}:`,
            '- Не пиши сигнатуры событий, регистраций, Data Components и классов MC по памяти — вызывай `api_lookup` (читает локальные `minecraft-patched-*-sources.jar` и `neoforge-*-sources.jar`) или навык `neoforge-verify`.',
            '- В линейке 26.x: `Identifier` вместо `ResourceLocation`, `ResourceKey.identifier()`, `EntityTypes.<MOB>`, `GuiGraphicsExtractor`, `level.isClientSide()`, `DataComponents.COOKING_FUEL` вместо `FuelValues`.]',
        ].join('\n');
    }

    if (ext === '.rs' && stack.rust && !seenHints.has('rust')) {
        seenHints.add('rust');
        return [
            '[glimmer-local · памятка Rust:',
            '- Точные сигнатуры структур, трейтов и методов установленных крейтов сверяй через `api_lookup` (по версиям из `Cargo.lock`), а изменения проверяй прицельным `cargo check` / `cargo test`.]',
        ].join('\n');
    }

    if (isBinaryArtifactPath(targetPath) && !seenHints.has('binary-re')) {
        seenHints.add('binary-re');
        return [
            '[glimmer-local · памятка по бинарным артефактам и реверсу (REA):',
            '- Не читай сырые бинарники через `read` и не выводи длинные hex-дампы в контекст — вызывай `binary_inspect` (`overview`, `symbols`, `decompile`, `disasm`, `strings`, `xrefs`).',
            '- Начинай с `binary_inspect` (`action: "overview"`), затем запрашивай конкретные функции по имени или адресу `0x...` в `target`; для узких операций доступен CLI `rea <команда> --format json` (навык `reverse-engineer-anything`).]',
        ].join('\n');
    }

    return '';
}

function lineNumberAt(text, index) {
    let line = 1;
    for (let i = 0; i < index; i++) {
        if (text.charCodeAt(i) === 10) line++;
    }
    return line;
}

function isRuleIgnored(lines, lineNum, ruleId) {
    const current = lines[lineNum - 1] ?? '';
    const prev = lines[lineNum - 2] ?? '';
    const re = new RegExp(`ui-craft-ignore:\\s*[^\\n*]*\\b${ruleId}\\b`);
    return re.test(current) || re.test(prev);
}

function extractTagBlocks(source, tag) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    const blocks = [];
    for (const match of source.matchAll(re)) {
        const openEnd = match[0].indexOf('>') + 1;
        blocks.push({ content: match[1], offset: match.index + openEnd });
    }
    return blocks;
}

function lintSvelteOrCss(raw, ext, checkCssOnly) {
    const lines = raw.split('\n');
    const errors = [];
    const push = (rule, offset, msg) => {
        const line = lineNumberAt(raw, offset);
        if (isRuleIgnored(lines, line, rule)) return;
        errors.push(`строка ${line} [${rule}]: ${msg}`);
    };

    if (ext === '.svelte') {
        for (const block of extractTagBlocks(raw, 'script')) {
            for (const m of block.content.matchAll(/import\s*\{[^}]*\$(?:props|state|derived|effect|bindable|inspect)\b[^}]*\}\s*from\s*['"]svelte['"]/g)) {
                push('svelte5-rune-import', block.offset + m.index, 'руны — директивы компилятора, убери их из import "svelte"');
            }
            for (const m of block.content.matchAll(/(?:^|\n)\s*export\s+let\s+/g)) {
                push('svelte4-export-let', block.offset + m.index, 'замени export let на $props()');
            }
            for (const m of block.content.matchAll(/(?:^|\n)\s*\$:\s+/g)) {
                push('svelte4-reactive-label', block.offset + m.index, 'замени $: на $derived() или $effect()');
            }
            for (const m of block.content.matchAll(/\bcreateEventDispatcher\b/g)) {
                push('svelte4-dispatcher', block.offset + m.index, 'передавай коллбэки через $props() вместо createEventDispatcher');
            }
            for (const m of block.content.matchAll(/\$props\.id\(\)\s*[+]/g)) {
                push('svelte5-props-id-expr', block.offset + m.index, '$props.id() вызывай отдельным инициализатором верхнего уровня');
            }
        }
        const markup = raw
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, m => m.replace(/[^\n]/g, ' '))
            .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, m => m.replace(/[^\n]/g, ' '));
        for (const m of markup.matchAll(/\son:[a-z]+\s*=/gi)) {
            push('svelte4-event-directive', m.index, 'используй DOM-атрибут (onclick и т. п.) вместо on:event');
        }
        for (const m of markup.matchAll(/<slot\b/gi)) {
            push('svelte4-slot', m.index, 'используй Snippet и {@render ...} вместо <slot>');
        }
        for (const m of markup.matchAll(/<(div|span|li)\b[^>]*\bonclick\s*=/gi)) {
            if (!/\brole\s*=/i.test(m[0])) {
                push('a11y-clickable-non-button', m.index, 'кликабельный <div/span/li> без role — замени на <button type="button">');
            }
        }
        for (const m of markup.matchAll(/<img\b[^>]*>/gi)) {
            if (!/\balt\s*=/i.test(m[0])) {
                push('a11y-img-alt', m.index, 'у <img> отсутствует атрибут alt');
            }
        }
    }

    if (ext === '.svelte' || checkCssOnly) {
        const chunks = ext === '.svelte' ? extractTagBlocks(raw, 'style') : [{ content: raw, offset: 0 }];
        for (const chunk of chunks) {
            const css = chunk.content.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '));
            for (const m of css.matchAll(/\btransition\s*:\s*all\b/gi)) {
                push('css-transition-all', chunk.offset + m.index, 'замени transition: all на явный список композитных свойств');
            }
            for (const m of css.matchAll(/\btransition(?:-property)?\s*:[^;{}]*\b(width|height|top|left|right|bottom|margin|padding)\b/gi)) {
                push('css-layout-transition', chunk.offset + m.index, `анимация layout-свойства "${m[1]}" — используй transform / clip-path`);
            }
            for (const m of css.matchAll(/outline\s*:\s*(?:none|0)\b/gi)) {
                if (!/:focus-visible\b/.test(css)) {
                    push('a11y-outline-none', chunk.offset + m.index, 'outline: none без альтернативного стиля :focus-visible');
                }
            }
        }
    }

    return errors;
}

const PLACEHOLDER_CUT_RE = /^[ \t]*(?:\/\/|#|\/\*+|<!--)[ \t]*(?:\.{3}|…)[ \t]*(?:existing code|rest of (?:the )?(?:file|code|implementation|class|component)|remaining code|unchanged|остальн(?:ой|ая) (?:код|часть)|код без изменений|пропущено)/imu;
const MERGE_MARKER_RE = /^(?:<{7} |={7}\r?$|>{7} )/m;

export function quickLintFile(cwd, targetPath, priorText = '') {
    if (typeof cwd !== 'string' || !cwd || typeof targetPath !== 'string' || !targetPath) return '';
    if (!insideDir(cwd, targetPath)) return '';
    const fullPath = resolve(cwd, targetPath);
    const raw = safeReadText(fullPath, 524288);
    if (!raw) return '';

    const ext = extname(fullPath).toLowerCase();
    const base = basename(fullPath).toLowerCase();
    const rel = relative(cwd, fullPath).replaceAll('\\', '/');
    const issues = [];

    if (CODE_EXTS.has(ext) || ext === '.html') {
        const cutMatch = PLACEHOLDER_CUT_RE.exec(raw);
        if (cutMatch && (!priorText || !PLACEHOLDER_CUT_RE.test(priorText))) {
            issues.push(`строка ${lineNumberAt(raw, cutMatch.index)}: обнаружен комментарий-заглушка вместо реального кода («${cutMatch[0].trim().slice(0, 60)}») — восстанови вырезанный участок полностью`);
        }
        const mergeMatch = MERGE_MARKER_RE.exec(raw);
        if (mergeMatch && (!priorText || !MERGE_MARKER_RE.test(priorText))) {
            issues.push(`строка ${lineNumberAt(raw, mergeMatch.index)}: в файле остались маркеры конфликта Git (<<<<<<< / ======= / >>>>>>>)`);
        }
    }

    if (ext === '.svelte' || ((ext === '.css' || ext === '.scss') && detectProjectStack(cwd).svelte)) {
        issues.push(...lintSvelteOrCss(raw, ext, ext !== '.svelte'));
    } else if (['.mjs', '.cjs', '.js'].includes(ext)) {
        try {
            execFileSync(process.execPath, ['--check', fullPath], {
                timeout: 1200, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (e) {
            const stderr = String(e?.stderr ?? '').trim();
            if (stderr) {
                const compact = stderr.split(/\r?\n/).slice(0, 4).join(' | ');
                issues.push(`синтаксическая ошибка Node.js: ${compact}`);
            }
        }
    } else if (ext === '.json' && !/^(?:tsconfig|jsconfig)(?:\..+)?\.json$/i.test(base) && !rel.startsWith('.vscode/')) {
        try {
            JSON.parse(raw);
        } catch (e) {
            issues.push(`невалидный JSON: ${e.message}`);
        }
    }

    if (!issues.length) return '';
    const shown = issues.slice(0, 6);
    const suffix = issues.length > 6 ? `\n- … и ещё ${issues.length - 6}` : '';
    return `[glimmer-local · быстрая проверка ${rel}: исправь до завершения задачи]\n- ${shown.join('\n- ')}${suffix}`;
}

const ANSI_RE = /\x1B\[[0-9;]*[A-Za-z]/g;
const PROGRESS_NOISE_RE = /^(?:\s*(?:Downloading|Downloaded|Compiling|Checking|Resolving|Fetching|Unpacking)\s+\S+.*|\s*\d+%\s*\[.*\]\s*|\s*\{"rea_progress"\s*:.*|\s*INFO\s+ANALYZING\b.*)$/i;
const ERROR_SIGNAL_RE = /\b(?:error(?:\[\w+\]|[ \t]+(?:[a-z]+\d+|report))?\s*:|ERR!|FAIL(?:ED|URE)?\b|(?:[A-Za-z]+)?Exception\b|panic(?:ked)?\b|cannot find symbol\b|not ok\b|AssertionError\b|SyntaxError\b|TypeError\b|ReferenceError\b|undefined reference\b|provider_timeout\b|resource_constraint\b|configuration_invalid\b|cleanup_incomplete\b|Unable to (?:lock|open|import|decompile)\b)|"code"\s*:\s*"(?:invalid_request|provider_\w+|resource_constraint|configuration_invalid|target_\w+|analysis_\w+|unsupported_\w+|cleanup_incomplete)"/i;
const HEX_DUMP_NOISE_RE = /(?:\b[0-9a-f]{2}[ \t]+){8,}/i;
const RE_SIGNAL_RE = /(?:"evidence_id"\s*:\s*"ev_[0-9a-f]+"|"procedure"\s*:\s*\{|"exports"\s*:\s*\[|"address"\s*:\s*"0x[0-9a-f]+"|(?:^|[\s"[(])0x[0-9a-f]{4,16}\b(?:\s*[:<>]|\s+[A-Za-z_][\w.@$]*)|\bFUN_[0-9a-f]{4,16}\b)/i;

function diagnosticExcerpt(line, at, budget) {
    if (line.length <= budget) return line;
    // У длинного пути оставляем имя файла и позицию перед самим сообщением.
    const start = Math.max(0, at - Math.floor(budget * 0.4));
    const prefix = start ? '…' : '';
    const excerpt = prefix + line.slice(start);
    return excerpt.length <= budget ? excerpt : excerpt.slice(0, budget - 1) + '…';
}

export function compactCommandOutput(text, limit = 16384) {
    if (typeof text !== 'string' || text.length <= limit) return text;
    if (limit <= 0) return '';
    const clean = text.replace(ANSI_RE, '');
    const lines = clean.split(/\r?\n/);
    const filtered = [];
    let skippedNoise = 0;
    for (const line of lines) {
        if (PROGRESS_NOISE_RE.test(line) && !ERROR_SIGNAL_RE.test(line)) {
            skippedNoise++;
            continue;
        }
        filtered.push(line);
    }
    const joined = filtered.join('\n');
    if (joined.length <= limit) {
        const note = `[glimmer-local: скрыто ${skippedNoise} строк прогресса загрузки/сборки]\n`;
        return skippedNoise && note.length + joined.length <= limit ? note + joined : joined;
    }
    // Ищем диагностику в целых строках. Разрез внутри пути или кода ошибки
    // не должен лишить модель причины сбоя.
    const middleBudget = Math.min(limit, Math.max(256, Math.floor(limit * 0.3)));
    const headLen = Math.floor((limit - middleBudget) * 0.4);
    const tailLen = limit - middleBudget - headLen;
    const errHeader = limit > 256 ? '\n[… ключевые ошибки из середины вывода …]\n' : '';
    const reHeader = limit > 256 ? '\n[… ключевые адреса и символы из середины вывода …]\n' : '';
    const footer = limit > 256 ? '\n[…]\n' : '';
    const maxHeaderLen = Math.max(errHeader.length, reHeader.length);
    let available = middleBudget - maxHeaderLen - footer.length;
    const highlights = [];
    const seen = new Set();
    let hasErrorHighlights = false;

    const collectPass = (signalRe, isErrorPass) => {
        let offset = 0;
        const globalRe = new RegExp(signalRe.source, 'gi');
        for (const line of filtered) {
            if (offset >= joined.length - tailLen || available <= 0 || highlights.length >= 28) break;
            const lineStart = offset;
            offset += line.length + 1;
            if (offset <= headLen) continue;

            // Если одна JSON-строка (например, rea --format json) длиннее всего лимита,
            // вынимаем совпадения прямо из вырезанной середины этой строки.
            if (line.length > limit) {
                const subStart = Math.max(0, headLen - lineStart);
                const subEnd = Math.min(line.length, Math.max(subStart, joined.length - tailLen - lineStart));
                const midSlice = line.slice(subStart, subEnd);
                globalRe.lastIndex = 0;
                for (const m of midSlice.matchAll(globalRe)) {
                    if (available <= 0 || highlights.length >= 28 || (highlights.length && available < 64)) break;
                    const snippet = diagnosticExcerpt(midSlice, m.index, Math.min(320, available));
                    if (seen.has(snippet)) continue;
                    seen.add(snippet);
                    highlights.push(snippet);
                    if (isErrorPass) hasErrorHighlights = true;
                    available -= snippet.length + 1;
                }
                continue;
            }

            const trimmed = line.trim();
            if (!isErrorPass && HEX_DUMP_NOISE_RE.test(trimmed)) continue;
            const at = trimmed.search(signalRe);
            if (at < 0 || seen.has(trimmed)) continue;
            if (highlights.length && available < 64) break;
            seen.add(trimmed);
            const excerpt = diagnosticExcerpt(trimmed, at, Math.min(1024, available));
            highlights.push(excerpt);
            if (isErrorPass) hasErrorHighlights = true;
            available -= excerpt.length + 1;
        }
    };

    collectPass(ERROR_SIGNAL_RE, true);
    if (available >= 64 && highlights.length < 28) {
        collectPass(RE_SIGNAL_RE, false);
    }

    const header = hasErrorHighlights ? errHeader : reHeader;
    const middle = highlights.length ? header + highlights.join('\n') + footer : (limit > 32 ? '\n[…]\n' : '…');
    const left = limit - middle.length;
    const head = Math.floor(left * 0.4);
    return joined.slice(0, head) + middle + joined.slice(joined.length - (left - head));
}

// ─── Карта репозитория (repo_map) ─────────────────────────────────────────────

function filePriority(relPath) {
    const lower = relPath.toLowerCase();
    let score = 100;
    if (/(?:^|\/)(?:test|tests|__tests__|spec|fixtures?|bench|examples?|demos?)\//i.test(lower) ||
        /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(lower)) score -= 45;
    if (lower.startsWith('tools/') && !lower.includes('glimmer-5070ti')) score -= 25;
    if (/(?:^|\/)(?:index|main|app|mod|lib|server|router|types|schema|store|profiles|task|context|checks|knowledge|control|orca)\.[a-z]+$/i.test(lower)) score += 25;
    if (lower.startsWith('src/lib/') || lower.startsWith('src/main/java/') || lower.startsWith('crates/') ||
        lower.startsWith('local/desktop/') || lower.startsWith('llama.cpp/tools/glimmer-5070ti/')) score += 30;
    else if (lower.startsWith('src/')) score += 15;
    const normalizedDepth = lower.startsWith('src/main/java/')
        ? Math.max(1, relPath.split('/').length - 5)
        : relPath.split('/').length;
    score -= Math.min(25, normalizedDepth * 3);
    return score;
}

function extractSymbolsFromFile(raw, ext) {
    const out = [];
    const lines = raw.split(/\r?\n/);
    const add = (kind, name, lineNo, extra = '') => {
        if (!name || out.length >= 24) return;
        const label = extra ? `${kind} ${name}${extra} (L${lineNo})` : `${kind} ${name} (L${lineNo})`;
        if (!out.includes(label)) out.push(label);
    };

    if (ext === '.svelte') {
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const propsMatch = /let\s*\{([^}]+)\}\s*(?::\s*([A-Za-z0-9_<>]+))?\s*=\s*\$props\s*\(/.exec(line);
            if (propsMatch) {
                const keys = propsMatch[1].split(',').map(s => s.split(/[=:]/)[0].trim()).filter(Boolean).slice(0, 8);
                add('$props', `{ ${keys.join(', ')} }`, i + 1, propsMatch[2] ? `: ${propsMatch[2]}` : '');
            }
            const expFn = /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line);
            if (expFn) add('fn', expFn[1], i + 1);
            const expType = /^\s*export\s+(interface|type)\s+([A-Za-z_$][\w$]*)/.exec(line);
            if (expType) add(expType[1], expType[2], i + 1);
            const snippet = /\{#snippet\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/.exec(line);
            if (snippet) add('snippet', snippet[1], i + 1, `(${snippet[2].trim()})`);
        }
        return out;
    }

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
            const m = /^\s*export\s+(?:default\s+)?(?:(async\s+function|function|class|interface|type|enum|const)\s+)([A-Za-z_$][\w$]*)/.exec(line);
            if (m) add(m[1].replace('async function', 'async fn').replace('function', 'fn'), m[2], i + 1);
        } else if (ext === '.rs') {
            const m = /^\s*pub(?:\([^)]+\))?\s+(?:async\s+)?(mod|struct|enum|trait|type|fn|const)\s+([A-Za-z_]\w*)/.exec(line);
            if (m) add(m[1], m[2], i + 1);
        } else if (ext === '.java') {
            const cls = /^\s*(?:public|protected)\s+(?:static\s+)?(?:final\s+|abstract\s+)?(class|interface|enum|record)\s+([A-Za-z_]\w*)/.exec(line);
            if (cls) add(cls[1], cls[2], i + 1);
            else {
                const fn = /^\s*public\s+(?:static\s+)?(?:final\s+)?(?:<[^>]+>\s+)?([A-Za-z_][\w<>[\], ?]*)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/.exec(line);
                if (fn && !['if', 'for', 'while', 'switch', 'catch'].includes(fn[2])) add('method', fn[2], i + 1);
            }
        } else if (ext === '.go') {
            const tp = /^\s*type\s+([A-Z]\w*)\s+(struct|interface)\b/.exec(line);
            if (tp) add(tp[2], tp[1], i + 1);
            const fn = /^\s*func\s+(?:\([^)]+\)\s*)?([A-Z]\w*)\s*\(/.exec(line);
            if (fn) add('func', fn[1], i + 1);
        } else if (ext === '.py') {
            const m = /^(class|def|async def)\s+([A-Za-z_]\w*)/.exec(line);
            if (m && !m[2].startsWith('_')) add(m[1] === 'class' ? 'class' : 'def', m[2], i + 1);
        } else if (ext === '.cs') {
            const m = /^\s*(?:public|internal)\s+(?:static\s+|sealed\s+|partial\s+|abstract\s+)*(class|struct|interface|enum)\s+([A-Za-z_]\w*)/.exec(line);
            if (m) add(m[1], m[2], i + 1);
        }
    }
    return out;
}

function walkCodeFiles(baseDir, rootDir, out, cap = 1500) {
    if (out.length >= cap) return;
    let entries;
    try { entries = readdirSync(baseDir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
        if (out.length >= cap) break;
        const name = entry.name;
        if (name.startsWith('.')) continue;
        if (SKIP_DIRS.has(name) || /^build-/i.test(name) || /^fixture-/i.test(name)) continue;
        const full = join(baseDir, name);
        if (entry.isDirectory()) {
            // В форке llama.cpp индексируем только tools/glimmer-5070ti, если не запросили подкаталог явно.
            if (name === 'llama.cpp' && baseDir === rootDir && existsSync(join(full, 'tools', 'glimmer-5070ti'))) {
                walkCodeFiles(join(full, 'tools', 'glimmer-5070ti'), rootDir, out, cap);
                continue;
            }
            if (name === 'basalt' && basename(baseDir) === 'local' && dirname(baseDir) === rootDir) continue;
            walkCodeFiles(full, rootDir, out, cap);
        } else if (entry.isFile()) {
            const ext = extname(name).toLowerCase();
            if (!CODE_EXTS.has(ext) || ext === '.css') continue;
            out.push(full);
        }
    }
}

export function buildRepoMap(cwd, { path: subPath = '', query = '', maxFiles = 60 } = {}) {
    if (typeof cwd !== 'string' || !cwd) throw Error('Не задан рабочий каталог проекта.');
    const root = resolve(cwd);
    const target = subPath ? resolve(root, subPath) : root;
    if (target !== root && !insideDir(root, target)) {
        throw Error('Путь выходит за пределы репозитория: ' + subPath);
    }
    const limit = Math.max(5, Math.min(150, Number.isInteger(maxFiles) ? maxFiles : 60));
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';

    const files = [];
    let st;
    try { st = statSync(target); } catch {
        return `Путь не найден: ${subPath || '.'}`;
    }
    if (st.isFile()) files.push(target);
    else walkCodeFiles(target, root, files);

    const items = [];
    for (const full of files) {
        const rel = relative(root, full).replaceAll('\\', '/');
        const ext = extname(full).toLowerCase();
        const raw = safeReadText(full, 393216);
        const symbols = raw ? extractSymbolsFromFile(raw, ext) : [];
        if (needle) {
            const pathHit = rel.toLowerCase().includes(needle);
            const matchedSymbols = symbols.filter(s => s.toLowerCase().includes(needle));
            if (!pathHit && !matchedSymbols.length) continue;
            items.push({ rel, symbols: pathHit ? symbols : matchedSymbols, score: filePriority(rel) + (pathHit ? 30 : 15) });
        } else {
            items.push({ rel, symbols, score: filePriority(rel) + Math.min(12, symbols.length * 2) });
        }
    }

    items.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
    const selected = items.slice(0, limit);
    const stack = detectProjectStack(root);
    const header = [
        `Карта репозитория (${selected.length} из ${items.length} кодовых файлов${needle ? `, фильтр «${query.trim()}»` : ''})`,
        ...(stack.labels.length ? [`Стек: ${stack.labels.join(', ')}`] : []),
    ];
    if (!selected.length) return header.join('\n') + '\nСовпадений не найдено.';

    const lines = [...header, ''];
    let chars = lines.join('\n').length;
    for (const item of selected) {
        const symText = item.symbols.length ? ' — ' + item.symbols.join(', ') : '';
        const row = `${item.rel}${symText}`;
        if (chars + row.length > 10000) {
            lines.push(`… показаны первые ${lines.length - header.length - 1} файлов (сузь запрос через path или query)`);
            break;
        }
        lines.push(row);
        chars += row.length + 1;
    }
    return lines.join('\n');
}

// ─── Локальный резолвер API и сигнатур (api_lookup) ──────────────────────────

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractDeclarationSnippet(raw, symbol, ext, maxLines = 30, publicOnly = false) {
    if (symbol.includes('::') && ext !== '.rs') return [];
    if (ext === '.java' && symbol.includes('.')) {
        const pkg = /^\s*package\s+([\w$.]+)\s*;/m.exec(raw)?.[1];
        if (pkg && symbol.startsWith(pkg + '.')) symbol = symbol.slice(pkg.length + 1);
    }
    const path = symbol.split(/::|\./);
    const owner = path.at(-2);
    if (path.length > 2 || (owner && !raw.includes(owner))) return [];
    const name = escapeRegExp(path.at(-1)) + '(?![\\w$])';
    const scope = owner ? escapeRegExp(owner) : '';
    // Вызов render(...) и поле объекта render: ... сами по себе не объявления API.
    let pattern;
    if (ext === '.rs') {
        const visibility = publicOnly ? 'pub\\s+' : '(?:pub(?:\\([^)]+\\))?\\s+)?';
        pattern = `${visibility}(?:async\\s+|unsafe\\s+|const\\s+)*(?:struct|enum|trait|type|fn|const|mod|static)\\s+${name}`;
    } else if (ext === '.py') {
        pattern = `(?:async\\s+)?(?:def|class)\\s+${name}`;
    } else if (ext === '.go') {
        pattern = owner ? `func\\s+\\((?:\\w+\\s+)?\\*?${scope}(?:\\[[^\\]]+\\])?\\)\\s+${name}`
            : `(?:func\\s+(?:\\([^)]+\\)\\s*)?|(?:type|const|var)\\s+)${name}`;
    } else if (ext === '.java' || ext === '.cs') {
        pattern = `(?:(?:public|private|protected|internal)\\s+(?:(?:static|final|abstract|partial|async|sealed|readonly|override)\\s+)*[\\w$.<>?,\\[\\]]+|class|interface|enum|record|struct)\\s+${name}`;
    } else {
        pattern = owner ? `(?:(?:public|private|protected|readonly|static|async|get|set|export|function|declare|const)\\s+)*${name}\\??\\s*[:(<]`
            : `(?:(?:export|declare|default|abstract|async)\\s+)*(?:interface|type|class|enum|function|const|namespace)\\s+${name}`;
    }
    const declaration = new RegExp(`^\\s*${pattern}`);
    // Имя перед точкой или :: обязательно сверяем с контейнером. За его пределами
    // одноимённый метод другого класса не считается совпадением.
    const container = owner && ext !== '.go'
        ? new RegExp(`^\\s*(?:(?:export|declare|default|public|private|protected|internal|static|final|abstract)\\s+)*(?:class|enum|interface|namespace|type|record|struct|impl(?:<[^>]*>)?)\\s+${scope}(?![\\w$])[^{};]*${ext === '.py' ? ':' : '\\{'}`)
        : null;
    let depth = 0;
    let indent = 0;
    let comment = false;
    let exported = false;
    const lines = raw.split(/\r?\n/);
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        // В JSDoc встречаются и примеры вызовов, и фигурные скобки вокруг URL.
        if (ext !== '.py' && (comment || /^\s*\/\*/.test(line))) {
            const end = line.indexOf('*/');
            comment = end < 0;
            if (comment) continue;
            line = line.slice(end + 2);
        }
        if (container) {
            const spaces = line.search(/\S/);
            if (spaces < 0) continue;
            if (ext === '.py' && spaces <= indent) depth = 0;
            if (!depth) {
                const open = container.exec(line);
                if (!open) continue;
                indent = spaces;
                exported = /^\s*export\b/.test(line);
                line = line.slice(open[0].length);
                depth = 1;
            }
            const direct = depth === 1;
            if (ext !== '.py') {
                for (const c of line.replace(/\/\/.*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '')) {
                    if (c === '{') depth++;
                    else if (c === '}' && --depth === 0) break;
                }
            }
            if (!direct) continue;
        }
        if (!declaration.test(line)) continue;
        let start = i;
        while (start > 0 && /^\s*(?:\/\*\*|\*|\/\/\/|\/\/|#|@\[|#\[)/.test(lines[start - 1]) && i - start < 6) start--;
        hits.push({ line: i + 1, exported: exported || /^\s*export\b/.test(line),
            snippet: lines.slice(start, i + maxLines).join('\n').trimEnd() });
        if (hits.length >= 3) break;
    }
    return hits.sort((a, b) => Number(b.exported) - Number(a.exported));
}

// Одно явно названное поле или метод в поручении позволяет сузить выдачу по классу.
// Уточнение метода сохраняет владельца. Для нескольких имён остаётся обзор класса.
export function requestedField(text = '') {
    const names = new Set(text.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g));
    if (names.size) return names.size === 1 ? names.values().next().value : '';
    const methods = new Set(text.match(/(?<![\w$])[A-Z][\w$]*\.(?!java\b)[a-z_$][\w$]*(?![\w$]|\.[\w$])/g));
    return methods.size === 1 ? methods.values().next().value : '';
}

// Модель может передать метод в symbol, в query или оставить его в вопросе.
// Сначала ищем точное имя внутри типа. Выдержка с начала большого класса
// часто заканчивается задолго до нужного метода.
function localDeclarations(raw, symbol, ext, query, hint) {
    if (ext === '.java' && (query.trim() || hint)) {
        const type = symbol.split('.').at(-1);
        const filter = (query.trim() || hint).replace(/\(\s*\)$/, '');
        const member = filter.split('.').at(-1);
        if (/^[A-Z_$]/.test(type) && /^[\w$]+$/.test(member) &&
                [member, type + '.' + member, symbol + '.' + member].includes(filter)) {
            const matches = extractDeclarationSnippet(raw, symbol + '.' + member, ext, 26);
            if (matches.length) return matches;
        }
    }
    return extractDeclarationSnippet(raw, symbol, ext, 26);
}

function summarizeJavaSource(raw, query = '', hint = '') {
    const lines = raw.split(/\r?\n/);
    const header = /^(?:@\w+(?:\([^)]*\))?\s+)*(?:public|protected)\s+/;
    const field = /^\s*(?:public|protected)\s+(?:(?:final|static|volatile|transient)\s+)*([\w$.]+(?:<[^;={}]+>)?(?:\[\])?)\s+([\w$]+)\s*(?:=|;)/;
    const exact = query.trim() || hint;
    const found = exact ? lines.findIndex(line => field.exec(line)?.[2] === exact) : -1;
    const needle = query.trim().toLowerCase();
    const keep = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('import ')) continue;
        if (trimmed.startsWith('package ')) {
            keep.push(trimmed);
            continue;
        }
        const isHeader = header.test(trimmed);
        const isType = isHeader && /\b(?:class|record|enum|interface)\s+[\w$]+/.test(trimmed);
        const matchesQuery = found >= 0 ? i === found : trimmed.toLowerCase().includes(needle);
        if (isType || (isHeader && matchesQuery)) {
            const clean = trimmed.length > 240 ? trimmed.slice(0, 239) + '…' : trimmed;
            keep.push(`L${i + 1}: ${clean}`);
            if (i === found) {
                const [, type, name] = field.exec(trimmed);
                const inner = /^[\w$.]+<([\w$.]+)>$/.exec(type)?.[1];
                keep.push(`Поле ${name}. Тип ${type}.` + (inner ? ` Аргумент типа ${inner}.` : ''));
                break;
            }
            if (keep.length >= 45) break;
        }
    }
    return keep.join('\n');
}

// Читает центральный каталог ZIP/JAR с конца файла без распаковки архива на диск.
export function readJarEntries(jarPath, matcher, maxMatches = 3) {
    let fd;
    try {
        fd = openSync(jarPath, 'r');
        const size = fstatSync(fd).size;
        if (size < 22) return [];
        const tailSize = Math.min(size, 65557);
        const tail = Buffer.allocUnsafe(tailSize);
        readSync(fd, tail, 0, tailSize, size - tailSize);

        let eocd = -1;
        for (let i = tailSize - 22; i >= 0; i--) {
            if (tail.readUInt32LE(i) === 0x06054b50) {
                eocd = i;
                break;
            }
        }
        if (eocd < 0) return [];
        const cdSize = tail.readUInt32LE(eocd + 12);
        const cdOffset = tail.readUInt32LE(eocd + 16);
        if (cdOffset === 0xffffffff || cdSize === 0xffffffff || cdOffset + cdSize > size) return [];

        const cd = Buffer.allocUnsafe(cdSize);
        readSync(fd, cd, 0, cdSize, cdOffset);

        const matches = [];
        let pos = 0;
        while (pos + 46 <= cdSize && matches.length < maxMatches) {
            if (cd.readUInt32LE(pos) !== 0x02014b50) break;
            const method = cd.readUInt16LE(pos + 10);
            const compSize = cd.readUInt32LE(pos + 20);
            const uncompSize = cd.readUInt32LE(pos + 24);
            const nameLen = cd.readUInt16LE(pos + 28);
            const extraLen = cd.readUInt16LE(pos + 30);
            const commentLen = cd.readUInt16LE(pos + 32);
            const localOffset = cd.readUInt32LE(pos + 42);
            const entryName = cd.toString('utf8', pos + 46, pos + 46 + nameLen);
            pos += 46 + nameLen + extraLen + commentLen;

            if (!matcher(entryName) || uncompSize > 2 * 1024 * 1024) continue;
            if (method !== 0 && method !== 8) continue;

            const lfh = Buffer.allocUnsafe(30);
            readSync(fd, lfh, 0, 30, localOffset);
            if (lfh.readUInt32LE(0) !== 0x04034b50) continue;
            const lNameLen = lfh.readUInt16LE(26);
            const lExtraLen = lfh.readUInt16LE(28);
            const dataOffset = localOffset + 30 + lNameLen + lExtraLen;
            const rawComp = Buffer.allocUnsafe(compSize);
            readSync(fd, rawComp, 0, compSize, dataOffset);
            const data = method === 0 ? rawComp : inflateRawSync(rawComp);
            matches.push({ entryName, text: data.toString('utf8') });
        }
        return matches;
    } catch {
        return [];
    } finally {
        if (fd !== undefined) {
            try { closeSync(fd); } catch {}
        }
    }
}

function collectDtsFiles(dir, out, depth = 0) {
    if (depth > 4 || out.length >= 160) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
        if (out.length >= 160) break;
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) collectDtsFiles(full, out, depth + 1);
        else if (entry.isFile() && /\.d\.[cm]?ts$/i.test(entry.name)) out.push(full);
    }
}

function lookupNodeModulesDts(root, symbol, pkgFilter = '') {
    const nm = join(root, 'node_modules');
    if (!existsSync(nm)) return [];
    const candidates = [];
    if (pkgFilter) {
        candidates.push(pkgFilter);
    } else {
        const pkgRaw = safeReadText(join(root, 'package.json'));
        if (pkgRaw) {
            try {
                const pkg = JSON.parse(pkgRaw);
                for (const group of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
                    if (group && typeof group === 'object') candidates.push(...Object.keys(group));
                }
            } catch {}
        }
    }
    const uniquePkgs = [...new Set(candidates)].slice(0, 45);
    const results = [];
    for (const pkgName of uniquePkgs) {
        if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(pkgName)) continue;
        const parts = pkgName.split('/');
        const pkgDir = join(nm, ...parts.splice(0, pkgName.startsWith('@') ? 2 : 1));
        const sub = parts.join('/');
        let st;
        try { st = statSync(pkgDir); } catch { continue; }
        if (!st.isDirectory()) continue;
        const dtsFiles = [];
        const pjsonRaw = safeReadText(join(pkgDir, 'package.json'), 65536);
        if (pjsonRaw) {
            try {
                const pjson = JSON.parse(pjsonRaw);
                const entry = pjson.exports?.[sub ? './' + sub : '.'];
                const mainTypes = (typeof entry === 'string' ? entry : entry?.types) ||
                    (!sub && (pjson.types || pjson.typings));
                if (typeof mainTypes === 'string') {
                    const resolved = resolve(pkgDir, mainTypes);
                    if (insideDir(pkgDir, resolved) && /\.d\.[cm]?ts$/i.test(resolved) && existsSync(resolved)) dtsFiles.push(resolved);
                }
            } catch {}
        }
        if (!sub) collectDtsFiles(pkgDir, dtsFiles);
        else if (!dtsFiles.length) {
            dtsFiles.push(join(pkgDir, sub + '.d.ts'));
            collectDtsFiles(join(pkgDir, sub), dtsFiles);
        }
        for (const dts of [...new Set(dtsFiles)]) {
            let raw = safeReadText(dts, 524288);
            if (!raw || !raw.includes(symbol.split('.').at(-1))) continue;
            // Несколько подмодулей могут вести в одну таблицу типов через exports.types.
            let offset = 0;
            if (sub && /^[ \t]*declare module ['"]/m.test(raw)) {
                const block = new RegExp(`^([ \\t]*)declare module ['"]${escapeRegExp(pkgName)}['"]\\s*\\{`, 'm').exec(raw);
                if (!block) continue;
                offset = raw.slice(0, block.index).split('\n').length - 1;
                raw = raw.slice(block.index).split(new RegExp(`^${block[1]}\\}\\s*;?[ \\t]*$`, 'm'), 1)[0];
            }
            const hits = extractDeclarationSnippet(raw, symbol, '.ts', 26);
            for (const hit of hits) {
                const rel = relative(nm, dts).replaceAll('\\', '/');
                results.push(`📦 node_modules/${rel}:L${offset + hit.line}\n${hit.snippet}`);
                if (results.length >= 4) return results;
            }
        }
    }
    return results;
}

function findModDevSourceJars(root, neoVersion) {
    if (neoVersion && !/^\d[\w.+-]*$/.test(neoVersion)) return [];
    const jars = [];
    const artifactsDir = join(root, 'build', 'moddev', 'artifacts');
    if (existsSync(artifactsDir)) {
        try {
            const names = readdirSync(artifactsDir).filter(n => /-sources\.jar$/i.test(n) &&
                (!neoVersion || !/^(?:minecraft-patched|neoforge)-/i.test(n) || n.endsWith(`-${neoVersion}-sources.jar`)));
            names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
            for (const name of names.slice(0, 2)) jars.push(join(artifactsDir, name));
        } catch {}
    }
    const gradleBase = join(process.env.GRADLE_USER_HOME || join(homedir(), '.gradle'),
        'caches', 'modules-2', 'files-2.1', 'net.neoforged', 'neoforge');
    if (existsSync(gradleBase)) {
        try {
            const versions = neoVersion ? [neoVersion] : readdirSync(gradleBase).sort().reverse().slice(0, 2);
            for (const ver of versions) {
                const verDir = join(gradleBase, ver);
                for (const hashDir of readdirSync(verDir)) {
                    const fullHash = join(verDir, hashDir);
                    let st;
                    try { st = statSync(fullHash); } catch { continue; }
                    if (!st.isDirectory()) continue;
                    for (const f of readdirSync(fullHash)) {
                        if (/-sources\.jar$/i.test(f)) jars.push(join(fullHash, f));
                    }
                }
            }
        } catch {}
    }
    return jars;
}

function lookupMinecraftJava(root, symbol, query, neoVersion, hint) {
    const parts = symbol.split('.');
    const index = parts.findIndex(name => /^[A-Z_$]/.test(name));
    if (index < 0) return [];
    const member = parts.slice(index + 1).join('.');
    const target = parts.slice(0, index + 1).join('/') + '.java';
    const matches = path => path === target || (!index && path.endsWith('/' + target));
    const results = [];
    const add = (path, raw) => {
        if (!raw) return;
        if (member && !extractDeclarationSnippet(raw, symbol, '.java').length) return;
        results.push(`☕ ${path}\n${summarizeJavaSource(raw, member || query, hint)}`);
    };

    // Распакованные каталоги build/tmp могут остаться от предыдущей версии мода.
    const jars = findModDevSourceJars(root, neoVersion);
    for (const jar of jars) {
        const entries = readJarEntries(jar, matches, 2);
        for (const entry of entries) {
            add(`${basename(jar)}!/${entry.entryName}`, entry.text);
            if (results.length >= 3) return results;
        }
    }
    if (results.length) return results;
    for (const unpacked of [join(root, 'build', 'tmp', 'mcsrc'), join(root, 'build', 'tmp', 'neosrc')]) {
        if (!existsSync(unpacked)) continue;
        const files = [];
        walkCodeFiles(unpacked, unpacked, files, 25000);
        for (const f of files) {
            if (matches(relative(unpacked, f).replaceAll('\\', '/'))) {
                const path = relative(root, f).replaceAll('\\', '/');
                add(path + (neoVersion ? ' (версия распакованного файла не подтверждена)' : ''), safeReadText(f, 1048576));
                if (results.length >= 2) return results;
            }
        }
    }

    return results;
}

function cargoLockPath(root, toml) {
    const local = join(root, 'Cargo.lock');
    if (existsSync(local)) return local;
    if (/^\s*\[workspace\]/m.test(toml) || existsSync(join(root, '.git'))) return;
    // У пакетов из crates/* обычно общий Cargo.lock в корне workspace.
    for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) {
        const manifest = safeReadText(join(dir, 'Cargo.toml'), 131072);
        if (/^\s*\[workspace\]/m.test(manifest)) {
            const lock = join(dir, 'Cargo.lock');
            return existsSync(lock) ? lock : undefined;
        }
        if (existsSync(join(dir, '.git'))) break;
    }
}

function parseCargoLockVersions(lockText, manifest) {
    const owner = manifest.split(/^\s*\[package\]/m)[1]?.split(/^\s*\[/m, 1)[0] ?? '';
    const ownerName = /^\s*name\s*=\s*["']([\w-]+)["']/m.exec(owner)?.[1];
    const ownerVersion = /^\s*version\s*=\s*["']([^"']+)["']/m.exec(owner)?.[1];
    const direct = new Map();
    const versions = new Map();
    for (const block of lockText.split(/^\s*\[\[package\]\]/m).slice(1)) {
        const name = /^\s*name\s*=\s*"([\w-]+)"/m.exec(block)?.[1];
        const ver = /^\s*version\s*=\s*"(\d[\w.+-]*)"/m.exec(block)?.[1];
        if (!name || !ver) continue;
        const source = /^\s*source\s*=\s*"([^"]+)"/m.exec(block)?.[1];
        if (!versions.has(name)) versions.set(name, []);
        versions.get(name).push({ ver, source });
        if (name !== ownerName || source || (ownerVersion && ver !== ownerVersion)) continue;
        // При нескольких версиях Cargo пишет в зависимостях пакета «имя версия».
        const deps = /^\s*dependencies\s*=\s*\[([^\]]*)\]/m.exec(block)?.[1] ?? '';
        for (const [, dep, version] of deps.matchAll(/"([\w-]+)(?: (\d[\w.+-]*))?(?: \([^"]+\))?"/g)) {
            if (!direct.has(dep)) direct.set(dep, new Set());
            if (version) direct.get(dep).add(version);
        }
    }
    return { versions, direct };
}

function lookupRustCargo(root, symbol, pkgFilter = '') {
    const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo');
    const regSrc = join(cargoHome, 'registry', 'src');
    const toml = safeReadText(join(root, 'Cargo.toml'), 131072);
    const lock = cargoLockPath(root, toml);
    const { versions, direct } = parseCargoLockVersions(lock ? safeReadText(lock, 2097152) : '', toml);
    if (lock && !versions.size) return ['Не удалось прочитать версии из Cargo.lock. Поиск по произвольной версии отключён.'];

    const crates = [];
    if (pkgFilter) {
        if (!/^[\w-]+$/.test(pkgFilter)) return [];
        const hyph = pkgFilter.replaceAll('_', '-');
        const under = pkgFilter.replaceAll('-', '_');
        const aliases = [pkgFilter, hyph, under];
        if (lock) {
            const exact = aliases.find(name => versions.has(name));
            if (!exact) return [`Крейт ${pkgFilter} не найден в Cargo.lock этого проекта.`];
            crates.push(exact);
        } else crates.push(...aliases);
        crates.push(`${under}_core`, `${hyph}-core`);
    } else {
        crates.push(...direct.keys());
        for (const line of toml.split(/\r?\n/)) {
            if (/\bpath\s*=/.test(line)) continue;
            const m = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line);
            if (!m) continue;
            const key = m[1];
            if (!['name', 'version', 'edition', 'rust-version', 'publish', 'authors', 'license', 'description', 'workspace', 'features', 'default', 'members', 'resolver', 'opt-level', 'lto', 'codegen-units', 'debug', 'strip', 'panic'].includes(key)) {
                crates.push(key);
                const coreVariant = `${key.replaceAll('-', '_')}_core`;
                if (versions.has(coreVariant)) crates.push(coreVariant);
            }
        }
        for (const lockName of versions.keys()) {
            if (crates.length >= 120) break;
            crates.push(lockName);
        }
    }

    let indices = [];
    try {
        indices = readdirSync(regSrc)
            .filter(n => !/\.broken/i.test(n))
            .map(n => join(regSrc, n));
    } catch { /* Для указанного крейта ниже сообщаем, какой версии нет в кэше. */ }

    const results = [];
    const local = lock ? [] : indices.flatMap(dir => {
        try { return readdirSync(dir).map(name => join(dir, name)); }
        catch { return []; }
    });
    for (const rawCrate of [...new Set(crates)].slice(0, 80)) {
        const requested = pkgFilter && rawCrate === crates[0];
        let crateDirs;
        if (lock) {
            if (!versions.has(rawCrate)) continue;
            const deps = direct.get(rawCrate);
            const entries = versions.get(rawCrate).filter(item => !deps?.size || deps.has(item.ver));
            if (entries.length !== 1) {
                if (requested) return [`В Cargo.lock для ${rawCrate} неоднозначны версии или источники (${versions.get(rawCrate).map(x => x.ver).join(', ')}). Уточни пакет проекта.`];
                continue;
            }
            const [{ ver, source }] = entries;
            if (source && !source.startsWith('registry+')) {
                if (requested) return [`Крейт ${rawCrate} ${ver} из Cargo.lock не относится к реестру. Проверь исходники указанной зависимости.`];
                continue;
            }
            crateDirs = indices.map(dir => join(dir, `${rawCrate}-${ver}`)).filter(dir => existsSync(join(dir, 'src')));
            if (requested && !crateDirs.length) {
                return [`Крейт ${rawCrate} ${ver} указан в Cargo.lock, но его исходники не найдены в локальном кэше Cargo.`];
            }
        } else {
            crateDirs = local.filter(path => basename(path).startsWith(rawCrate + '-') &&
                /^\d/.test(basename(path).slice(rawCrate.length + 1)))
                .sort((a, b) => basename(b).localeCompare(basename(a), 'en', { numeric: true })).slice(0, 1);
        }
        for (const cdir of crateDirs) {
            const files = [];
            walkCodeFiles(join(cdir, 'src'), cdir, files, 400);
            for (const rsFile of files) {
                const raw = safeReadText(rsFile, 524288);
                if (!raw || !raw.includes(symbol.split(/::|\./).at(-1))) continue;
                const hits = extractDeclarationSnippet(raw, symbol, '.rs', 26, true);
                for (const hit of hits) {
                    const rel = relative(cdir, rsFile).replaceAll('\\', '/');
                    const note = lock ? '' : ' (нет Cargo.lock, версия из локального кэша)';
                    results.push(`🦀 ${basename(cdir)}/${rel}:L${hit.line}${note}\n${hit.snippet}`);
                    if (results.length >= 3) return results;
                }
            }
        }
    }
    return results;
}

// Прямое чтение обычных объявлений stdlib обходится без запуска go doc на каждый поиск.
// Файлы с платформенными ограничениями оставляем инструментам выбранной SDK.
function goStandardSource(tool, pkg, member) {
    if (!isAbsolute(tool) || !/^[a-z0-9]+(?:\/[a-z0-9]+)*$/.test(pkg) || !/^[A-Z]/.test(member)) return;
    const sdk = dirname(dirname(tool));
    const dir = join(sdk, 'src', pkg);
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
        if (!/^[a-z0-9]+\.go$/.test(file)) continue;
        const raw = safeReadText(join(dir, file), 524288);
        if (!raw.includes(member.split('.').at(-1)) || /^\/\/go:build/m.test(raw)) continue;
        const [hit] = extractDeclarationSnippet(raw, member, '.go', 18);
        if (hit) return `🐹 ${basename(sdk)}/src/${pkg}/${file}:L${hit.line}\n${hit.snippet}`;
    }
}

export function lookupApi(cwd, { symbol = '', package: pkg = '', query = '' } = {}, fieldHint = '') {
    if (typeof cwd !== 'string' || !cwd) throw Error('Не задан рабочий каталог проекта.');
    let sym = typeof symbol === 'string' ? symbol.trim().replace(/\(\s*\)$/, '') : '';
    if (!sym) throw Error('Укажи имя типа, класса, функции или руны в поле symbol.');
    if (typeof query !== 'string' || query.length > 256) throw Error('Слишком длинный или некорректный фильтр query.');
    if (typeof pkg !== 'string' || pkg.length > 256 || (pkg && !/^@?\w[\w.-]*(?:\/[\w-][\w.-]*)*$/.test(pkg))) {
        throw Error('В поле package укажи имя пакета без путей к файлам.');
    }
    if (sym.length > 256 || !/^@?[\p{L}_$][\p{L}\p{N}_$]*(?:(?:\.|::)[\p{L}_$][\p{L}\p{N}_$]*)*$/u.test(sym)) {
        throw Error('В поле symbol укажи имя типа или метода без аргументов.');
    }
    // bpy существует внутри запущенного Blender. Не запускаем его при поиске по исходникам.
    if (/^bpy(?:\.|$)/.test(sym) || /^bpy(?:\.|$)/.test(pkg)) {
        const target = /^bpy(?:\.|$)/.test(sym) ? sym : `${pkg}.${sym}`;
        return `Для ${target} нужна версия Blender из текущей сессии. Вызови инструмент blender ${JSON.stringify({ action: 'api', symbol: target })}.`;
    }
    const root = resolve(cwd);
    const stack = detectProjectStack(root);
    const rustPath = sym.includes('::');
    const crate = stack.rust && /^([a-z]\w*)::(.+)$/.exec(sym);
    if (crate && !['crate', 'super', 'self'].includes(crate[1]) && (!pkg || pkg.replaceAll('-', '_') === crate[1])) {
        pkg ||= crate[1];
        sym = crate[2];
    }
    const sections = [];
    const javaPackage = !rustPath && pkg && (stack.java || stack.minecraft) && /^[\w$]+(?:\.[\w$]+)*$/.test(pkg);
    const javaSymbol = javaPackage && sym !== pkg && !sym.startsWith(pkg + '.') ? pkg + '.' + sym : sym;
    let javaResults;
    const java = () => javaResults ??= lookupMinecraftJava(root, javaSymbol, query, stack.neoVersion, fieldHint);

    const builtinKey = sym.toLowerCase();
    if ((!pkg || pkg === 'svelte') && Object.hasOwn(SVELTE5_BUILTIN_DOCS, builtinKey) &&
        (builtinKey !== 'snippet' || stack.svelte || pkg === 'svelte')) {
        sections.push(`⚡ Встроенный примитив Svelte 5 (${sym})\n${SVELTE5_BUILTIN_DOCS[builtinKey]}`);
        if (builtinKey !== 'snippet') return sections[0];
        pkg = 'svelte';
    }
    if (!pkg && stack.svelte && /^\$(?:state|effect|props|derived|inspect)\./.test(sym)) pkg = 'svelte';

    // Отдаём точные локальные объявления раньше зависимостей. Для перегруженных
    // имён из пакета пользователь может уточнить package. Файлы тестов идут последними.
    if (!rustPath && stack.minecraft && /^net\.(?:minecraft|neoforged)\./.test(javaSymbol) && java().length) {
        return java().join('\n\n───\n\n');
    }
    // Поле package уточняет и локальное объявление Java. Не подменяем
    // запрошенный пакет одноимённым классом из другого модуля.
    const localPackage = javaPackage && /(?:^|\.)[A-Z_$][\w$]*(?:\.[\w$]+)?$/.test(javaSymbol);
    if (!pkg || localPackage) {
        const repoFiles = [];
        walkCodeFiles(root, root, repoFiles, 2000);
        // Сначала проверяем класс из точной версии JAR, если его нет среди файлов мода.
        const type = stack.minecraft && /^([A-Z][\w$]*)(?:\.[\w$]+)?$/.exec(sym)?.[1];
        if (type && !repoFiles.some(f => basename(f) === type + '.java') && java().length) {
            return java().join('\n\n───\n\n');
        }
        const lookup = localPackage ? javaSymbol : sym;
        const names = lookup.split(/::|\./);
        const cleanSym = names.at(-1);
        const owner = names.at(-2);
        const targets = new Set([cleanSym, owner].filter(Boolean).map(s => s.toLowerCase()));
        const files = repoFiles.map(full => {
            const rel = relative(root, full).replaceAll('\\', '/');
            const ext = extname(full).toLowerCase();
            const score = filePriority(rel) + (targets.has(basename(full, ext).toLowerCase()) ? 40 : 0);
            return { full, rel, ext, score };
        }).sort((a, b) => b.score - a.score);
        for (const { full, rel, ext } of files) {
            if ((sym.includes('::') && ext !== '.rs') || ((localPackage || names.length > 2) && ext !== '.java')) continue;
            const raw = safeReadText(full, 393216);
            if (!raw || !raw.includes(cleanSym) || (owner && !raw.includes(owner))) continue;
            if (localPackage) {
                const current = /^\s*package\s+([\w$.]+)\s*;/m.exec(raw)?.[1];
                if (!current || !lookup.startsWith(current + '.')) continue;
            }
            const hits = localDeclarations(raw, lookup, ext, query, fieldHint);
            for (const hit of hits) {
                sections.push(`📄 ${rel}:L${hit.line}\n${hit.snippet}`);
                if (sections.length >= 3) break;
            }
            if (sections.length) break;
        }
        if (sections.length) return sections.join('\n\n───\n\n');
    }

    // 2. Установленные пакеты node_modules (*.d.ts).
    if (!rustPath && (stack.tsJs || stack.web || existsSync(join(root, 'node_modules')))) {
        sections.push(...lookupNodeModulesDts(root, sym, pkg));
    }

    // 3. Локальные *-sources.jar Minecraft и NeoForge (ModDevGradle / кэш Gradle).
    if (!sections.length && !rustPath && (stack.minecraft || stack.java)) {
        sections.push(...java());
    }

    // 4. Крейты Rust из ~/.cargo/registry/src по версиям из Cargo.lock.
    if (!sections.length && stack.rust) {
        sections.push(...lookupRustCargo(root, sym, pkg));
    }

    // 5. Документация Go-пакетов через локальный `go doc`.
    if (!sections.length && !rustPath && stack.go) {
        try {
            const tool = goExecutable(root);
            const member = pkg && sym.startsWith(basename(pkg) + '.') ? sym.slice(basename(pkg).length + 1) : sym;
            const source = goStandardSource(tool, pkg, member);
            if (source) return source;
            const target = pkg ? `${pkg}.${member}` : member;
            const out = execFileSync(tool, ['doc', '-c', ...[pkg, member].filter(Boolean)], {
                cwd: root, timeout: 1500, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
                env: { ...process.env, GOPROXY: 'off', GOTOOLCHAIN: 'local' },
            }).trim();
            if (out) sections.push(`🐹 go doc ${target}\n${out.slice(0, 2400)}`);
        } catch {}
    }

    if (!sections.length) {
        return `Символ «${sym}»${pkg ? ` (пакет «${pkg}»)` : ''} не найден в локальных исходниках и кэше зависимостей проекта (${stack.labels.join(', ') || 'общий каталог'}). Попробуй уточнить имя класса/типа или пакет в поле package.`;
    }
    return sections.slice(0, 4).join('\n\n───\n\n');
}
