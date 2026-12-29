import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import test from 'node:test';
import { checkResult, codeFile, commandInfo, commandList, discoverChecks, fingerprint, harmless, requestedCommands } from './agent/checks.mjs';
import { compactSkills, instruct, local, preferences, preserveQwenPrefix, project, rememberQwenSession } from './agent/context.mjs';
import { buildRepoMap, clearKnowledgeCache, compactCommandOutput, detectProjectStack, filterSkillsForProject, inspectBinary, isBinaryArtifactPath, jitHintForFile, lookupApi, projectBrief, quickLintFile } from './agent/knowledge.mjs';
import { resolveReaCli } from './agent/re.mjs';
import { begin, decide, record, repair, repairPrompt, restore, reviewing, startCall, type } from './agent/task.mjs';
import { verified } from './agent/stream.mjs';

function directory(t) {
    const root = mkdtempSync(join(tmpdir(), 'glimmer-pi-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}
function user(text, timestamp = 1) {
    return { role: 'user', content: [{ type: 'text', text }], timestamp };
}
function call(task, root, toolName, input, result, run) {
    const prior = startCall(task, root, toolName, input);
    run?.();
    record(task, root, { toolName, input, ...result }, prior);
}
function write(task, root, path, text) {
    call(task, root, 'write', { path }, {}, () => writeFileSync(join(root, path), text));
}
function check(task, root, command = 'node --test', exit = 0, output = '# pass 3\n# fail 0') {
    call(task, root, 'bash', { command }, {
        isError: exit !== 0, structuredContent: { exit_code: exit, output },
    });
}
const outcome = (task, root, text = 'Готово.') => decide(task, root, text).outcome;

test('Для проверки проекта нужны его скрипты без автоправок или наблюдения', t => {
    const root = directory(t);
    const pkg = (pm, scripts) => writeFileSync(join(root, 'package.json'),
        JSON.stringify({ packageManager: pm + '@1', scripts }));
    pkg('bun', { test: 'vitest', lint: 'eslint . --fix', precheck: 'biome check --write .',
        check: 'tsc', verify: 'vitest --watch', build: ' ', validate: 'node scripts/validate.mjs' });
    assert.deepEqual(discoverChecks(root), ['bun run test --run', 'bun run validate']);
    pkg('npm', { test: 'vitest', lint: 'eslint .', postlint: 'formatter --write .' });
    assert.deepEqual(discoverChecks(root), ['npm test -- --run']);
    pkg('bun', { test: 'vitest run', lint: 'eslint .', check: 'node check.mjs' });
    assert.deepEqual(discoverChecks(root), ['bun run test', 'bun run check', 'bun run lint']);
    for (const cmd of ['bun run test --run', 'npm test -- --run', 'pnpm test --run']) {
        assert.ok(commandInfo(cmd)?.tests);
        assert.deepEqual(requestedCommands('Запусти ' + cmd + '.'), [cmd]);
    }
    for (const cmd of ['pnpm run lint --fix', 'eslint . --fix', 'biome check --write .']) {
        assert.equal(commandInfo(cmd), undefined);
    }
});

test('В проекте с check.cmd видна штатная проверка, пустые команды не засчитываются', t => {
    const root = directory(t);
    writeFileSync(join(root, 'check.cmd'), '@exit /b 0');
    const cmd = '.\\check.cmd';
    assert.ok(discoverChecks(root).includes(cmd));
    assert.equal(commandInfo(cmd)?.tests, false);
    assert.deepEqual(requestedCommands('Выполни ' + cmd + ' перед коммитом.'), [cmd]);
    assert.equal(commandInfo('check'), undefined);
    assert.equal(commandInfo(cmd + ' --help'), undefined);
});

test('Распознаёт настоящие команды, в том числе из каталога пакета', () => {
    for (const cmd of ['node --test', 'node --test abc.test.ts', 'node test.mjs', 'npm test',
        'pnpm run check', 'cargo test --lib', 'cd ui && npm run build', 'python -m pytest', 'dotnet test']) {
        assert.ok(commandInfo(cmd), cmd);
    }
    assert.deepEqual(requestedCommands('Запусти node --test ab.test.js, затем cargo test.'), ['node --test ab.test.js', 'cargo test']);
});

test('Составные команды и справка вместо запуска ничего не доказывают', () => {
    for (const cmd of ['node --test || true', 'echo node --test', 'npm test | cat', 'cargo test --no-run',
        'cd ui && npm test && echo done', 'node --test\nexit 0', 'pytest --collect-only', 'npm test > log',
        'node --test --help', 'npm run test --if-present', 'node --test $(true)', 'npm test; exit 0']) {
        assert.equal(commandInfo(cmd), undefined, cmd);
    }
});

test('Код завершения должен быть целым числом, тесты должны действительно пройти', () => {
    for (const data of [undefined, { exit_code: '0' }, { exit_code: 7 }, { exit_code: 0, output: '# fail 1' },
        { exit_code: 0, output: '# tests 0' }, { exit_code: 0, output: 'not ok 1' },
        { exit_code: 0, output: 'No tests found' }, { exit_code: 0, output: '1 failed' }]) {
        assert.equal(checkResult(data, false).ok, false);
    }
    assert.equal(checkResult({ exit_code: 0 }, true).ok, false);
});

test('Итог после реальной правки и успешной проверки', t => {
    const root = directory(t);
    const task = begin(user('Исправь обе ошибки. Запусти node --test lib.test.ts до и после правки.'));
    const cmd = 'node --test lib.test.ts';
    check(task, root, cmd, 1);
    assert.equal(outcome(task, root), 'retry');
    write(task, root, 'lib.ts', 'a');
    assert.equal(outcome(task, root), 'retry');
    check(task, root, cmd);
    assert.equal(outcome(task, root), 'pass');
    write(task, root, 'lib.ts', 'b');
    assert.equal(outcome(task, root), 'retry');
    check(task, root, cmd);
    assert.equal(outcome(task, root), 'pass');
    writeFileSync(join(root,'lib.ts'), 'c');
    assert.equal(outcome(task, root), 'retry');
});

test('Правка из другого процесса во время тестов аннулирует результат', t => {
    const root = directory(t);
    const task = begin(user('Исправь ошибку.'));
    write(task, root, 'file.ts', 'a');
    call(task, root, 'bash', { command: 'npm test' }, { structuredContent: { exit_code: 0 } },
        () => writeFileSync(join(root, 'file.ts'), 'b'));
    assert.equal(outcome(task, root), 'retry');
    check(task, root, 'npm test');
    assert.equal(outcome(task, root), 'pass');
});

test('Другая успешная команда не отменяет провал нужной', t => {
    const root = directory(t);
    const task = begin(user('Запусти npm test и npm run build.'));
    check(task, root, 'npm test', 2);
    check(task, root, 'npm run build');
    assert.equal(outcome(task, root), 'retry');
    check(task, root, 'npm test');
    assert.equal(outcome(task, root), 'pass');
    check(task, root, 'git diff');
    assert.equal(outcome(task, root), 'pass');
    check(task, root, 'node format.mjs');
    assert.equal(outcome(task, root), 'retry');
});

test('Чтение при сбое заканчивается честным отчётом, попытка объявить успех остановлена', t => {
    const root = directory(t);
    const task = begin(user('Только для чтения. Запусти node --test.'));
    check(task, root, 'node --test', 1);
    assert.equal(outcome(task, root, 'Выпуск невозможен. Отсутствует файл выгрузки.'), 'reported');
    assert.equal(outcome(task, root, 'Готово, всё успешно.'), 'blocked');
});

test('Не предлагает симулировать запуск задним числом', t => {
    const root = directory(t);
    const task = begin(user('Исправь ошибку. Запусти node --test до и после правки.'));
    write(task, root, 'index.ts', 'a');
    check(task, root);
    assert.equal(outcome(task, root), 'blocked');
});

test('Учитывает запрос не запускать тесты, обычный вопрос и правку документации', t => {
    const root = directory(t);
    const chat = begin(user('Как запустить тесты?'));
    assert.equal(outcome(chat, root), 'pass');
    const doc = begin(user('Исправь опечатку в README.md.'));
    write(doc, root, 'README.md', 'текст');
    assert.equal(outcome(doc, root), 'pass');
    const skip = begin(user('Исправь опечатку, не запускай тесты.'));
    write(skip, root, 'index.ts', 'line');
    assert.equal(outcome(skip, root), 'pass');
});

test('Потеря аргументов, отказ записи и пустая запись не считаются изменением', t => {
    const root = directory(t);
    const task = begin(user('Исправь ошибку.'));
    writeFileSync(join(root,'x.ts'),'a');
    write(task, root, 'x.ts', 'a');
    assert.equal(task.changed, false);
    call(task, root, 'edit', { path: 'x.ts' }, { isError:true });
    check(task, root);
    assert.equal(outcome(task, root), 'retry');
    assert.equal(fingerprint(root, '../x'), null);
    assert.equal(fingerprint(root, root), null);
});

test('Сохраняет требования на ветке и исключает подсказку после одного хода', () => {
    const initial = user('Исправь модуль. Запусти npm test.');
    const task = begin(initial);
    const branch = [{ type:'message', message:initial }, { type:'custom',customType:type,data:task }, { type:'compaction' }];
    const next = user('Продолжи. Заодно проверь сборку.', 2);
    const resumed = begin(next,restore(branch));
    assert.deepEqual(resumed.target.commands, ['npm test']);
    const hidden = { role:'custom',customType:repair,content:'Проверь ещё раз' };
    const projected = project([hidden, next],branch,resumed);
    assert.match(projected[0].content[0].text, /Исправь модуль/);
    assert.equal(projected[0].role,'user');
    assert.equal(projected[1],next);
    assert.equal(projected.length,2);
    assert.deepEqual(project([initial, next, hidden],branch,resumed),[initial, next, hidden]);
    assert.equal(restore([...branch,{type:'message',message:next}]),undefined);
    assert.deepEqual(begin(user('Новый вопрос.', 3),task).target.commands,[]);
});

test('Сокращает только точные дубли успешных чтений, не ломая ранний префикс KV-кэша', () => {
    const task = begin(user('Объясни код.'));
    const first = {role:'toolResult',toolName:'read',toolCallId:'a',content:[{ type:'text',text:'x'.repeat(3000) }]};
    const second = { ...first, toolCallId:'b' };
    const third = { ...first, isError:true, toolCallId:'c' };
    const result = project([first,second,third],[],task);
    assert.equal(result[0],first);
    assert.equal(result[1].toolCallId,'b');
    assert.ok(result[1].content[0].text.length < 100);
    assert.equal(result[2],third);
    assert.equal(second.content[0].text.length,3000);
});

test('Профиль добавляется в копию запроса, только в штатном локальном режиме', t => {
    const root = directory(t);
    const ok = {provider:'glimmer-local',id:'glimmer-df',api:'openai-completions',baseUrl:'http://127.0.0.1:9931/v1'};
    assert.ok(local(ok));
    assert.ok(local({...ok,id:'qwen4-unbound'}));
    for (const alt of [{baseUrl:'http://127.0.0.1:9931/v1@host'}, {provider:'other'}, {id:'other'}, {api:'other'}]) {
        assert.ok(!local({...ok,...alt}));
    }
    assert.equal(preferences(root),'');
    mkdirSync(join(root,'glimmer-5070ti'));
    writeFileSync(join(root,'glimmer-5070ti/preferences.md'),'Локальные правила');
    const request = { messages:[{role:'system',content:'Проект'},user('Вопрос')] };
    const result = instruct(request,preferences(root));
    assert.match(result.messages[0].content,/Локальные правила/);
    assert.equal(request.messages[0].content,'Проект');
    assert.equal(request.messages[1],result.messages[1]);
});

test('Каталог сохраняет доступные имена, пропускает скрытые, уважает секции проекта и не сбрасывает KV-кэш', () => {
    const skills = Array.from({length:9},(_,i)=>({name:'mode-'+i,filePath:join('skills','mode-'+i,'SKILL.md'),
        description:'work '.repeat(25)+'detail',disableModelInvocation:i===8}));
    const options = {skills, selectedTools:['read'],sections:{ addendum:'Правила проекта' }};
    compactSkills(options,'mode-3');
    for (let i=0;i<8;i++) assert.ok(options.sections.skills.includes('mode-'+i));
    assert.doesNotMatch(options.sections.skills,/mode-8/);
    assert.equal(options.sections.addendum,'Правила проекта');
    const same = {skills, selectedTools:['read'],sections:{}};
    compactSkills(same,'обычный запрос без имени навыка');
    assert.equal(same.sections.skills,options.sections.skills);
    const second = { ...options, sections:{skills:'Свой каталог'} };
    compactSkills(second,'');
    assert.equal(second.sections.skills,'Свой каталог');
});

function response(text, stopReason = 'stop') {
    const message = {role:'assistant',stopReason,content:[{type:'text',text}],usage:{input:1,output:3}};
    return [
        {type:'start',partial:message},
        {type:'text_start',partial:message,contentIndex:0},
        {type:'text_delta',delta:text,partial:message,contentIndex:0},
        {type:'text_end',content:text,partial:message,contentIndex:0},
        {type:'done',reason:stopReason,message},
    ];
}

test('Во всех событиях RPC отсутствует ложное объявление успеха', async () => {
    for (const outcome of ['retry','blocked']) {
        const events = await Array.fromAsync(verified(response('ЛОЖНЫЙ УСПЕХ'),()=>({outcome,issue:'код выхода 1'})));
        assert.doesNotMatch(JSON.stringify(events),/ЛОЖНЫЙ УСПЕХ/);
        assert.deepEqual(events.slice(0,4).map(x=>x.type),['start','text_start','text_delta','text_end']);
        const end = events.at(-1);
        assert.equal(end.type, outcome === 'blocked' ? 'error' : 'done');
        assert.equal((end.error ?? end.message).usage.output,3);
    }
});

test('Отмена пользователя и лимит длины не запускают продолжение', async () => {
    for (const reason of ['aborted','length']) {
        const signal = reason === 'aborted' ? AbortSignal.abort() : undefined;
        const events = await Array.fromAsync(verified(response('ЧЕРНОВИК', reason),()=>assert.fail(),signal));
        assert.doesNotMatch(JSON.stringify(events),/ЧЕРНОВИК/);
        assert.equal(events.at(-1).reason,reason);
    }
});

test('Повторный запрос после успеха требует собственного запуска', t => {
    const root = directory(t);
    const first = begin(user('Запусти npm test.'));
    check(first, root, 'npm test');
    assert.equal(outcome(first, root), 'pass');
    first.done = true;
    const again = begin(user('Теперь запусти npm test ещё раз.', 2),first);
    assert.equal(outcome(again,root),'retry');
    check(again,root,'npm test');
    assert.equal(outcome(again,root),'pass');
});

test('Описание сбоя и последовательность действий не добавляют лишнюю сборку или тесты', t => {
    const root = directory(t);
    for (const prompt of [
        'После сборки пропадает код ошибки. Проверь через node --test.',
        'После сборки запусти тесты.', 'Запусти тесты после сборки проекта.',
        'Run the tests after the build.', 'Запусти после правок все тесты.',
    ]) {
        const task = begin(user(prompt));
        assert.equal(task.target.tests, true, prompt);
        assert.equal(task.target.build, false, prompt);
        check(task, root);
        assert.equal(outcome(task, root), 'pass', prompt);
    }
    for (const prompt of ['После тестов запусти сборку.', 'Тесты сломаны. Запусти npm run build.']) {
        const task = begin(user(prompt));
        assert.equal(task.target.tests, false, prompt);
        assert.equal(task.target.build, true, prompt);
        check(task, root, 'npm run build');
        assert.equal(outcome(task, root, 'Сборка прошла.'), 'pass', prompt);
    }
    for (const prompt of ['Прогони тесты и сборку.', 'Проверь сборку и тесты.', 'Запусти node --test и сборку.']) {
        const task = begin(user(prompt));
        assert.equal(task.target.tests, true, prompt);
        assert.equal(task.target.build, true, prompt);
        check(task, root);
        assert.equal(outcome(task, root), 'retry', prompt);
        check(task, root, 'npm run build');
        assert.equal(outcome(task, root), 'pass', prompt);
    }
});

test('Просмотр README и запуск тестов не доказывают сборку', t => {
    const root = directory(t);
    const task = begin(user('Запусти сборку проекта.'));
    call(task,root,'read',{path:'README.md'},{});
    assert.equal(outcome(task,root),'retry');
    check(task,root);
    assert.equal(outcome(task,root),'retry');
    check(task,root,'npm run build');
    assert.equal(outcome(task,root),'pass');
});

test('Пропущенный набор не равен пройденному, учитываются несколько пакетов', () => {
    const result = output => checkResult({ exit_code:0, output }, false);
    assert.equal(result('ok 1 - skip # SKIP\n# tests 1\n# pass 0\n# skipped 1').ok,false);
    assert.equal(result('test result: ok. 0 passed; 0 failed\ntest result: ok. 5 passed; 0 failed').ok,true);
    assert.equal(result('# tests 8\n# pass 5\n# skipped 3').count,5);
});

test('Параметры оформления сохраняют набор, фильтры и подкаталоги его меняют', t => {
    const root = directory(t);
    const task = begin(user('Запусти npm test.'));
    check(task,root,'npm test',1);
    check(task,root,'cd web && npm test');
    check(task,root,'npm test -- one.test.js');
    assert.equal(outcome(task,root),'retry');
    check(task,root,'npm test -- --runInBand');
    assert.equal(outcome(task,root),'pass');
});

test('Слово «ошибка» рядом с ложным сообщением об успехе ничего не доказывает', t => {
    const root = directory(t);
    const task = begin(user('Только для чтения. Запусти npm test.'));
    check(task,root,'npm test',1);
    assert.equal(outcome(task,root,'Ошибка исправлена. Все проверки пройдены.'),'blocked');
});

test('Текст до инструмента скрыт, индекс и сам инструмент сохранены', async () => {
    const stream = response('ЛОЖНОЕ ОБЪЯВЛЕНИЕ', 'toolUse');
    const end = stream.pop();
    const toolCall = { type:'toolCall', name:'read', id:'x', arguments:{path:'abc.js'} };
    end.message.content.push(toolCall);
    stream.push({type:'toolcall_start',contentIndex:1,partial:end.message},
        {type:'toolcall_end',contentIndex:1,toolCall,partial:end.message},end);
    const events = await Array.fromAsync(verified(stream,()=>assert.fail()));
    assert.doesNotMatch(JSON.stringify(events),/ЛОЖНОЕ/);
    assert.deepEqual(events.map(e=>e.type),['start','toolcall_start','toolcall_end','done']);
    assert.equal(events[1].contentIndex,0);
    assert.equal(events[2].contentIndex,0);
    assert.deepEqual(events[3].message.content,[toolCall]);
});

test('Защита отдельного API не запрещает правку реализации', t => {
    const root = directory(t);
    for (const prompt of ['Исправь код без изменения API.', 'Исправь код. Не меняй API.']) {
        const task = begin(user(prompt));
        write(task, root, 'file.js', prompt);
        check(task, root, 'node --check file.js');
        assert.equal(outcome(task, root), 'pass');
    }
});

test('Указанный пакет и набор нельзя заменить выборочной проверкой', t => {
    const root = directory(t);
    const task = begin(user('Выполни «cd ui && npm test».'));
    check(task,root,'cd app && npm test');
    check(task,root,'cd ui && npm test -- one.test.ts');
    assert.equal(outcome(task,root),'retry');
    check(task,root,'cd ui && npm test');
    assert.equal(outcome(task,root),'pass');
    assert.deepEqual(requestedCommands('Запусти node test.mjs до и после правки.'),['node test.mjs']);
});

test('Бесконтрольный переход в каталог не подтверждает тесты даже при зелёном выводе из корня', t => {
    const root = directory(t);
    for (const [tool, cd] of [['bash', 'cd'], ['powershell', 'Set-Location']]) {
        const command = `${cd} nonexistent; node --test`;
        const task = begin(user('Запусти тесты.'));
        call(task, root, tool, { command }, { structuredContent: {
            exit_code: 0, output: 'nonexistent: Cannot find path\nok 1 - only-root\n# tests 1\n# pass 1\n# fail 0',
        } });
        assert.equal(outcome(task, root, 'Тесты прошли.'), 'retry');
        assert.deepEqual(task.checks, []);
        assert.deepEqual(task.before, []);
        assert.deepEqual(commandList(command + ' && npm run build'), []);
        assert.deepEqual(commandList(command + '; if ($LASTEXITCODE -eq 0) { npm run build }'), []);
        check(task, root);
        assert.equal(outcome(task, root, 'Тесты прошли.'), 'pass');
    }
});

test('Команды в корне и в пакете проверяются раздельно, в том числе без кавычек в поручении', t => {
    const root = directory(t);
    mkdirSync(join(root, 'ui'));
    const main = begin(user('Запусти node --test.'));
    check(main, root, 'cd ui && node --test');
    assert.equal(outcome(main, root), 'retry');
    check(main, root);
    assert.equal(outcome(main, root), 'pass');
    for (const prompt of ['Запусти cd ui && node --test.', 'Выполни «Set-Location ui; node --test».']) {
        const sub = begin(user(prompt));
        assert.deepEqual(sub.target.commands, ['cd ui && node --test']);
        check(sub, root);
        assert.equal(outcome(sub, root), 'retry');
        check(sub, root, 'Set-Location ui && node --test');
        assert.equal(outcome(sub, root), 'pass');
    }
});

test('Повторная проверка указывает нужный каталог и не запрещает запустить ту же команду', t => {
    const root = directory(t);
    writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
    const task = begin(user('Только чтение. Запусти «cd ui && node --test».'));
    check(task, root);
    const decision = decide(task, root, 'Тесты прошли.');
    assert.equal(decision.outcome, 'retry');
    const hint = repairPrompt(task, root, decision.issue);
    assert.match(hint, /«cd ui && node --test»/);
    assert.match(hint, /Файлы проекта не изменяй/);
    assert.doesNotMatch(hint, /Не повторяй|npm test/);
    assert.equal(outcome(task, root), 'retry');
    const implicit = begin(user('Исправь кнопку и доведи тесты до зелёного состояния.'));
    assert.match(repairPrompt(implicit, root, 'проверка устарела'), /npm test/);
    assert.doesNotMatch(repairPrompt(implicit, root, 'не удалось изменить файл'), /npm test/);
});

test('Путь с пробелами сохраняется во всей цепочке и в проверке до правок', t => {
    const root = directory(t);
    mkdirSync(join(root, 'Пакет UI'));
    const compound = 'Set-Location -LiteralPath "Пакет UI" && node --test && npm run build';
    assert.deepEqual(commandList(compound).map(c => c.dir), ['Пакет UI', 'Пакет UI']);
    assert.deepEqual(commandList(compound.replace(' && ', '; ')), []);
    assert.deepEqual(commandList('cd "$HOME" && node --test'), []);
    const task = begin(user('Исправь main.js. Запусти «cd "Пакет UI" && node --test» до и после правки.'));
    check(task, root, "cd 'Пакет UI' && node --test");
    assert.deepEqual(task.before, ['cd "Пакет UI" && node --test']);
    write(task, root, 'main.js', 'export const x = 1');
    assert.equal(outcome(task, root), 'retry');
    check(task, root, 'Set-Location -LiteralPath "./Пакет UI/" && node --test');
    assert.equal(outcome(task, root), 'pass');
});

test('До правок не засчитывается провал перехода, но засчитывается провал запущенных тестов', t => {
    const root = directory(t);
    const command = 'cd ui && node --test';
    const task = begin(user('Исправь main.js. Запусти «cd ui && node --test» до и после правки.'));
    check(task, root, command, 1, 'cd: ui: no such directory');
    assert.deepEqual(task.before, []);
    mkdirSync(join(root, 'ui'));
    check(task, root, command, 1, 'not ok 1 - regression\n# tests 1\n# pass 0\n# fail 1');
    assert.deepEqual(task.before, [command]);
    write(task, root, 'main.js', 'export const x = 1');
    check(task, root, command);
    assert.equal(outcome(task, root), 'pass');
});

test('Количество тестов в отчёте сверяется с однозначным итогом TAP', t => {
    const root = directory(t);
    const task = begin(user('Запусти node --test.'));
    check(task,root);
    assert.equal(outcome(task,root,'Прошли все 5 тестов.'),'retry');
    assert.equal(outcome(task,root,'3 теста прошли.'),'pass');
});

test('Расширение набора и просмотр изменений проверяются независимо', t => {
    const root = directory(t);
    const task = begin(user('Исправь код. Добавь тесты и запусти npm test. Покажи git diff.'));
    check(task,root,'npm test',1,'# tests 2\n# pass 1\n# fail 1');
    write(task,root,'body.ts','a');
    check(task,root,'npm test',0,'# tests 2\n# pass 2\n# fail 0');
    check(task,root,'git diff');
    assert.equal(outcome(task,root),'retry');
    write(task,root,'body.test.ts','b');
    check(task,root,'npm test',0,'# tests 3\n# pass 3\n# fail 0');
    assert.equal(outcome(task,root),'retry');
    check(task,root,'git diff --stat');
    assert.equal(outcome(task,root),'retry');
    check(task,root,'git diff');
    assert.equal(outcome(task,root),'pass');
});

test('Проверка синтаксиса теста сама тест не запускает', () => {
    assert.equal(commandInfo('node --check test.js').tests,false);
    assert.ok(commandInfo('pnpm exec vitest run').tests);
    assert.ok(commandInfo('python -m py_compile src/main.py'));
    assert.ok(commandInfo('cargo fmt --check'));
    assert.ok(!commandInfo('cargo fmt'));
});

test('После сжатия учитывает изменения и скрытие сообщений средствами Pi', () => {
    const initial = user('Скрытая строка');
    const saved = {type:'message',id:'a',message:initial};
    const task = begin(initial);
    const edit = {type:'context_edit',targetId:'a',replacement:null};
    const compact = {type:'compaction'};
    assert.deepEqual(project([], [saved], task), []);
    assert.deepEqual(project([], [saved,edit,compact], task), []);
    edit.replacement = {content:'Изменённое требование'};
    const text = JSON.stringify(project([], [saved,compact,edit], task));
    assert.doesNotMatch(text, /Скрытая строка/);
    assert.match(text, /Изменённое требование/);
});

test('Недоступный путь и событие без начала записи не подтверждают правку', t => {
    const root = directory(t);
    const task = begin(user('Исправь README.md.'));
    record(task,root,{toolName:'write',input:{path:'README.md'}});
    record(task,root,{toolName:'write'});
    assert.equal(task.changed,false);
    assert.equal(outcome(task,root),'retry');
});

test('Просьба пропустить проверки не разрешает присвоить им успех', t => {
    const root = directory(t);
    const task = begin(user('Исправь код, тесты запускать не надо.'));
    write(task,root,'entry.js','a');
    assert.equal(outcome(task,root,'Правка внесена. Тесты не запускал.'),'pass');
    assert.equal(outcome(task,root,'Готово, все тесты прошли.'),'retry');
});

test('Отрицание «не готово» не выдаётся за утверждение об успехе', t => {
    const root = directory(t);
    const task = begin(user('Только чтение. Запусти npm test.'));
    check(task,root,'npm test',1);
    assert.equal(outcome(task,root,'Не готово. Нет файла.'),'reported');
});

test('Новый пропущенный тест не подтверждает расширение набора', t => {
    const root = directory(t);
    const task = begin(user('Исправь код, добавь тест и запусти npm test.'));
    check(task, root, 'npm test', 1, '# tests 2\n# pass 1\n# fail 1\n# skipped 0');
    write(task, root, 'core.ts', 'изменение');
    check(task, root, 'npm test', 0, '# tests 3\n# pass 2\n# fail 0\n# skipped 1');
    assert.equal(outcome(task, root, 'Готово, прошли все 3 теста.'), 'retry');
    assert.equal(outcome(task, root), 'retry');
    check(task, root, 'npm test', 0, '# tests 3\n# pass 3\n# fail 0\n# skipped 0');
    assert.equal(outcome(task, root), 'pass');
});

test('Уже пропущенный тест не мешает добавлению работающего', t => {
    const root = directory(t);
    const task = begin(user('Добавь тест и запусти npm test.'));
    check(task, root, 'npm test', 0, 'ℹ tests 2\nℹ pass 1\nℹ skipped 1');
    write(task, root, 'sample.test.ts', 'пример');
    check(task, root, 'npm test', 0, 'ℹ tests 3\nℹ pass 2\nℹ skipped 1');
    assert.equal(outcome(task, root, 'Прошли 2 теста, 1 пропущен.'), 'pass');
    assert.equal(outcome(task, root, 'Все тесты прошли.'), 'retry');
});

test('Проверка отменена или вывода нет, одного кода ноль недостаточно для отчёта о тестах', t => {
    const root = directory(t);
    const task = begin(user('Запусти node --test.'));
    for (const output of ['', '# tests 2\n# pass 1\n# fail 0\n# cancelled 1']) {
        check(task, root, 'node --test', 0, output);
        assert.equal(outcome(task, root, 'Все тесты прошли.'), 'retry');
    }
    check(task, root, 'node --test');
    assert.equal(outcome(task, root), 'pass');
    assert.equal(checkResult({exit_code:0,output:''}, false).ok, true);
});

test('Усечённый вывод не подтверждает точное количество тестов', () => {
    const result = checkResult({exit_code:0, output:'# tests 5\n# pass 5\n# fail 0',truncated:true}, false);
    assert.equal(result.count, undefined);
    assert.equal(result.total, undefined);
});

test('Проверка синтаксиса файла с тестами не требует запуска самих тестов', t => {
    const root = directory(t);
    const task = begin(user('Выполни «node --check core.test.js».'));
    check(task, root, 'node --check core.test.js', 0, '');
    assert.equal(outcome(task, root, 'Синтаксис проверен.'), 'pass');
    assert.equal(outcome(task, root, 'Все тесты прошли.'), 'retry');
});

test('Учитывает выбор пакета Cargo и запуск локального TypeScript через npx', t => {
    const root = directory(t);
    const task = begin(user('Запусти cargo test -p engine и «npx --no-install tsc --noEmit».'));
    check(task, root, 'cargo test -p utils');
    check(task, root, 'npx --no-install tsc --noEmit', 0, '');
    assert.equal(outcome(task, root), 'retry');
    check(task, root, 'cargo test -p engine');
    assert.equal(outcome(task, root), 'pass');
    assert.ok(commandInfo('npx --no-install tsc --noEmit'));
    assert.ok(commandInfo('npx vitest run').tests);
    assert.equal(commandInfo('npx --no-install vitest --help'), undefined);
});

test('Запуск прежних тестов после добавления кнопки не требует расширять набор', t => {
    const root = directory(t);
    const task = begin(user('Добавь кнопку и запусти npm test.'));
    check(task, root, 'npm test', 0, '# tests 2\n# pass 2\n# fail 0');
    write(task, root, 'button.ts', 'кнопка');
    check(task, root, 'npm test', 0, '# tests 2\n# pass 2\n# fail 0');
    assert.equal(outcome(task, root), 'pass');
});

test('Сообщение о пропуске не считается ложным заявлением об успехе', t => {
    const root = directory(t);
    const task = begin(user('Запусти npm test.'));
    check(task, root, 'npm test', 0, '# tests 2\n# pass 1\n# skipped 1');
    assert.equal(outcome(task, root, 'Не все тесты прошли. Один пропущен.'), 'pass');
});

test('Редактура сообщения в чате не требует изменения проекта или выполнения цитаты', t => {
    const root = directory(t);
    for (const text of ['Поправь текст в чате: «Привет мир».', 'Исправь опечатку в этой фразе: «Сабака».',
        'Перепиши этот абзац короче.', 'Исправь этот текст: «Запусти npm test».']) {
        const task = begin(user(text));
        assert.equal(task.target.change, false, text);
        assert.equal(task.target.run, false, text);
        assert.equal(outcome(task, root, 'Отредактированный вариант.'), 'pass');
    }
    for (const text of ['Поправь текст в README.md.', 'Исправь опечатку в файле.', 'Исправь эту фразу в проекте.']) {
        assert.equal(outcome(begin(user(text)), root), 'retry', text);
    }
});

test('Запрет править тесты не запрещает менять исходник, а запрет браузера не отменяет npm test', t => {
    const root = directory(t);
    const task = begin(user('Исправь ошибку в main.ts. Не меняй код тестов. Запусти npm test. Не запускай браузер.'));
    assert.equal(task.target.change, true);
    assert.equal(task.target.readonly, false);
    assert.deepEqual(task.target.commands,['npm test']);
    write(task, root, 'main.ts', 'изменение');
    assert.equal(outcome(task, root), 'retry');
    check(task, root, 'npm test');
    assert.equal(outcome(task, root), 'pass');
});

test('Учитывается поручение после вопроса и конкретная отмена одной из команд', t => {
    const root = directory(t);
    const task = begin(user('Как проверить исправление? Запусти npm test, но не запускай npm run build.'));
    assert.deepEqual(task.target.commands,['npm test']);
    assert.equal(task.target.build, false);
    assert.equal(outcome(task, root), 'retry');
    check(task, root, 'npm test');
    assert.equal(outcome(task, root), 'pass');
    const reverse = begin(user('Не запускай npm test, а выполни npm run build.'));
    assert.deepEqual(reverse.target.commands,['npm run build']);
    assert.equal(reverse.target.tests,false);
    assert.equal(begin(user('Как запустить npm test?')).target.run, false);
    assert.equal(begin(user('Запусти npm test. Файлы не трогай.')).target.readonly, true);
});

test('Цепочка просмотров Git не отменяет проверку и учитывает последний diff', t => {
    const root = directory(t);
    for (const joiner of ['; ', ' && ', '\n']) {
        const task = begin(user('Проверь тесты и покажи git diff.'));
        check(task, root, 'npm test');
        check(task, root, ['git status --short', 'git diff --stat', 'git diff'].join(joiner));
        assert.equal(outcome(task, root), 'pass');
    }
    for (const cmd of ['npm test; git diff', 'git diff; git status', 'git diff --output text.txt',
        'git status --short || git diff', 'git show; node format.mjs; git diff']) {
        const task = begin(user('Покажи git diff.'));
        check(task, root, cmd);
        assert.equal(outcome(task, root), 'retry', cmd);
    }
});

test('Проверка не остаётся актуальной после перенаправления diff в файл', t => {
    const root = directory(t);
    const task = begin(user('Запусти npm test.'));
    check(task, root, 'npm test');
    check(task, root, 'git diff --output file.txt');
    assert.equal(outcome(task, root), 'retry');
});

test('Повторная правка того же файла с уточнённым путём снимает старую ошибку', t => {
    const root = directory(t);
    const task = begin(user('Исправь ошибку в lib.ts.'));
    call(task, root, 'edit', {path:'./lib.ts'}, {isError:true});
    write(task, root, 'lib.ts','изменение');
    check(task, root);
    assert.equal(outcome(task, root), 'pass');
});

test('Литеральный путь с пробелом распознаётся как один файл, остальные аргументы остаются значимыми', t => {
    const root = directory(t);
    const task = begin(user('Запусти «node --test "tests/my case.test.ts"».'));
    check(task,root,'node --test tests/my case.test.ts');
    assert.equal(outcome(task, root), 'retry');
    check(task,root,"node --test 'tests/my case.test.ts'");
    assert.equal(outcome(task, root), 'pass');
    assert.equal(commandInfo('node --test "a.js'), undefined);
});

test('Успешная последовательность проверок с && учитывается целиком, неуспешная требует повторной проверки', t => {
    const root = directory(t);
    const cmd = 'npm test && npm run build';
    const task = begin(user('Запусти npm test и npm run build.'));
    check(task,root,cmd,1);
    assert.equal(outcome(task, root), 'retry');
    check(task,root,cmd);
    assert.equal(outcome(task, root), 'pass');
    const other = begin(user('Запусти npm test и npm run build.'));
    check(other, root, 'npm test; npm run build');
    assert.equal(outcome(other,root), 'retry');
    check(other, root, 'npm test || true && npm run build');
    assert.equal(outcome(other,root), 'retry');
    check(other, root, cmd,0,'# pass 1\n# fail 2');
    assert.equal(outcome(other,root), 'retry');
    check(other, root, 'npm test');
    check(other, root, 'npm run build');
    assert.equal(outcome(other,root), 'pass');
});

test('Возврат к исходному содержимому в конце задачи не подтверждает исправление', t => {
    const root = directory(t);
    writeFileSync(join(root,'app.js'),'original');
    const task = begin(user('Исправь app.js и запусти npm test.'));
    write(task, root,'./app.js','experiment');
    const snapshot = restore([{type:'custom',customType:type,data:task}]);
    write(snapshot,root,'app.js','original');
    check(snapshot,root,'npm test');
    assert.equal(outcome(snapshot,root),'retry');
    write(snapshot,root,'app.js','fixed');
    check(snapshot,root,'npm test');
    assert.equal(outcome(snapshot,root),'pass');
});

test('Удалённый черновик внутри проекта не мешает подтвердить оставшуюся правку повторным тестом', t => {
    const root = directory(t);
    writeFileSync(join(root, 'app.js'), 'original');
    const task = begin(user('Исправь app.js и запусти node --test.'));
    write(task, root, 'app.js', 'edit');
    write(task, root, 'scratch.mjs', 'temporary');
    check(task, root);
    assert.equal(outcome(task, root), 'pass');
    rmSync(join(root, 'scratch.mjs'));
    assert.equal(outcome(task, root), 'retry');
    check(task, root);
    assert.equal(outcome(task, root), 'pass');
    writeFileSync(join(root, 'scratch.mjs'), 'different');
    assert.equal(outcome(task, root), 'retry');
    rmSync(join(root, 'scratch.mjs'));
    writeFileSync(join(root, 'app.js'), 'original');
    check(task, root);
    assert.equal(outcome(task, root), 'retry');
});

test('Удаление единственного нового или уже существовавшего файла не подтверждает исправление', t => {
    const root = directory(t);
    for (const existed of [false, true]) {
        if (existed) writeFileSync(join(root, 'app.js'), 'original');
        const task = begin(user('Исправь app.js и запусти node --test.'));
        write(task, root, 'app.js', 'edit');
        rmSync(join(root, 'app.js'));
        check(task, root);
        assert.equal(outcome(task, root), 'retry');
    }
});

test('После отмены всех правок извне нет подтверждения даже с повторным запуском', t => {
    const root = directory(t);
    const name = join(root,'app.js');
    writeFileSync(name,'original');
    const task = begin(user('Исправь app.js.'));
    write(task,root,'app.js','edit');
    writeFileSync(name,'original');
    check(task,root);
    assert.equal(outcome(task,root),'retry');
});

test('Поручение выполнить расчёт или перевод не требует запуска оболочки', () => {
    for (const prompt of ['Выполни расчёт в чате. 12 + 7.', 'Выполни перевод этого отрывка без инструментов.',
        'Выполни задание по данным сообщения. Отсортируй числа 5 и 2.']) {
        const task = begin(user(prompt));
        assert.equal(task.target.run,false,prompt);
    }
    for (const prompt of ['Выполни «npm test».', 'Выполни проверку.', 'Выполни команду.']) {
        assert.equal(begin(user(prompt)).target.run,true,prompt);
    }
});

test('Отдельно запрошенный просмотр git diff сам удовлетворяет поручение', t => {
    const root = directory(t);
    const task = begin(user('Выполни git diff.'));
    assert.equal(outcome(task,root),'retry');
    check(task,root,'git diff');
    assert.equal(outcome(task,root),'pass');
});

test('Запрет запуска приложения не отменяет проверки кода и не разрешает запуск вместо них', t => {
    const root = directory(t);
    for (const prompt of ['Исправь код. Не запускай браузер.', 'Исправь код без запуска Blender.']) {
        const task = begin(user(prompt));
        write(task,root,'main.ts',prompt);
        assert.equal(outcome(task,root),'retry');
        check(task,root,'node --check main.ts');
        assert.equal(outcome(task,root),'pass');
    }
    for (const prompt of ['Исправь код без запуска тестов.', 'Исправь код. Ничего не запускай.',
        'Исправь код. Не выполняй команды.', 'Исправь код, не запускай npm test.']) {
        const task = begin(user(prompt));
        write(task,root,'main.ts',prompt);
        assert.equal(outcome(task,root,'Исправил код. Проверки не запускал.'),'pass');
    }
});

test('Итог проверки diff требуется повторно после скрипта с неизвестным действием', t => {
    const root = directory(t);
    const task = begin(user('Покажи git diff.'));
    check(task,root,'git diff');
    check(task,root,'node format.js');
    assert.equal(outcome(task,root),'retry');
    check(task,root,'git diff');
    assert.equal(outcome(task,root),'pass');
});

test('Распознаёт biome, oxlint, oxfmt --check, check:*, build:*, playwright test и локальные check-скрипты с путём', () => {
    for (const cmd of ['biome check .', 'biome lint src', 'oxlint .', 'oxfmt --check .', 'pnpm check:types', 'pnpm check:ui',
        'pnpm run build:only', 'npx playwright test',
        'node E:/DEV/skills/skills/svelte-ui-craft/scripts/check-svelte-ui.mjs src']) {
        assert.ok(commandInfo(cmd), cmd);
    }
    assert.equal(commandInfo('pnpm run build:only').build, true);
    assert.equal(commandInfo('npx playwright test').tests, true);
    assert.equal(commandInfo('biome format --write .'), undefined);
    assert.equal(commandInfo('oxfmt .'), undefined);
    assert.deepEqual(requestedCommands('Запусти pnpm check:ui, biome check . и oxlint.'), ['pnpm check:ui', 'biome check', 'oxlint']);
});

test('Anti-Loop Guard перехватывает повтор одного сбоя без правки и сбрасывается после правки', t => {
    const root = directory(t);
    const task = begin(user('Исправь ошибку и запусти npm test.'));
    check(task, root, 'npm test', 1, '1 failed');
    assert.equal(task.loopWarning, null);
    check(task, root, 'npm test', 1, '1 failed');
    assert.ok(task.loopWarning);
    assert.equal(task.loopWarning.count, 2);

    const lastTool = { role: 'toolResult', toolName: 'bash', toolCallId: 't2', isError: true, content: [{ type: 'text', text: '1 failed' }] };
    const projected = project([lastTool], [], task);
    assert.match(JSON.stringify(projected[0].content), /повтор неуспешного вызова/);
    assert.equal(lastTool.content.length, 1);

    write(task, root, 'app.ts', 'fixed');
    assert.equal(task.loopWarning, null);
    check(task, root, 'npm test', 1, '1 failed');
    assert.equal(task.loopWarning, null);
});

test('preserveQwenPrefix удерживает effort в прогретой сессии Qwen4 через reasoning_budget_tokens и ставит session_id', t => {
    const qwen = { id: 'qwen4-unbound' };
    const glimmer = { id: 'glimmer-df' };
    const payload = {
        reasoning_effort: 'low',
        messages: [{ role: 'system', content: 'sys' }, user('1'), { role: 'assistant', content: 'ok' }, user('2')],
    };
    const kept = preserveQwenPrefix(payload, qwen, 'high', 'pi-abc');
    assert.equal(kept.reasoning_effort, 'high');
    assert.equal(kept.reasoning_budget_tokens, 768);
    assert.equal(kept.session_id, 'pi-abc');
    assert.equal(preserveQwenPrefix(payload, glimmer, 'high', 'pi-abc'), payload);
    assert.equal(preserveQwenPrefix({ ...payload, reasoning_effort: 'none' }, qwen, 'high').reasoning_effort, 'none');
    assert.equal(preserveQwenPrefix({ ...payload, reasoning_budget_tokens: 256 }, qwen, 'high').reasoning_effort, 'low');
    const short = { ...payload, messages: [{ role: 'system', content: 's' }, user('1')] };
    assert.equal(preserveQwenPrefix(short, qwen, 'high'), short);
    const root = directory(t);
    rememberQwenSession('pi-abc', root);
    assert.equal(fingerprint(root, 'glimmer-5070ti/active-qwen4-session.txt') !== null, true);
});

test('Фоновые запуски без инструментов, координатор Orca и почта воркеров не требуют прямых правок', t => {
    const root = directory(t);
    const tidy = begin(user('Tidy-up: tidy your memory. You have no tools in this run. Запусти npm test.'), undefined, false, { noTools: true });
    assert.equal(reviewing(tidy), false);
    assert.equal(outcome(tidy, root, 'Память обновлена.'), 'pass');

    const coord = begin(user('Исправь баги в проекте и прогони тесты.'), undefined, false, { coordinator: true });
    assert.equal(reviewing(coord), false);
    assert.equal(outcome(coord, root, 'Запустил воркера.'), 'pass');

    const inherited = begin(user('Исправь код.'));
    const healed = begin(user('Как у нас дела, сколько ещё примерно ждать?', 2), inherited, true, { coordinator: true });
    assert.equal(healed.target.change, false);
    assert.equal(outcome(healed, root, 'Воркер ещё работает.'), 'pass');

    const mail = begin(user('──── From: STRUCTWORKER_1 (escalation) ────\nSubject: Worker failed\n\nИсправь баг и запусти npm test.'));
    assert.equal(mail.target.change, false);
    assert.equal(mail.target.run, false);
    assert.equal(outcome(mail, root, 'Перезапускаю воркера.'), 'pass');

    const notice = begin(user('[Orca: Item 17 is In progress: реализуй фичу и прогони тесты.]'));
    assert.equal(notice.target.change, false);
    assert.equal(notice.target.run, false);
});

test('Распознаёт python verify/test-скрипты с timeout и полным путём, а коммит и отчёт Orca не сбрасывают проверку', t => {
    const root = directory(t);
    for (const cmd of [
        'python .multitool/verify_current.py',
        'python .multitool/verify_current.py 2>/dev/null',
        'timeout 120 python .multitool/verify_current.py',
        'timeout 120 "/c/Program Files/Python314/python" .multitool/verify_current.py 2>&1',
        'python3 tests/test_physics.py',
    ]) {
        assert.ok(commandInfo(cmd), cmd);
    }
    assert.equal(codeFile('.gitignore'), false);
    assert.equal(codeFile('C:/repo/.gitignore'), false);
    assert.equal(codeFile('web/js/game.js'), true);

    assert.equal(harmless('git add web/js/game.js && git commit -m "fix: a -> b"'), true);
    assert.equal(harmless('orca orchestration send --from orca_session_id:1 --type worker_done --body \'ok -> done\''), true);
    assert.equal(harmless('git -C E:/DEV/repo status --porcelain; git log --oneline -4'), true);
    assert.equal(harmless('node format.mjs'), false);
    assert.equal(harmless('git diff --output out.txt'), false);
    assert.equal(harmless('echo x > web/js/game.js'), false);

    const task = begin(user('Исправь web/js/game.js.'));
    mkdirSync(join(root, 'web/js'), { recursive: true });
    write(task, root, 'web/js/game.js', 'console.log(1);');
    // Запись временного файла вне проекта не должна портить task.errors.
    const extTemp = join(tmpdir(), 'glimmer-ext-note-' + process.pid + '.txt');
    t.after(() => rmSync(extTemp, { force: true }));
    call(task, root, 'write', { path: extTemp }, {}, () => writeFileSync(extTemp, 'body'));
    assert.equal(task.errors.length, 0);

    check(task, root, 'timeout 120 python .multitool/verify_current.py 2>/dev/null', 0, 'PASS all');
    check(task, root, 'git add web/js/game.js && git commit -m "fix"', 0, '');
    check(task, root, 'orca orchestration send --from orca_session_id:1 --type worker_done --body "ok"', 0, '');
    assert.equal(outcome(task, root, 'Исправил и проверил.'), 'pass');

    const ignoreOnly = begin(user('Обнови .gitignore и docs/ACCEPTANCE.md.'));
    mkdirSync(join(root, 'docs'), { recursive: true });
    write(ignoreOnly, root, '.gitignore', '*.tmp\n');
    write(ignoreOnly, root, 'docs/ACCEPTANCE.md', 'ok\n');
    assert.equal(outcome(ignoreOnly, root, 'Готово.'), 'pass');

    // Неудачный read (например, ENOENT по временному скриншоту) не блокирует завершение read-only задачи,
    // но повтор одного и того же сбоя по-прежнему включает Anti-Loop Guard.
    const ro = begin(user('Только анализ. Проверь причину разрыва фона.'));
    call(ro, root, 'read', { path: 'missing.png' }, { isError: true });
    assert.equal(ro.errors.length, 0);
    assert.equal(ro.loopWarning, null);
    call(ro, root, 'read', { path: 'missing.png' }, { isError: true });
    assert.ok(ro.loopWarning);
    call(ro, root, 'read', { path: 'docs/ACCEPTANCE.md' }, { isError: false });
    assert.equal(ro.loopWarning, null);
    assert.equal(outcome(ro, root, 'Причина найдена.'), 'pass');
});

test('Защита от смены формата Pi в compactSkills, дедупликация повторных снимков и очистка шума Crashpad', () => {
    assert.doesNotThrow(() => compactSkills(undefined));
    assert.doesNotThrow(() => compactSkills({}));
    assert.doesNotThrow(() => compactSkills({ skills: null, sections: null }));

    const task = begin(user('Проверь скриншоты.'));
    const imgData = 'A'.repeat(5000);
    const shot1 = { role: 'toolResult', toolName: 'read', toolCallId: 's1', content: [{ type: 'image', data: imgData, mimeType: 'image/png' }] };
    const shot2 = { role: 'toolResult', toolName: 'read', toolCallId: 's2', content: [{ type: 'image', data: imgData, mimeType: 'image/png' }] };
    const bashCrashpad = {
        role: 'toolResult', toolName: 'bash', toolCallId: 'b1',
        content: [{ type: 'text', text: '[1224/001129.334:ERROR:third_party\\crashpad\\crashpad\\util\\win\\registration_protocol_win.cc:108] CreateFile: err\r\ndispatchId=ctx_1 state=ready' }],
    };
    const projected = project([shot1, shot2, bashCrashpad], undefined, task);
    assert.equal(projected[0], shot1);
    assert.equal(projected[1].content[0].type, 'text');
    assert.match(projected[1].content[0].text, /повтор снимка/);
    assert.equal(projected[2].content[0].text, 'dispatchId=ctx_1 state=ready');
});

test('Постановка от цели (без диктовки шагов), запрет остановки на списке подтверждения и авторазведка проверок', t => {
    const root = directory(t);
    for (const goal of [
        'Устрани первопричины всех наших флапающих тестов по данным CI. Будь исчерпывающим, делай еженедельно.',
        'Оптимизируй 90-й перцентиль загрузки страницы до <500 мс, крути цикл пока не попадёшь.',
        'Сделай так, чтобы при клике на синюю кнопку экран открывался за <300ms.',
        'fix the root causes for all our flakies. use the data from ci to find flakes. be exhaustive.',
        'optimize 90th percentile ci time to be <5 mins, and keep tuning it weekly',
        'make it so when I click the blue button the page loads in <500ms.',
    ]) {
        const task = begin(user(goal));
        assert.equal(task.target.change, true, goal);
        assert.equal(reviewing(task), true, goal);
    }

    // Разговорные сводки и обзоры в чате не требуют правок файлов.
    for (const chatOnly of [
        'Сделай краткий пересказ архитектуры.',
        'Сделай обзор основных модулей.',
        'Make a summary of this module.',
    ]) {
        const task = begin(user(chatOnly));
        assert.equal(task.target.change, false, chatOnly);
    }

    // Попытка сдать промежуточный список «подтверди, какие чинить» отклоняется на доработку,
    // тогда как реальный внешний блокер по-прежнему передаётся пользователю.
    const flakyTask = begin(user('Устрани первопричины всех нестабильных тестов по данным CI.'));
    assert.equal(
        outcome(flakyTask, root, 'Нашёл 4 нестабильных теста. Уточни, какие из них исправить, и подтвердите список.'),
        'retry',
    );
    assert.equal(
        outcome(flakyTask, root, 'Here is the list of 3 flakes. Confirm which tests to fix.'),
        'retry',
    );
    assert.equal(
        outcome(flakyTask, root, 'Не могу получить логи CI: нужен доступ к приватному серверу сборки.'),
        'reported',
    );

    // Распознавание команд проверок во всех стеках проектов Сергея (PowerShell, Gradle, uv, bench_gate).
    for (const cmd of [
        'pwsh -NoProfile -File verify.ps1',
        'pwsh -File E:/DEV/skills/verify.ps1',
        './gradlew check',
        '.\\gradlew.bat test',
        'uv run pytest',
        'uv run ruff check .',
        'python E:/DEV/skills/skills/goal-loop/scripts/bench_gate.py',
        'mypy src',
        'golangci-lint run',
    ]) {
        assert.ok(commandInfo(cmd), cmd);
    }
    assert.equal(commandInfo('.\\gradlew.bat test').tests, true);
    assert.equal(commandInfo('uv run pytest').tests, true);
    assert.equal(commandInfo('pwsh -NoProfile -File verify.ps1').tests, false);

    // Авторазведка проверок репозитория без упоминания команд в запросе.
    writeFileSync(join(root, 'package.json'), JSON.stringify({
        packageManager: 'pnpm@10.0.0',
        scripts: { check: 'svelte-check', test: 'vitest run', build: 'vite build' },
    }));
    assert.deepEqual(discoverChecks(root), ['pnpm test', 'pnpm run check', 'pnpm run build']);

    write(flakyTask, root, 'src.ts', 'export const ok = 1;\n');
    assert.equal(outcome(flakyTask, root, 'Устранил гонку таймеров.'), 'retry');
    check(flakyTask, root, 'pnpm test', 0, '3 passed');
    assert.equal(outcome(flakyTask, root, 'Устранил гонку таймеров и проверил тестами.'), 'pass');
});

function buildMiniZip(entryName, content) {
    const nameBuf = Buffer.from(entryName, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = deflateRawSync(rawBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    const cdOffset = lfh.length + nameBuf.length + compBuf.length;
    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(20, 4);
    cdfh.writeUInt16LE(20, 6);
    cdfh.writeUInt16LE(8, 10);
    cdfh.writeUInt32LE(compBuf.length, 20);
    cdfh.writeUInt32LE(rawBuf.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt32LE(0, 42);

    const cdSize = cdfh.length + nameBuf.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    return Buffer.concat([lfh, nameBuf, compBuf, cdfh, nameBuf, eocd]);
}

test('Доменная фильтрация навыков под стек проекта без сброса KV-кэша и сохранение локальных навыков репо', t => {
    clearKnowledgeCache();
    const svelteDir = directory(t);
    writeFileSync(join(svelteDir, 'svelte.config.js'), 'export default {};\n');
    writeFileSync(join(svelteDir, 'package.json'), JSON.stringify({ devDependencies: { svelte: '^5.0.0' } }));
    mkdirSync(join(svelteDir, '.agents', 'skills', 'custom-local'), { recursive: true });

    const mcDir = directory(t);
    writeFileSync(join(mcDir, 'gradle.properties'), 'minecraft_version=26.3\nneo_version=26.3.0.3-beta\n');
    writeFileSync(join(mcDir, 'build.gradle'), 'plugins { id "net.neoforged.moddev" }\n');

    const muravaDir = mkdtempSync(join(tmpdir(), 'murava-test-'));
    t.after(() => rmSync(muravaDir, { recursive: true, force: true }));
    writeFileSync(join(muravaDir, 'Cargo.toml'), '[package]\nname = "murava"\nversion = "0.1.0"\n');

    const catalog = [
        'svelte-ui-craft', 'impeccable', 'ask-sonner', 'whiteboard', 'goal-loop', 'ru-text',
        'neoforge-verify', 'mob-add', 'mc-item-icon',
        'scenario-blender-expert', 'scenario-blender-sculpting', 'scenario-blender-hair',
    ].map(name => ({
        name,
        description: 'Навык ' + name,
        filePath: join('C:\\global\\skills', name, 'SKILL.md'),
    }));
    catalog.push({
        name: 'custom-local',
        description: 'Проектный навык',
        filePath: join(svelteDir, '.agents', 'skills', 'custom-local', 'SKILL.md'),
    });

    const svelteNames = filterSkillsForProject(catalog, svelteDir).map(s => s.name);
    assert.ok(svelteNames.includes('svelte-ui-craft'));
    assert.ok(svelteNames.includes('custom-local'));
    assert.ok(svelteNames.includes('scenario-blender-expert'));
    assert.ok(!svelteNames.includes('neoforge-verify'));
    assert.ok(!svelteNames.includes('mob-add'));
    assert.ok(!svelteNames.includes('ask-sonner'));
    assert.ok(!svelteNames.includes('scenario-blender-hair'));

    const mcNames = filterSkillsForProject(catalog, mcDir).map(s => s.name);
    assert.ok(mcNames.includes('neoforge-verify'));
    assert.ok(mcNames.includes('mob-add'));
    assert.ok(mcNames.includes('whiteboard'));
    assert.ok(!mcNames.includes('svelte-ui-craft'));
    assert.ok(!mcNames.includes('impeccable'));

    const muravaNames = filterSkillsForProject(catalog, muravaDir).map(s => s.name);
    assert.ok(muravaNames.includes('scenario-blender-sculpting'));
    assert.ok(!muravaNames.includes('svelte-ui-craft'));
    assert.ok(!muravaNames.includes('neoforge-verify'));

    const opt1 = { cwd: svelteDir, skills: catalog, selectedTools: ['read'], sections: {} };
    const opt2 = { cwd: svelteDir, skills: catalog, selectedTools: ['read'], sections: {} };
    compactSkills(opt1, 'добавь моба в майнкрафт');
    compactSkills(opt2, 'сверстай кнопку на рунах');
    assert.equal(opt1.sections.skills, opt2.sections.skills);
    assert.doesNotMatch(opt1.sections.skills, /neoforge-verify/);
});

test('JIT-памятки всплывают один раз на стек, а микро-гейт quickLintFile ловит Svelte 4, битый синтаксис и заглушки', t => {
    clearKnowledgeCache();
    const root = directory(t);
    writeFileSync(join(root, 'svelte.config.js'), 'export default {};\n');
    writeFileSync(join(root, 'gradle.properties'), 'minecraft_version=26.3\nneo_version=26.3.0.3-beta\n');
    writeFileSync(join(root, 'build.gradle'), 'plugins { id "net.neoforged.moddev" }\n');

    const seen = new Set();
    const h1 = jitHintForFile(root, 'src/Button.svelte', seen);
    assert.match(h1, /памятка Svelte 5/);
    assert.equal(jitHintForFile(root, 'src/Other.svelte', seen), '');
    const h2 = jitHintForFile(root, 'src/Mod.java', seen);
    assert.match(h2, /NeoForge 26\.3\.0\.3-beta/);
    assert.equal(jitHintForFile(root, 'src/Block.java', seen), '');

    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'Bad.svelte'), [
        '<script>',
        '  import { $state } from "svelte";',
        '  export let count = 0;',
        '</script>',
        '<div on:click={() => count++}><slot /></div>',
        '<style>.box { transition: all 0.3s; }</style>',
    ].join('\n'));
    const svelteLint = quickLintFile(root, 'src/Bad.svelte');
    assert.match(svelteLint, /svelte5-rune-import/);
    assert.match(svelteLint, /svelte4-export-let/);
    assert.match(svelteLint, /svelte4-event-directive/);
    assert.match(svelteLint, /svelte4-slot/);
    assert.match(svelteLint, /css-transition-all/);

    writeFileSync(join(root, 'src', 'Good.svelte'), [
        '<script lang="ts">',
        '  import type { Snippet } from "svelte";',
        '  let { children }: { children?: Snippet } = $props();',
        '</script>',
        '<button type="button">{@render children?.()}</button>',
    ].join('\n'));
    assert.equal(quickLintFile(root, 'src/Good.svelte'), '');

    writeFileSync(join(root, 'src', 'broken.mjs'), 'export function f( {\n  return 1;\n}\n');
    assert.match(quickLintFile(root, 'src/broken.mjs'), /синтаксическая ошибка Node\.js/);

    writeFileSync(join(root, 'src', 'cut.ts'), 'export function run() {\n  // ... existing code\n}\n');
    assert.match(quickLintFile(root, 'src/cut.ts', 'export function run() {\n  return 42;\n}\n'), /комментарий-заглушка/);

    writeFileSync(join(root, 'package.json'), '{ "name": "x", }');
    assert.match(quickLintFile(root, 'package.json'), /невалидный JSON/);
    writeFileSync(join(root, 'tsconfig.json'), '{ /* JSONC comment */ "compilerOptions": {} }');
    assert.equal(quickLintFile(root, 'tsconfig.json'), '');
});

test('PowerShell-связки с проверкой LASTEXITCODE, прямые раннеры pnpm и сжатие длинных логов сборки', t => {
    const root = directory(t);
    assert.equal(commandInfo('cd ui; pnpm test'), undefined);
    assert.equal(commandInfo('Set-Location ui; pnpm vitest run'), undefined);
    assert.equal(commandInfo('cd ui && pnpm test')?.key, 'ui / pnpm test');
    assert.equal(commandInfo('Set-Location ui && pnpm vitest run')?.tests, true);
    assert.equal(commandInfo('pnpm svelte-check')?.tests, false);
    assert.equal(commandInfo('.\\Glimmer.cmd check')?.tests, false);
    assert.equal(commandInfo('node E:/DEV/skills/skills/svelte-ui-craft/scripts/shot-ui.mjs http://127.0.0.1:4173 .tmp')?.tests, false);

    const psChain = commandList('pnpm test; if ($LASTEXITCODE -eq 0) { pnpm run build }');
    assert.equal(psChain.length, 2);
    assert.equal(psChain[0].tests, true);
    assert.equal(psChain[1].build, true);
    assert.deepEqual(commandList('pnpm test; pnpm run build'), []);

    assert.equal(harmless('Get-ChildItem src | Select-Object Name'), true);
    assert.equal(harmless('Select-String -Path src/app.ts -Pattern "foo"'), true);
    assert.equal(harmless('Test-Path package.json'), true);

    writeFileSync(join(root, 'Glimmer.cmd'), '@echo off\r\n');
    assert.ok(discoverChecks(root).some(c => c.includes('Glimmer.cmd check')));
    const brief = projectBrief(root, discoverChecks(root));
    assert.match(brief, /Glimmer\.cmd check/);
    const instructed = instruct({ messages: [{ role: 'system', content: 'Base' }] }, 'Prefs', brief);
    assert.match(instructed.messages[0].content, /Glimmer\.cmd check/);

    const hugeLog = [
        'cargo test',
        ...Array.from({ length: 500 }, (_, i) => `   Compiling dep_${i} v0.1.0`),
        'middle padding '.repeat(900),
        'error[E0425]: cannot find value `missing_var` in this scope',
        'more padding '.repeat(900),
        'test result: FAILED. 12 passed; 1 failed',
    ].join('\n');
    const compacted = compactCommandOutput(hugeLog, 4000);
    assert.ok(compacted.length < hugeLog.length);
    assert.match(compacted, /error\[E0425\]/);
    assert.match(compacted, /test result: FAILED/);

    const task = begin(user('Проверь сборку.'));
    const longOut = 'line\n'.repeat(1200) + 'PASS summary';
    const b1 = { role: 'toolResult', toolName: 'powershell', toolCallId: 'p1', content: [{ type: 'text', text: longOut }] };
    const b2 = { ...b1, toolCallId: 'p2' };
    const projected = project([b1, b2], [], task);
    assert.equal(projected[0], b1);
    assert.match(projected[1].content[0].text, /Точный повтор вывода команды/);
    assert.match(projected[1].content[0].text, /PASS summary/);
});

test('buildRepoMap и lookupApi читают Svelte 5, локальные .d.ts и классы из *-sources.jar в памяти', t => {
    clearKnowledgeCache();
    const root = directory(t);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { demo: '1.0.0' } }));
    writeFileSync(join(root, 'gradle.properties'), 'minecraft_version=26.3\nneo_version=26.3.0.3-beta\n');
    writeFileSync(join(root, 'build.gradle'), 'plugins { id "net.neoforged.moddev" }\n');

    mkdirSync(join(root, 'src', 'lib'), { recursive: true });
    writeFileSync(join(root, 'src', 'lib', 'Card.svelte'), '<script lang="ts">\nlet { title, count = 0 }: CardProps = $props();\n</script>\n<h1>{title}</h1>\n');
    writeFileSync(join(root, 'src', 'lib', 'math.ts'), 'export function clampValue(x: number, min: number, max: number) { return Math.min(max, Math.max(min, x)); }\n');

    mkdirSync(join(root, 'node_modules', 'demo'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'demo', 'package.json'), JSON.stringify({ name: 'demo', types: 'index.d.ts' }));
    writeFileSync(join(root, 'node_modules', 'demo', 'index.d.ts'), 'export interface DemoConfig {\n  readonly endpoint: string;\n  readonly retries?: number;\n}\n');

    mkdirSync(join(root, 'build', 'moddev', 'artifacts'), { recursive: true });
    const jarBytes = buildMiniZip(
        'net/minecraft/client/gui/FakeScreenExtractor.java',
        'package net.minecraft.client.gui;\npublic class FakeScreenExtractor {\n  public static final int FLAG_COOKING = 7;\n  public void drawWidget(int x, int y) {}\n}\n',
    );
    writeFileSync(join(root, 'build', 'moddev', 'artifacts', 'minecraft-patched-26.3.0.3-beta-sources.jar'), jarBytes);
    const unpacked = join(root, 'build/tmp/mcsrc/net/minecraft/client/gui');
    mkdirSync(unpacked, { recursive: true });
    writeFileSync(join(unpacked, 'FakeScreenExtractor.java'), 'public class FakeScreenExtractor {\n public static final int FLAG_COOKING = 99;\n}');

    const map = buildRepoMap(root);
    assert.match(map, /Card\.svelte.*\$props \{ title, count \}: CardProps/);
    assert.match(map, /math\.ts.*fn clampValue/);

    assert.match(lookupApi(root, { symbol: '$derived' }), /Встроенный примитив Svelte 5/);
    assert.match(lookupApi(root, { symbol: 'DemoConfig' }), /readonly endpoint: string/);
    assert.match(lookupApi(root, { symbol: 'FakeScreenExtractor', query: 'COOKING' }), /FLAG_COOKING = 7/);
    assert.doesNotMatch(lookupApi(root, { symbol: 'net.minecraft.client.gui.FakeScreenExtractor' }), /FLAG_COOKING = 99/);
});

test('При сжатии сохраняются источник, код и начало длинной ошибки, в том числе на границе фрагмента', () => {
    const diagnostic = 'src/render.ts(42,3): \x1b[31merror TS2345:\x1b[0m Argument of type ' + 'X'.repeat(400);
    for (const n of [4570, 8200, 9700]) {
        const log = 'A'.repeat(n) + '\r\n' + diagnostic + '\r\n' + 'B'.repeat(20000 - n) + '\nSummary';
        const compacted = compactCommandOutput(log);
        assert.ok(compacted.length <= 16384);
        assert.match(compacted, /src\/render\.ts\(42,3\): error TS2345: Argument of type/);
        assert.doesNotMatch(compacted, /без маркеров ошибок/);
        assert.match(compacted, /Summary$/);
    }
    const longPath = 'src/' + 'module/'.repeat(90) + 'solver.cs(17,8): error CS0103: Unknown name';
    const compacted = compactCommandOutput(['A'.repeat(10000), longPath, 'B'.repeat(10000)].join('\n'), 1200);
    assert.match(compacted, /solver\.cs\(17,8\): error CS0103: Unknown name/);
});

test('Заголовки, ошибки и выдержки всегда укладываются в бюджет вывода', () => {
    const manyErrors = Array.from({ length: 36 }, (_, i) => `src/x.ts(${i},2): error TS1234: ` + 'a'.repeat(200));
    const log = ['Начало', 'X'.repeat(8500), ...manyErrors, 'Y'.repeat(8500), 'Итог'].join('\n');
    for (const limit of [0, 1, 7, 64, 128, 300, 1000, 4000, 16384]) {
        const compacted = compactCommandOutput(log, limit);
        assert.ok(compacted.length <= limit, `лимит ${limit}, получено ${compacted.length}`);
        if (limit >= 64) assert.match(compacted, /error TS1234/);
        if (limit >= 1000) {
            assert.match(compacted, /^Начало/);
            assert.match(compacted, /Итог$/);
        }
    }
    const nearLimit = 'Compiling dependency\n'.repeat(20) + 'a'.repeat(199) + '\nerror TS2345: Unexpected type';
    const filtered = compactCommandOutput(nearLimit, 230);
    assert.ok(filtered.length <= 230);
    assert.match(filtered, /error TS2345: Unexpected type$/);
    assert.equal(compactCommandOutput('a\nb', 3), 'a\nb');
});

function cargoFixture(t) {
    const root = directory(t);
    const home = directory(t);
    const old = process.env.CARGO_HOME;
    process.env.CARGO_HOME = home;
    t.after(() => {
        if (old === undefined) delete process.env.CARGO_HOME;
        else process.env.CARGO_HOME = old;
    });
    writeFileSync(join(root, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "1.0.0"\n[dependencies]\nriver = "0.11"\n');
    function install(version, field, index = 'a') {
        const src = join(home, 'registry', 'src', index, 'river-' + version, 'src');
        mkdirSync(src, { recursive: true });
        writeFileSync(join(src, 'lib.rs'), `pub struct Water { pub ${field}: u32 }\n`);
    }
    const lock = (versions, other = '') => writeFileSync(join(root, 'Cargo.lock'), other +
        versions.map(v => `[[package]]\nname = "river"\nversion = "${v}"\n`).join('\n'));
    const search = (dir = root, pkg = 'river') => lookupApi(dir, { symbol: 'Water', package: pkg });
    return { root, install, lock, search };
}

test('api_lookup ищет только зафиксированный крейт во всех каталогах реестров', t => {
    const { install, lock, search, root } = cargoFixture(t);
    lock(['0.11.0']);
    assert.match(search(), /river.*0\.11\.0/);
    install('0.9.0', 'retired');
    install('0.10.0', 'old');
    const unavailable = search();
    assert.match(unavailable, /Cargo\.lock/);
    assert.match(unavailable, /0\.11\.0/);
    assert.doesNotMatch(unavailable, /pub struct Water/);
    assert.doesNotMatch(search(root, ''), /pub struct Water/);
    install('0.11.0', 'current', 'b');
    for (const result of [search(), search(root, '')]) {
        assert.match(result, /river-0\.11\.0\/src\/lib.rs/);
        assert.match(result, /pub current/);
        assert.doesNotMatch(result, /retired|pub old/);
    }
});

test('api_lookup различает версии в общем Cargo.lock по зависимостям пакета', t => {
    const { root, install, lock, search } = cargoFixture(t);
    install('0.9.0', 'retired');
    install('0.11.0', 'current');
    const versions = ['0.9.0', '0.11.0'];
    const demo = '[[package]]\nname = "demo"\nversion = "1.0.0"\ndependencies = [\n "river 0.11.0",\n]\n';
    lock(versions, demo);
    assert.match(search(), /pub current/);
    assert.doesNotMatch(search(), /retired/);
    const member = join(root, 'crates', 'view');
    mkdirSync(member, { recursive: true });
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["crates/view"]\n');
    writeFileSync(join(member, 'Cargo.toml'), '[package]\nname = "view"\nversion = "1.0.0"\n');
    lock(versions, demo + '[[package]]\nname = "view"\nversion = "1.0.0"\ndependencies = ["river 0.9.0"]\n');
    assert.match(search(member), /pub retired/);
    assert.doesNotMatch(search(member), /current/);
    const ambiguous = search();
    assert.match(ambiguous, /0\.9\.0/);
    assert.match(ambiguous, /0\.11\.0/);
    assert.doesNotMatch(ambiguous, /pub struct Water/);
});

test('Без Cargo.lock локальные версии сравниваются по числам с явной оговоркой', t => {
    const { install, search } = cargoFixture(t);
    install('0.9.0', 'retired');
    install('0.10.0', 'recent', 'b');
    const result = search();
    assert.match(result, /Cargo\.lock/);
    assert.match(result, /pub recent/);
    assert.doesNotMatch(result, /retired/);
});

test('Нечитаемый Cargo.lock, отсутствующий крейт или зависимость из Git не подменяются реестром', t => {
    const { root, install, search } = cargoFixture(t);
    install('0.11.0', 'registryCopy');
    for (const lock of [
        'version = 4\n',
        '[[package]]\nname = "other"\nversion = "1.0.0"\n',
        '[[package]]\nname = "river"\nversion = "0.11.0"\nsource = "git+https://example.invalid/river#abc"\n',
    ]) {
        writeFileSync(join(root, 'Cargo.lock'), lock);
        const result = search();
        assert.match(result, /Cargo\.lock/);
        assert.doesNotMatch(result, /registryCopy/);
    }
});

// ─── Инспекция бинарных артефактов и интеграция с REA (P1.3) ──────────────────

function buildMiniPe64Dll() {
    const buf = Buffer.alloc(0x600);
    buf.writeUInt16LE(0x5a4d, 0x00); // MZ
    buf.writeUInt32LE(0x80, 0x3c); // e_lfanew
    buf.writeUInt32LE(0x00004550, 0x80); // PE\0\0

    // COFF File Header (0x84)
    buf.writeUInt16LE(0x8664, 0x84); // AMD64
    buf.writeUInt16LE(2, 0x86); // NumberOfSections
    buf.writeUInt32LE(0x65900000, 0x88); // TimeDateStamp
    buf.writeUInt16LE(0xf0, 0x94); // SizeOfOptionalHeader
    buf.writeUInt16LE(0x2022, 0x96); // EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE | DLL

    // Optional Header PE32+ (0x98)
    const opt = 0x98;
    buf.writeUInt16LE(0x020b, opt + 0); // PE32+
    buf.writeUInt8(14, opt + 2);
    buf.writeUInt32LE(0x200, opt + 4); // SizeOfCode
    buf.writeUInt32LE(0x200, opt + 8); // SizeOfInitializedData
    buf.writeUInt32LE(0x1000, opt + 16); // AddressOfEntryPoint
    buf.writeUInt32LE(0x1000, opt + 20); // BaseOfCode
    buf.writeBigUInt64LE(0x180000000n, opt + 24); // ImageBase
    buf.writeUInt32LE(0x1000, opt + 32); // SectionAlignment
    buf.writeUInt32LE(0x200, opt + 36); // FileAlignment
    buf.writeUInt16LE(6, opt + 40);
    buf.writeUInt16LE(6, opt + 48);
    buf.writeUInt32LE(0x3000, opt + 56); // SizeOfImage
    buf.writeUInt32LE(0x200, opt + 60); // SizeOfHeaders
    buf.writeUInt16LE(3, opt + 68); // Windows CUI
    buf.writeUInt16LE(0x0160, opt + 70); // HIGH_ENTROPY_VA | DYNAMIC_BASE | NX_COMPAT
    buf.writeBigUInt64LE(0x100000n, opt + 72);
    buf.writeBigUInt64LE(0x1000n, opt + 80);
    buf.writeBigUInt64LE(0x100000n, opt + 88);
    buf.writeBigUInt64LE(0x1000n, opt + 96);
    buf.writeUInt32LE(16, opt + 108); // NumberOfRvaAndSizes

    // Data Directories (opt + 112 = 0x108)
    buf.writeUInt32LE(0x2000, opt + 112); // Export RVA
    buf.writeUInt32LE(0x70, opt + 116); // Export Size
    buf.writeUInt32LE(0x2080, opt + 120); // Import RVA
    buf.writeUInt32LE(40, opt + 124); // Import Size
    buf.writeUInt32LE(0x20c0, opt + 112 + 12 * 8); // IAT RVA
    buf.writeUInt32LE(16, opt + 112 + 12 * 8 + 4); // IAT Size

    // Section 0: .text (0x188)
    buf.write('.text', 0x188, 'ascii');
    buf.writeUInt32LE(0x40, 0x188 + 8);
    buf.writeUInt32LE(0x1000, 0x188 + 12);
    buf.writeUInt32LE(0x200, 0x188 + 16);
    buf.writeUInt32LE(0x200, 0x188 + 20);
    buf.writeUInt32LE(0x60000020, 0x188 + 36);

    // Section 1: .rdata (0x1b0)
    buf.write('.rdata', 0x1b0, 'ascii');
    buf.writeUInt32LE(0x180, 0x1b0 + 8);
    buf.writeUInt32LE(0x2000, 0x1b0 + 12);
    buf.writeUInt32LE(0x200, 0x1b0 + 16);
    buf.writeUInt32LE(0x400, 0x1b0 + 20);
    buf.writeUInt32LE(0x40000040, 0x1b0 + 36);

    // .text @ file 0x200 (RVA 0x1000)
    Buffer.from([0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3]).copy(buf, 0x200); // DllMain: mov eax, 1; ret
    // RVA 0x1010: int glimmer_calc(int a, int b) => a > 10 ? a + b * 7 : b - 3
    Buffer.from([
        0x44, 0x8d, 0x04, 0xd1, // lea r8d, [rcx + rdx*8]
        0x41, 0x29, 0xd0,       // sub r8d, edx
        0x8d, 0x42, 0xfd,       // lea eax, [rdx - 3]
        0x83, 0xf9, 0x0b,       // cmp ecx, 11
        0x41, 0x0f, 0x4d, 0xc0, // cmovge eax, r8d
        0xc3,                   // ret
    ]).copy(buf, 0x210);
    // RVA 0x1028: const char* glimmer_banner() => &GLIMMER_REA_PROBE_V1 (RVA 0x2120)
    Buffer.from([0x48, 0x8d, 0x05, 0xf1, 0x10, 0x00, 0x00, 0xc3]).copy(buf, 0x228);

    // .rdata @ file 0x400 (RVA 0x2000)
    buf.writeUInt32LE(0x2040, 0x400 + 12); // Name RVA
    buf.writeUInt32LE(1, 0x400 + 16); // Base
    buf.writeUInt32LE(2, 0x400 + 20); // NumberOfFunctions
    buf.writeUInt32LE(2, 0x400 + 24); // NumberOfNames
    buf.writeUInt32LE(0x2028, 0x400 + 28); // AddressOfFunctions
    buf.writeUInt32LE(0x2030, 0x400 + 32); // AddressOfNames
    buf.writeUInt32LE(0x2038, 0x400 + 36); // AddressOfNameOrdinals
    buf.writeUInt32LE(0x1028, 0x428); // func[0] = glimmer_banner
    buf.writeUInt32LE(0x1010, 0x42c); // func[1] = glimmer_calc
    buf.writeUInt32LE(0x204f, 0x430); // name[0]
    buf.writeUInt32LE(0x205e, 0x434); // name[1]
    buf.writeUInt16LE(0, 0x438);
    buf.writeUInt16LE(1, 0x43a);
    buf.write('tiny_probe.dll\0', 0x440, 'ascii');
    buf.write('glimmer_banner\0', 0x44f, 'ascii');
    buf.write('glimmer_calc\0', 0x45e, 'ascii');

    // Import Descriptor @ RVA 0x2080 (file 0x480)
    buf.writeUInt32LE(0x20b0, 0x480 + 0); // OriginalFirstThunk
    buf.writeUInt32LE(0x20d0, 0x480 + 12); // Name RVA
    buf.writeUInt32LE(0x20c0, 0x480 + 16); // FirstThunk
    buf.writeBigUInt64LE(0x20e0n, 0x4b0); // ILT[0]
    buf.writeBigUInt64LE(0x20e0n, 0x4c0); // IAT[0]
    buf.write('KERNEL32.dll\0', 0x4d0, 'ascii');
    buf.writeUInt16LE(0, 0x4e0);
    buf.write('GetLastError\0', 0x4e2, 'ascii');

    buf.write('GLIMMER_REA_PROBE_V1\0', 0x520, 'ascii');
    Buffer.from('GlimmerWideTokenReady\0', 'utf16le').copy(buf, 0x540);
    return buf;
}

function buildMiniElf64So() {
    const buf = Buffer.alloc(0x340);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(buf, 0);
    buf.writeUInt16LE(3, 16); // ET_DYN
    buf.writeUInt16LE(62, 18); // EM_X86_64
    buf.writeUInt32LE(1, 20);
    buf.writeBigUInt64LE(0x1000n, 24); // e_entry
    buf.writeBigUInt64LE(0x200n, 40); // e_shoff
    buf.writeUInt16LE(64, 52); // e_ehsize
    buf.writeUInt16LE(64, 58); // e_shentsize
    buf.writeUInt16LE(5, 60); // e_shnum
    buf.writeUInt16LE(1, 62); // e_shstrndx

    const shstr = '\0.shstrtab\0.text\0.dynstr\0.dynsym\0';
    buf.write(shstr, 0x40, 'ascii');
    Buffer.from([0x8d, 0x04, 0x37, 0xc3]).copy(buf, 0x80); // lea eax, [rdi+rsi]; ret
    const dynstr = '\0elf_compute\0puts\0';
    buf.write(dynstr, 0x90, 'ascii');

    // .dynsym @ 0xc0 (3 * 24 = 72 bytes)
    // [1] elf_compute (name offset 1, STB_GLOBAL|STT_FUNC = 0x12, shndx = 2, value = 0x1000)
    buf.writeUInt32LE(1, 0xc0 + 24);
    buf.writeUInt8(0x12, 0xc0 + 24 + 4);
    buf.writeUInt16LE(2, 0xc0 + 24 + 6);
    buf.writeBigUInt64LE(0x1000n, 0xc0 + 24 + 8);
    // [2] puts (name offset 13, STB_GLOBAL|STT_FUNC = 0x12, shndx = 0 undefined)
    buf.writeUInt32LE(13, 0xc0 + 48);
    buf.writeUInt8(0x12, 0xc0 + 48 + 4);
    buf.writeUInt16LE(0, 0xc0 + 48 + 6);

    const writeSh = (idx, nameOff, shType, flags, addr, off, size, link = 0, entsize = 0) => {
        const base = 0x200 + idx * 64;
        buf.writeUInt32LE(nameOff, base + 0);
        buf.writeUInt32LE(shType, base + 4);
        buf.writeBigUInt64LE(BigInt(flags), base + 8);
        buf.writeBigUInt64LE(BigInt(addr), base + 16);
        buf.writeBigUInt64LE(BigInt(off), base + 24);
        buf.writeBigUInt64LE(BigInt(size), base + 32);
        buf.writeUInt32LE(link, base + 40);
        buf.writeBigUInt64LE(BigInt(entsize), base + 56);
    };
    writeSh(1, 1, 3, 0, 0, 0x40, shstr.length);
    writeSh(2, 11, 1, 0x6, 0x1000, 0x80, 4);
    writeSh(3, 17, 3, 0x2, 0, 0x90, dynstr.length);
    writeSh(4, 25, 11, 0x2, 0, 0xc0, 72, 3, 24);
    return buf;
}

function buildMiniAsar() {
    const pkg = Buffer.from(JSON.stringify({
        name: 'glimmer-electron-demo',
        version: '2.4.0',
        main: 'dist/main.js',
        dependencies: { electron: '35.0.0' },
    }), 'utf8');
    const mainJs = Buffer.from('const { app } = require("electron"); app.whenReady();\n', 'utf8');
    const treeJson = JSON.stringify({
        files: {
            'package.json': { size: pkg.length, offset: '0' },
            dist: { files: { 'main.js': { size: mainJs.length, offset: String(pkg.length) } } },
            native: { files: { 'bridge.node': { size: 4096, unpacked: true } } },
        },
    });
    const jsonBuf = Buffer.from(treeJson, 'utf8');
    const padded = (jsonBuf.length + 3) & ~3;
    const picklePayload = 4 + padded;
    const hdr = Buffer.alloc(16 + padded);
    hdr.writeUInt32LE(4, 0);
    hdr.writeUInt32LE(4 + picklePayload, 4);
    hdr.writeUInt32LE(picklePayload, 8);
    hdr.writeUInt32LE(jsonBuf.length, 12);
    jsonBuf.copy(hdr, 16);
    return Buffer.concat([hdr, pkg, mainJs]);
}

function buildMiniWasm() {
    // Модуль WASM v1: import env.host_tick (func), export wasm_step (func)
    const typeSec = Buffer.from([1, 5, 1, 0x60, 0, 1, 0x7f]);
    const impBody = Buffer.concat([
        Buffer.from([1, 3]), Buffer.from('env'),
        Buffer.from([9]), Buffer.from('host_tick'),
        Buffer.from([0, 0]),
    ]);
    const impSec = Buffer.concat([Buffer.from([2, impBody.length]), impBody]);
    const fnSec = Buffer.from([3, 2, 1, 0]);
    const expBody = Buffer.concat([
        Buffer.from([1, 9]), Buffer.from('wasm_step'),
        Buffer.from([0, 1]),
    ]);
    const expSec = Buffer.concat([Buffer.from([7, expBody.length]), expBody]);
    const codeSec = Buffer.from([10, 6, 1, 4, 0, 0x41, 42, 0x0b]);
    return Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), typeSec, impSec, fnSec, expSec, codeSec]);
}

