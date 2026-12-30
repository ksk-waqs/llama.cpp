import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commandInfo, discoverChecks, goExecutable } from './agent/checks.mjs';
import { compactSkills, instruct, project } from './agent/context.mjs';
import { detectProjectStack, filterSkillsForProject, lookupApi, projectBrief, requestedField, requestedSkills } from './agent/knowledge.mjs';

function fixture(t, files) {
    const cwd = mkdtempSync(join(tmpdir(), 'glimmer-api-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    for (const [path, text] of Object.entries(files)) {
        const full = join(cwd, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, text);
    }
    return cwd;
}

const skills = [
    'impeccable', 'svelte-ui-craft', 'neoforge-update', 'neoforge-verify', 'mc-item-icon',
    'scenario-blender-expert', 'scenario-blender-export', 'scenario-blender-hair', 'goal-loop',
].map(name => ({ name, description: name, filePath: join(tmpdir(), 'skills', name, 'SKILL.md') }));

test('Короткий ответ по брифу не вытесняет явный формат, творческую задачу и исходный текст', () => {
    const prompt = 'Как оформить кнопку и что написать в подсказке?';
    const message = { role: 'user', timestamp: 1, content: prompt };
    const projected = project([message], [], {});
    assert.equal(message.content, prompt);
    assert.match(projected[0].content, /240 символов.*Сохрани заданные.*плоский стиль и исключения/s);
    assert.deepEqual(project(projected, [], {}), projected);
    for (const content of ['Предложи варианты. ' + prompt, 'Расскажи подробно. ' + prompt,
        'Напиши код кнопки.', 'Как ускорить поиск в Rust?', 'Переведи фразу. ' + prompt,
        'Создай иконку, как на фото.', '/test ' + prompt, prompt + ' Ответь в формате JSON.']) {
        assert.equal(project([{ ...message, content }], [], {})[0].content, content);
    }
    const result = project([{ ...message, content: 'Подведи итог работы.' }], [], {})[0].content;
    assert.match(result, /непроверенным/);
});

test('Смешанный веб-проект с 3D-сценами, его регламент и каталог дизайн-систем', t => {
    const root = fixture(t, {
        'package.json': '{"devDependencies":{"svelte":"^5"}}',
        'scripts/blender/scene.py': 'import bpy',
        'docs/agent/scene3d.md': 'Регламент',
    });
    const stack = detectProjectStack(root);
    assert.ok(stack.svelte && stack.python && stack.blender3d);
    assert.match(projectBrief(root), /docs\/agent\/scene3d\.md/);
    assert.ok(filterSkillsForProject(skills, root).some(s => s.name === 'scenario-blender-export'));
    assert.ok(detectProjectStack(fixture(t, { 'AGENTS.md': 'См. scripts/blender/' })).blender3d);
    const design = fixture(t, { 'screens/a': '', 'systems/b': '', 'prototypes/c': '', 'published.json': '{}' });
    assert.ok(detectProjectStack(design).designWorkspace);
    const selected = filterSkillsForProject(skills, design).map(s => s.name);
    assert.ok(selected.includes('impeccable'));
    assert.ok(!selected.includes('neoforge-update') && !selected.includes('svelte-ui-craft'));
    const hub = fixture(t, { 'skills.ps1': '', 'link.ps1': '', 'manifest.json': '{}' });
    assert.ok(detectProjectStack(hub).recognized);
    assert.equal(filterSkillsForProject(skills, hub), skills);
});

test('Запрошенные навыки дополняют только нужный ход, включая повтор после сжатия', t => {
    const cwd = fixture(t, { 'package.json': '{}', 'AGENTS.md': 'Общие правила Blender' });
    const make = () => ({
        cwd, selectedTools: ['read'], sections: {},
        skills: skills.map(s => ({ ...s, disableModelInvocation: s.name === 'scenario-blender-hair' })),
    });
    const first = make(), next = make();
    const hints = compactSkills(first, 'Открой в Blender');
    compactSkills(next, 'Проверь Minecraft');
    assert.equal(first.sections.skills, next.sections.skills);
    assert.doesNotMatch(first.sections.skills, /scenario-blender-export|neoforge/);
    assert.match(hints(), /scenario-blender-export/);
    assert.doesNotMatch(hints(), /scenario-blender-hair/);
    assert.equal(hints('Поправь CSS'), '');
    assert.match(hints('Прочти $neoforge-verify'), /neoforge-verify/);
    assert.doesNotMatch(hints('Прочти $neoforge-verify'), /neoforge-update/);
    assert.ok(filterSkillsForProject(skills, cwd, 'Подготовь экспорт из Блендера').some(s => s.name === 'scenario-blender-export'));
    const user = { role: 'user', timestamp: 1, content: [{ type: 'text', text: 'Подготовь экспорт .blend' }] };
    const followup = { role: 'user', timestamp: 2, content: 'Продолжай' };
    const result = project([user, followup], [], {}, hints);
    assert.equal(user.content.length, 1);
    assert.equal(result[0].content[0], user.content[0]);
    assert.match(result[0].content[1].text, /scenario-blender-export/);
    assert.deepEqual(project(result, [], {}, hints), result);
    assert.equal(result[1], followup);
    const restored = project([followup], [{ type: 'message', message: user }, { type: 'compaction' }],
        { requests: [1] }, hints);
    assert.match(restored[0].content[1].text, /scenario-blender-export/);
    assert.equal(compactSkills({ ...make(), selectedTools: [] }), undefined);
    assert.equal(compactSkills({ ...make(), sections: { skills: 'Свой каталог' } }), undefined);
});

test('Для точечного запроса к Blender не подмешиваются остальные разделы', () => {
    const examples = {
        animation: 'ключевые кадры', blockout: 'блокаут комнаты', export: 'перенос в GLB',
        'geometry-nodes': 'сеть геометрических нод', 'grease-pencil': 'штрих Grease Pencil',
        hair: 'причёска', 'hard-surface': 'фаски ящика', 'lighting-rendering': 'освещение интерьера',
        'previs-storyboard': 'раскадровка', retopology: 'ретопология лица', rigging: 'веса костей',
        sculpting: 'скульпт головы', 'texturing-shading': 'материал модели', 'uv-baking': 'развёртка',
    };
    const all = Object.keys(examples).map(suffix => ({ name: 'scenario-blender-' + suffix }));
    for (const [suffix, subject] of Object.entries(examples)) {
        const selected = requestedSkills(all, 'В Blender проверь, как сделано — ' + subject);
        assert.deepEqual(selected.map(s => s.name), ['scenario-blender-' + suffix], subject);
    }
    assert.deepEqual(requestedSkills(all, 'Проверь укладку волос по фото'), []);
    assert.deepEqual(requestedSkills(all, 'Проверь $scenario-blender-hair'), [{ name: 'scenario-blender-hair' }]);
});

test('В проекте со сценами общие запросы не раскрывают все разделы Blender', () => {
    const all = ['lighting-rendering', 'texturing-shading', 'export', 'hard-surface', 'hair', 'uv-baking']
        .map(topic => ({ name: 'scenario-blender-' + topic }));
    const cases = [
        ['Уточни версию bpy.', []],
        ['Открой .blend без рендера.', []],
        ['Подготовь экспорт PNG и CSV.', []],
        ['В Blender выставь камеру.', ['lighting-rendering']],
        ['Проверь roughness у Principled BSDF. UV сохрани.', ['texturing-shading']],
        ['В Blender подключи карту нормалей.', ['texturing-shading']],
        ['Bake a normal map in Blender.', ['uv-baking']],
        ['Сгладь фаски, сохрани исходную UV-развёртку.', ['hard-surface']],
        ['Экспортируй сцену, UV не трогай.', ['export']],
        ['Прочитай $scenario-blender-hair.', ['hair']],
        ['В Blender настрой свет сцены и запекание.', ['lighting-rendering', 'uv-baking']],
    ];
    for (const [request, want] of cases) {
        assert.deepEqual(requestedSkills(all, request, true).map(s => s.name),
            want.map(suffix => 'scenario-blender-' + suffix), request);
    }
});

test('Каталог смешанного проекта оставляет свой навык, к заданию добавляет точные разделы Blender', t => {
    const cwd = fixture(t, { 'scripts/blender/scene.py': 'import bpy', 'package.json': '{}' });
    const local = { name: 'scenario-blender-local', filePath: join(cwd, '.agents/skills/local/SKILL.md') };
    const extra = ['scenario-blender-uv-baking', 'scenario-blender-lighting-rendering'].map(name =>
        ({ name, filePath: join(tmpdir(), 'skills', name, 'SKILL.md') }));
    const options = { cwd, selectedTools: ['read'], sections: {}, skills: [...skills, ...extra, local] };
    const hints = compactSkills(options, 'Сверстай календарь');
    assert.match(options.sections.skills, /scenario-blender-local/);
    assert.match(options.sections.skills, /scenario-blender-expert/);
    assert.doesNotMatch(options.sections.skills, /scenario-blender-export|uv-baking/);
    assert.equal(hints(), '');
    assert.match(hints('Проверь развёртку сцены.'), /uv-baking/);
    assert.match(hints('Проверь рендер и GLB.'), /lighting-rendering/);
    assert.match(hints('Проверь рендер и GLB.'), /scenario-blender-export/);
    assert.doesNotMatch(hints('Проверь рендер и GLB.'), /uv-baking|hair/);
    assert.match(hints('Прочитай $scenario-blender-hair'), /scenario-blender-hair/);
});

test('Подсказка об окончании поиска нужна при наличии строк исходника и не меняет журнал', () => {
    const message = text => ({ role: 'toolResult', toolName: 'api_lookup', content: [{ type: 'text', text }] });
    for (const text of ['📄 src/a.ts:L21\nfunction step() {}', '☕ v-sources.jar!/A.java\npackage a;\nL12: public class A {}']) {
        const input = message(text);
        const shown = project([input], [], {});
        assert.equal(input.content[0].text, text);
        assert.match(shown[0].content[0].text, /все запрошенные факты/);
        assert.deepEqual(project(shown, [], {}), shown);
        const next = { role: 'user', content: 'Покажи ещё' };
        assert.deepEqual(project([input, next], [], {})[0], shown[0]);
        const error = { ...input, isError: true };
        assert.deepEqual(project([error], [], {}), [error]);
    }
    for (const text of ['Символ не найден', 'Проверь bpy через blender api.', 'В Cargo.lock неоднозначны версии']) {
        assert.deepEqual(project([message(text)], [], {}), [message(text)]);
    }
});

test('Локальные инструкции требуют сверки дизайна со снимком и краткого итога', () => {
    const text = instruct({ messages: [] }, '').messages[0].content;
    assert.match(text, /брифу проекта/);
    assert.match(text, /снимок/);
    assert.match(text, /1–3 предложениях/);
    assert.match(text, /Инструменты отключены/);
    assert.doesNotMatch(text, /api_lookup|repo_map/);
    const available = ['read', 'edit', 'repo_map', 'api_lookup'].map(name => ({ function: { name } }));
    const prompt = args => instruct({ messages: [], tools: available, ...args }, '').messages[0].content;
    assert.match(prompt({}), /api_lookup/);
    assert.doesNotMatch(prompt({ tool_choice: 'none' }), /api_lookup/);
    assert.doesNotMatch(prompt({ tools: available.slice(0, 1) }), /repo_map/);
});

test('bpy направляется к API Blender, чужие render() и поля объекта не подменяют ответ', t => {
    const cwd = fixture(t, {
        'package.json': '{"dependencies":{"other":"1"}}',
        'src/Modal.test.ts': 'function render() {}\nconst test = {\n    scene: 1\n};',
        'node_modules/other/types.d.ts': 'interface Other {\n    objects: string[];\n}',
    });
    for (const symbol of ['bpy.ops.render.render', 'bpy.context.scene', 'bpy.data.objects']) {
        const value = lookupApi(cwd, { symbol });
        assert.ok(value.includes(JSON.stringify({ action: 'api', symbol })));
        assert.doesNotMatch(value, /node_modules|Modal\.test/);
    }
    assert.match(lookupApi(cwd, { package: 'bpy', symbol: 'ops.wm.open_mainfile()' }), /bpy\.ops\.wm\.open_mainfile/);
    assert.match(lookupApi(cwd, { symbol: 'NoSuchAPI.render' }), /не найден/);
    assert.match(lookupApi(cwd, { symbol: 'scene' }), /не найден/);
    assert.throws(() => lookupApi(cwd, { symbol: 'objects', package: '../other' }), /package/);
});

test('Объявления TS и владельцы методов имеют приоритет над тестами и местами вызова', t => {
    const cwd = fixture(t, {
        'src/lib/test.test.ts': 'function create() {}',
        'src/lib/index.ts': '  create(1);',
        'src/lib/other.ts': 'export function create(x: number) { return x; }',
        'node_modules/lib/package.json': '{"types":"types.d.ts"}',
        'node_modules/lib/types.d.ts': 'export interface Gallery {\n  create(): Photo;\n}\ninterface Store {\n  title: string;\n}',
    });
    assert.match(lookupApi(cwd, { symbol: 'create' }), /^📄 src\/lib\/other\.ts:L1/);
    assert.match(lookupApi(cwd, { symbol: 'Gallery.create', package: 'lib' }), /types\.d\.ts:L2/);
    assert.match(lookupApi(cwd, { symbol: 'Gallery.title', package: 'lib' }), /не найден/);
    assert.match(lookupApi(cwd, { symbol: 'Wrong.Gallery.create', package: 'lib' }), /не найден/);
});

test('Вложенные функции в .d.ts не теряются из-за фигурных скобок в комментариях', t => {
    const cwd = fixture(t, {
        'package.json': '{"devDependencies":{"svelte":"^5"}}',
        'node_modules/svelte/index.d.ts': [
            'declare namespace $state {', '  /**', '   * @see {@link https://example.org/}',
            '   * export function ghost(): void;', '   */', '  export function snapshot<T>(value: T): T;', '}',
        ].join('\n'),
    });
    assert.match(lookupApi(cwd, { symbol: '$state.snapshot' }), /index\.d\.ts:L6/);
    assert.match(lookupApi(cwd, { symbol: '$state.ghost' }), /не найден/);
});

test('Два подмодуля пакета могут указывать на один файл типов без смешения объявлений', t => {
    const cwd = fixture(t, {
        'node_modules/@acme/ui/package.json': '{"exports":{"./a":{"types":"./types.d.ts"},"./b":{"types":"./types.d.ts"}}}',
        'node_modules/@acme/ui/types.d.ts': [
            'declare module "@acme/ui/a" {', '  export interface Card { small: true }', '}',
            'declare module "@acme/ui/b" {', '  export interface Card { large: true }', '}',
        ].join('\n'),
    });
    const result = lookupApi(cwd, { symbol: 'Card', package: '@acme/ui/b' });
    assert.match(result, /types\.d\.ts:L5[\s\S]*large: true/);
    assert.doesNotMatch(result, /small: true/);
});

test('Сигнатура зависимости Cargo берётся из публичного объявления, а не из частной копии', t => {
    const cwd = fixture(t, {
        'Cargo.toml': '[package]\nname = "demo"\n',
        'Cargo.lock': '[[package]]\nname = "codec"\nversion = "1.2.0"\nsource = "registry+local"\n',
        'cargo/registry/src/index/codec-1.2.0/src/doc.rs': 'trait Encoder {}',
        'cargo/registry/src/index/codec-1.2.0/src/lib.rs': 'pub trait Encoder {}',
    });
    const prior = process.env.CARGO_HOME;
    process.env.CARGO_HOME = join(cwd, 'cargo');
    t.after(() => { if (prior === undefined) delete process.env.CARGO_HOME; else process.env.CARGO_HOME = prior; });
    const result = lookupApi(cwd, { symbol: 'codec::Encoder' });
    assert.match(result, /^🦀 codec-1\.2\.0\/src\/lib\.rs:L1/);
    assert.doesNotMatch(result, /doc\.rs/);
});

test('Проверка 42s учитывает локальную SDK Go из go.mod и не запускает её при выборе', t => {
    const bin = process.platform === 'win32' ? 'go.exe' : 'go';
    const cwd = fixture(t, {
        'go.mod': 'module local\n\ngo 1.27.3\n',
        [`sdk/go1.27.3/bin/${bin}`]: '',
        [`sdk/go1.29.0/bin/${bin}`]: '',
    });
    assert.equal(goExecutable(cwd, join(cwd, 'sdk')), join(cwd, 'sdk/go1.27.3/bin', bin));
    assert.ok(commandInfo('C:\\Users\\demo\\sdk\\go1.27.3\\bin\\go.exe test ./...')?.tests);
    assert.ok(discoverChecks(cwd).some(c => /\bgo(?:\.exe)? test \.\/\.\.\.$/.test(c) && commandInfo(c)?.tests));
    assert.equal(goExecutable(cwd, join(cwd, 'elsewhere')), 'go');
});

test('Объявления Python, Rust и Go сверяются с классом, impl и получателем', t => {
    const cwd = fixture(t, {
        'scripts/blender/main.py': 'class Stage:\n    def mount(self): pass\nclass Else:\n    def edit(self): pass',
        'src/mixer.rs': 'impl Mix {\n    pub(crate) fn new(rate: u32) -> Self { todo!() }\n}\nimpl Sound {\n    pub fn render() {}\n}',
        'archive.go': 'func (w *workspace) findArchive() {}',
    });
    assert.match(lookupApi(cwd, { symbol: 'Stage.mount' }), /main\.py:L2/);
    assert.match(lookupApi(cwd, { symbol: 'Stage.edit' }), /не найден/);
    assert.match(lookupApi(cwd, { symbol: 'Mix::new' }), /mixer\.rs:L2/);
    assert.match(lookupApi(cwd, { symbol: 'Mix::render' }), /не найден/);
    assert.match(lookupApi(cwd, { symbol: 'workspace.findArchive' }), /archive\.go:L1/);
    assert.match(lookupApi(cwd, { symbol: 'Else.findArchive' }), /не найден/);
});

test('У Java-поля отделяем тип от имени. Узкий запрос не захватывает обращения к константе', t => {
    const cwd = fixture(t, {
        'build.gradle': 'plugins { id "java" }',
        'build/tmp/mcsrc/foo/Card.java': [
            'package foo;', 'public class Card {',
            '  public static final Value<Index> INDEX_KEY = register("index");',
            '  public static final int VALUE_KIND = 42;',
            '  public Value<Index> get() {', '    return INDEX_KEY;', '  }', '}',
        ].join('\n'),
    });
    const hint = requestedField('Какой тип у INDEX_KEY в Card?');
    assert.equal(hint, 'INDEX_KEY');
    assert.equal(requestedField('Сравни INDEX_KEY и VALUE_KIND'), '');
    const find = (query, field = hint) => lookupApi(cwd, { symbol: 'foo.Card', query }, field);
    const exact = find('');
    assert.match(exact, /Поле INDEX_KEY\. Тип Value<Index>\. Аргумент типа Index/);
    assert.match(exact, /L2: public class Card \{/);
    assert.doesNotMatch(exact, /return|VALUE_KIND/);
    assert.doesNotMatch(find('VALUE_KIND'), /INDEX_KEY/);
    assert.match(find('', 'OTHER_KEY'), /VALUE_KIND/);
    assert.match(find('KIND'), /VALUE_KIND = 42/);
    assert.throws(() => find({}), /query/);
});

test('Поиск в исходниках Java понимает запрос метода отдельно от класса и пакета', t => {
    const source = (pkg, value) => [
        'package ' + pkg + ';', 'public final class Ledger {',
        ...Array.from({ length: 60 }, (_, i) => '    public int item' + i + ';'),
        '    public int count() { return ' + value + '; }',
        '    public int limit() { return 72; }', '}',
    ].join('\n');
    const cwd = fixture(t, {
        'build.gradle': 'plugins { id "java" }',
        'src/main/java/a/other/Ledger.java': source('a.other', 12),
        'src/main/java/dev/finance/Ledger.java': source('dev.finance', 37),
        'src/main/java/small/Ledger.java': source('small', 83),
    });
    const name = 'dev.finance.Ledger';
    const ask = requestedField('Уточни у dev.finance.Ledger.count() тип результата.');
    assert.equal(ask, 'Ledger.count');
    assert.equal(requestedField('Сравни Ledger.count и Ledger.limit'), '');
    assert.equal(requestedField('Читай Ledger.java'), '');
    for (const params of [
        { symbol: name + '.count' }, { symbol: name, query: 'count' },
        { symbol: name, query: 'Ledger.count()' }, { symbol: 'Ledger.count', package: 'dev.finance' },
        { symbol: 'count', package: name }, { symbol: 'Ledger', package: 'dev.finance', query: 'count()' },
    ]) {
        const text = lookupApi(cwd, params);
        assert.match(text, /Ledger\.java:L63[\s\S]*return 37;/);
        assert.doesNotMatch(text, /item0|return 12;/);
    }
    assert.match(lookupApi(cwd, { symbol: name }, ask), /return 37;/);
    assert.match(lookupApi(cwd, { symbol: 'Ledger', package: 'small', query: 'count' }), /return 83;/);
    assert.match(lookupApi(cwd, { symbol: name, query: 'limit' }, ask), /Ledger\.java:L64/);
    assert.match(lookupApi(cwd, { symbol: name }, 'Elsewhere.count'), /Ledger\.java:L2\b/);
    assert.match(lookupApi(cwd, { symbol: 'Ledger.count', package: 'unknown.package' }), /не найден/);
});

test('Java учитывает точный пакет, регистр и имя поля за пределами первых 45 объявлений', t => {
    const fields = Array.from({ length: 55 }, (_, i) => `    public static final int N_${i} = ${i};`).join('\n');
    const cwd = fixture(t, {
        'build.gradle': 'plugins { id "java" }',
        'build/tmp/mcsrc/foo/bar/Recipe.java': `package foo.bar;\npublic class Recipe {\n${fields}\n}`,
    });
    assert.match(lookupApi(cwd, { symbol: 'foo.bar.Recipe.N_54' }), /N_54 = 54/);
    assert.match(lookupApi(cwd, { symbol: 'foo.Bar.Recipe' }), /не найден/);
    assert.match(lookupApi(cwd, { symbol: 'foo.bar.Recipe.N_5x' }), /не найден/);
});