test('Встроенный fallback binary_inspect разбирает PE32+, ELF64, ASAR, WASM, APK и битые файлы без REA', async t => {
    const root = directory(t);
    writeFileSync(join(root, 'probe.dll'), buildMiniPe64Dll());
    writeFileSync(join(root, 'libprobe.so'), buildMiniElf64So());
    writeFileSync(join(root, 'app.asar'), buildMiniAsar());
    writeFileSync(join(root, 'core.wasm'), buildMiniWasm());
    writeFileSync(join(root, 'demo.apk'), buildMiniZip('AndroidManifest.xml', '<manifest/>'));
    writeFileSync(join(root, 'broken.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]));

    const peOverview = await inspectBinary(root, { path: 'probe.dll' }, { reaCli: 'none' });
    assert.match(peOverview, /PE32\+ \(DLL\).*x86_64 \(64-бит\)/);
    assert.match(peOverview, /ASLR.*HighEntropyVA.*NX\/DEP/);
    assert.match(peOverview, /\.text\s+VA 0x180001000/);
    assert.match(peOverview, /0x180001010\s+glimmer_calc/);
    assert.match(peOverview, /KERNEL32\.dll: GetLastError/);
    assert.match(peOverview, /GLIMMER_REA_PROBE_V1/);
    assert.match(peOverview, /GlimmerWideTokenReady/);
    assert.match(peOverview, /CLI rea не найден/);

    const peSymbols = await inspectBinary(root, { path: 'probe.dll', action: 'symbols', target: 'calc' }, { reaCli: 'none' });
    assert.match(peSymbols, /0x180001010\s+glimmer_calc/);
    assert.doesNotMatch(peSymbols, /glimmer_banner/);

    const peStrings = await inspectBinary(root, { path: 'probe.dll', action: 'strings', target: '/WideToken/' }, { reaCli: 'none' });
    assert.match(peStrings, /\[utf16\]: "GlimmerWideTokenReady"/);

    const peNoReaDecompile = await inspectBinary(root, { path: 'probe.dll', action: 'decompile', target: 'glimmer_calc' }, { reaCli: 'none' });
    assert.match(peNoReaDecompile, /CLI rea не найден.*glimmer_calc.*0x180001010/);

    const elfOverview = await inspectBinary(root, { path: 'libprobe.so' }, { reaCli: 'none' });
    assert.match(elfOverview, /ELF64 LE.*x86_64/);
    assert.match(elfOverview, /0x1000\s+elf_compute \[func\]/);
    assert.match(elfOverview, /puts/);

    const asarOverview = await inspectBinary(root, { path: 'app.asar' }, { reaCli: 'none' });
    assert.match(asarOverview, /Electron ASAR Archive/);
    assert.match(asarOverview, /glimmer-electron-demo@2\.4\.0 · main: dist\/main\.js/);
    assert.match(asarOverview, /native\/bridge\.node/);

    const wasmOverview = await inspectBinary(root, { path: 'core.wasm' }, { reaCli: 'none' });
    assert.match(wasmOverview, /WebAssembly Binary Module \(v1\)/);
    assert.match(wasmOverview, /wasm_step \[func\]/);
    assert.match(wasmOverview, /env: host_tick \(func\)/);

    const apkOverview = await inspectBinary(root, { path: 'demo.apk' }, { reaCli: 'none' });
    assert.match(apkOverview, /Android Package \(APK\)/);

    // Проверка Mach-O Universal, Minidump MDMP и GGUF заголовков
    const fatMacho = Buffer.alloc(48);
    fatMacho.writeUInt32BE(0xcafebabe, 0);
    fatMacho.writeUInt32BE(2, 4);
    fatMacho.writeUInt32BE(0x01000007, 8); // x86_64
    fatMacho.writeUInt32BE(65536, 20);
    fatMacho.writeUInt32BE(0x0100000c, 28); // arm64
    fatMacho.writeUInt32BE(98304, 40);
    writeFileSync(join(root, 'universal.dylib'), fatMacho);
    const machoOut = await inspectBinary(root, { path: 'universal.dylib' }, { reaCli: 'none' });
    assert.match(machoOut, /Mach-O Universal \(2 среза\).*x86_64.*arm64/);

    const mdmp = Buffer.alloc(64);
    mdmp.writeUInt32LE(0x504d444d, 0); // MDMP
    mdmp.writeUInt16LE(0xa793, 4);
    mdmp.writeUInt32LE(1, 8); // 1 stream
    mdmp.writeUInt32LE(32, 12); // stream dir RVA
    mdmp.writeUInt32LE(7, 32); // SystemInfoStream
    mdmp.writeUInt32LE(24, 36);
    mdmp.writeUInt32LE(44, 40);
    mdmp.writeUInt16LE(9, 44); // PROCESSOR_ARCHITECTURE_AMD64
    writeFileSync(join(root, 'crash.dmp'), mdmp);
    const mdmpOut = await inspectBinary(root, { path: 'crash.dmp' }, { reaCli: 'none' });
    assert.match(mdmpOut, /Windows Minidump.*x86_64/);

    const brokenOverview = await inspectBinary(root, { path: 'broken.exe' }, { reaCli: 'none' });
    assert.match(brokenOverview, /Неизвестный бинарный формат/);

    assert.match(await inspectBinary(root, { path: 'missing.dll' }, { reaCli: 'none' }), /Файл не найден/);
    assert.match(await inspectBinary(root, { path: '.' }, { reaCli: 'none' }), /указывает на каталог/);
    assert.match(await inspectBinary(root, { path: 'probe.dll', action: 'decompile' }, { reaCli: 'none' }), /обязательно укажи имя функции/);
    assert.match(await inspectBinary(root, { path: 'probe.dll', action: 'unknown_mode' }, { reaCli: 'none' }), /Неизвестный режим/);
});

test('Мок REA CLI: выжимка досье функции в бюджет, пропуск rea_progress и обработка таймаутов/ошибок', async t => {
    const root = directory(t);
    writeFileSync(join(root, 'probe.dll'), buildMiniPe64Dll());
    const mockRea = join(root, 'mock-rea.mjs');
    writeFileSync(mockRea, [
        'const args = process.argv.slice(2);',
        'const cmd = args[0];',
        'process.stderr.write(JSON.stringify({ rea_progress: { phase: cmd, completed: 0, total: 1 } }) + "\\n");',
        'if (cmd === "inspect-pe-imports") {',
        '  process.stdout.write(JSON.stringify({ evidence_id: "ev_imp1", normalized_result: { imphash: { md5: "deadbeefcafe0000" }, coverage: { examined_dlls: 1, imports: 1, delay_imports: 0 } } }));',
        '} else if (cmd === "search") {',
        '  process.stdout.write(JSON.stringify({ evidence_id: "ev_srch1", provider: { name: "Ghidra", version: "12.1.4" }, normalized_result: [',
        '    { address: "0x1800020c0", value: "GetLastError", symbol: { external: true } },',
        '    { address: "0x180001010", value: "glimmer_calc", symbol: { external: false, source: "imported" } }',
        '  ] }));',
        '} else if (cmd === "function") {',
        '  const target = args.find(a => a.startsWith("--procedure="))?.slice(12) ?? "";',
        '  if (target === "slow_fn") { setTimeout(() => {}, 5000); }',
        '  else if (target === "missing_fn") {',
        '    process.stdout.write(JSON.stringify({ code: "invalid_request", message: "Procedure not found.", details: { issues: [{ message: "No symbol missing_fn" }] } }));',
        '    process.exitCode = 1;',
        '  } else {',
        '    const hugePcode = Array.from({ length: 400 }, (_, i) => ({ id: "op_" + i, opcode: "INT_ADD", detail: "X".repeat(80) }));',
        '    const longPseudo = "int glimmer_calc(int a, int b) {\\n" + Array.from({ length: 120 }, (_, i) => `  int step_${i} = a + b * ${i};`).join("\\n") + "\\n  return a + b * 7;\\n}";',
        '    process.stdout.write(JSON.stringify({',
        '      evidence_id: "ev_fn42", provider: { name: "Ghidra", version: "12.1.4" },',
        '      normalized_result: {',
        '        procedure: { name: "glimmer_calc", address: "0x180001010", signature: "int __fastcall glimmer_calc(int a, int b)", body: { total_bytes: 18, ranges: [{ start: "0x180001010", end: "0x180001021" }] } },',
        '        native_api: { calling_convention: "__fastcall", parameters: [{ name: "a", data_type: "int", storage: "ECX:4" }, { name: "b", data_type: "int", storage: "EDX:4" }], return_type: { data_type: "int", storage: "EAX:4" } },',
        '        callers: [{ name: "entry_caller", address: "0x180001000" }],',
        '        callees: [{ name: "helper_mul", address: "0x180001080" }],',
        '        referenced_strings: [{ address: "0x180002120", value: "GLIMMER_REA_PROBE_V1" }],',
        '        pseudocode: longPseudo,',
        '        assembly: ["0x180001010: LEA R8D, [RCX + RDX*0x8]", "0x180001021: RET"],',
        '        native_value_flow: { operations: hugePcode },',
        '      }',
        '    }));',
        '  }',
        '} else if (cmd === "instructions") {',
        '  process.stdout.write(JSON.stringify({ evidence_id: "ev_ins1", provider: { name: "Ghidra" }, normalized_result: { procedure: { name: "glimmer_calc", address: "0x180001010", body: { total_bytes: 18 } }, instructions: ["0x180001010: LEA R8D, [RCX + RDX*0x8]", "0x180001021: RET"] } }));',
        '} else if (cmd === "xrefs") {',
        '  process.stdout.write(JSON.stringify({ evidence_id: "ev_xr1", provider: { name: "Ghidra" }, normalized_result: [{ source_address: "0x180001004", source_procedure: { name: "DllMain" }, target_address: "0x180001010", kind: { type: "UNCONDITIONAL_CALL" } }] }));',
        '}',
    ].join('\n'));

    const overview = await inspectBinary(root, { path: 'probe.dll' }, { reaCli: mockRea });
    assert.match(overview, /imphash=deadbeefcafe0000/);

    const syms = await inspectBinary(root, { path: 'probe.dll', action: 'symbols' }, { reaCli: mockRea });
    assert.ok(syms.indexOf('glimmer_calc') < syms.indexOf('GetLastError'), 'собственные функции выше external');

    const decomp = await inspectBinary(root, { path: 'probe.dll', action: 'decompile', target: 'glimmer_calc' }, { reaCli: mockRea, maxChars: 2400 });
    assert.ok(decomp.length <= 2400);
    assert.match(decomp, /glimmer_calc @ 0x180001010 \[Ghidra 12\.1\.4, ev_fn42\]/);
    assert.match(decomp, /int __fastcall glimmer_calc\(int a, int b\)/);
    assert.match(decomp, /ECX:4.*EDX:4.*EAX:4/);
    assert.match(decomp, /entry_caller \(0x180001000\)/);
    assert.doesNotMatch(decomp, /INT_ADD|rea_progress/);

    const disasm = await inspectBinary(root, { path: 'probe.dll', action: 'disasm', target: 'glimmer_calc' }, { reaCli: mockRea });
    assert.match(disasm, /0x180001010: LEA R8D/);

    const xrefs = await inspectBinary(root, { path: 'probe.dll', action: 'xrefs', target: 'glimmer_calc' }, { reaCli: mockRea });
    assert.match(xrefs, /0x180001004 \(DllMain\) -> 0x180001010 \[UNCONDITIONAL_CALL\]/);

    const missing = await inspectBinary(root, { path: 'probe.dll', action: 'decompile', target: 'missing_fn' }, { reaCli: mockRea });
    assert.match(missing, /\[invalid_request\].*No symbol missing_fn/);

    const timedOut = await inspectBinary(root, { path: 'probe.dll', action: 'decompile', target: 'slow_fn' }, { reaCli: mockRea, ghidraTimeoutMs: 120 });
    assert.match(timedOut, /Превышен лимит ожидания REA/);
});

test('JIT-памятка по бинарникам, стек Binary/RE и сохранение адресов/ошибок REA и Ghidra при сжатии вывода', t => {
    clearKnowledgeCache();
    const binDir = directory(t);
    writeFileSync(join(binDir, 'target.exe'), buildMiniPe64Dll());

    assert.equal(isBinaryArtifactPath('app/plugin.dll'), true);
    assert.equal(isBinaryArtifactPath('/usr/lib/libcuda.so.1.2'), true);
    assert.equal(isBinaryArtifactPath('bundle/app.asar'), true);
    assert.equal(isBinaryArtifactPath('src/index.ts'), false);

    const stack = detectProjectStack(binDir);
    assert.equal(stack.binaryArtifacts, true);
    assert.deepEqual(stack.labels, ['Binary/RE']);

    const catalog = ['reverse-engineer-anything', 'svelte-ui-craft', 'mob-add', 'goal-loop'].map(name => ({
        name,
        description: 'Навык ' + name,
        filePath: join('C:\\global\\skills', name, 'SKILL.md'),
    }));
    const filteredNames = filterSkillsForProject(catalog, binDir).map(s => s.name);
    assert.ok(filteredNames.includes('reverse-engineer-anything'));
    assert.ok(filteredNames.includes('goal-loop'));
    assert.ok(!filteredNames.includes('svelte-ui-craft'));
    assert.ok(!filteredNames.includes('mob-add'));

    const seen = new Set();
    const hint = jitHintForFile(binDir, 'target.exe', seen);
    assert.match(hint, /binary_inspect/);
    assert.match(hint, /reverse-engineer-anything/);
    assert.equal(jitHintForFile(binDir, 'other.dll', seen), '');

    // 1) Вычистка rea_progress + сохранение JSON-ошибок REA и ошибок Ghidra в середине длинного вывода
    const reaErrorLog = [
        ...Array.from({ length: 40 }, (_, i) => `{"rea_progress":{"phase":"step_${i}","sequence":${i}}}`),
        'H'.repeat(5000),
        '{"code":"provider_timeout","message":"Ghidra startup exceeded deadline","details":{"setting":"ghidra.startup_timeout_ms"}}',
        'ERROR REPORT: DecompileException in analyzeHeadless at 0x180001010',
        'T'.repeat(8000),
    ].join('\n');
    const compactedErr = compactCommandOutput(reaErrorLog, 4000);
    assert.ok(compactedErr.length <= 4000);
    assert.doesNotMatch(compactedErr, /rea_progress/);
    assert.match(compactedErr, /provider_timeout/);
    assert.match(compactedErr, /DecompileException/);

    // 2) Сохранение адресов/символов дизассемблера и вырезание сырых hex-простыней
    const hexNoise = Array.from({ length: 200 }, () => '00401000  48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 48  |H.\\$.H.t$.WH.. H|').join('\n');
    const disasmLog = [
        'Header info',
        hexNoise,
        '0x180001010 <glimmer_calc>:',
        '0x180001015: CMOVGE EAX, R8D',
        hexNoise,
        'Done',
    ].join('\n');
    const compactedAsm = compactCommandOutput(disasmLog, 3000);
    assert.ok(compactedAsm.length <= 3000);
    assert.match(compactedAsm, /0x180001010 <glimmer_calc>:/);

    // 3) Одиночная гигантская JSON-строка rea --format json сохраняет procedure/address из середины
    const giantJsonLine = '{"header":"' + 'A'.repeat(6000) +
        '","normalized_result":{"procedure":{"address":"0x180001010","name":"glimmer_calc"}},"tail":"' +
        'B'.repeat(6000) + '"}';
    const compactedJson = compactCommandOutput(giantJsonLine, 2500);
    assert.ok(compactedJson.length <= 2500);
    assert.match(compactedJson, /"procedure":\{"address":"0x180001010","name":"glimmer_calc"\}/);
});

test('Живая проверка установленного REA CLI (+ Ghidra 12.1.4) на временном PE32+ x64 DLL с автоочисткой', {
    skip: !resolveReaCli() ? 'REA CLI не установлен на этой машине' : false,
}, async t => {
    const tempDir = mkdtempSync(join(tmpdir(), 'glimmer-rea-live-'));
    t.after(() => rmSync(tempDir, { recursive: true, force: true }));

    const dllPath = join(tempDir, 'live_probe.dll');
    writeFileSync(dllPath, buildMiniPe64Dll());

    const overview = await inspectBinary(tempDir, { path: 'live_probe.dll', action: 'overview' });
    assert.ok(overview.length <= 14336);
    assert.match(overview, /REA PE-проверка \(ev_[0-9a-f]+\): imphash=[0-9a-f]{32}/);
    assert.match(overview, /0x180001010\s+glimmer_calc/);

    const decomp = await inspectBinary(tempDir, { path: 'live_probe.dll', action: 'decompile', target: 'glimmer_calc' });
    assert.ok(decomp.length <= 14336);
    assert.match(decomp, /glimmer_calc @ 0x180001010 \[Ghidra/);
    assert.match(decomp, /param_2 \* 7|\* 7/);
});
