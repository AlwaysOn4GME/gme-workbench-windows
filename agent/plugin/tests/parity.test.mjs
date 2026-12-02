import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { applyDraft, readSource, stageDraft } from '../shared/core.mjs'
import { clangErrorCount, docBefore, extractBrief, sequenceRatio } from '../shared/cpp.mjs'
import { alignLineBlock, inspectComment, stageCommentText } from '../comment-generation/index.mjs'
import { scanClones, stageClone, suggestionFor } from '../clone-refactor/index.mjs'

const repo = resolve(import.meta.dirname, '../../..')
const tools = join(repo, '.tools')
const clangAvailable = clangErrorCount('int x;') !== undefined

async function fixture(t) {
  await mkdir(tools, { recursive: true })
  const root = await mkdtemp(join(tools, 'plugin-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'home')
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous })
  return root
}

async function sourceOf(root, name, text) {
  await writeFile(join(root, name), text)
  return readSource(root, join(root, name))
}

test('SequenceMatcher port matches Python difflib on short and autojunk-sized inputs', async () => {
  const cases = JSON.parse(await readFile(join(import.meta.dirname, 'seq-cases.json'), 'utf8'))
  assert.equal(sequenceRatio(['a', 'b', 'c', 'd'], ['b', 'c', 'd', 'e']), 0.75)
  assert.equal(sequenceRatio([], []), 1)
  assert.equal(sequenceRatio(['a'], []), 0)
  for (const item of cases) assert.ok(Math.abs(sequenceRatio(item.a, item.b) - item.r) < 1e-9)
})

test('brief extraction and adjacent Doxygen detection follow the reference rules', () => {
  assert.equal(extractBrief('/**\n * @brief  计算\n *   总和。\n * @param a 值\n */'), '计算 总和。')
  assert.equal(extractBrief('/**\n * @file x.cpp\n * @brief 文件\n */'), '')
  assert.equal(extractBrief('/* 普通注释 */'), '')
  const text = '/** @brief 甲 */\n\nint f() { return 1; }\n'
  assert.equal(docBefore(text, text.indexOf('int f')).brief, '甲')
  assert.equal(docBefore('int g;\nint f() { return 1; }\n', 7), undefined)
})

test('line blocks must preserve every original line and only add Chinese // comments', () => {
  const original = ['int f(int x) {', '  if (x > 0) return 1;', '', '  return 0;', '}']
  const good = ['int f(int x) {', '  // 正数直接返回', '  if (x > 0) return 1;', '', '  return 0; // 默认值', '}'].join('\n')
  assert.equal(alignLineBlock(original, good).length, 6)
  assert.throws(() => alignLineBlock(original, good.replace('return 1', 'return 2')), /changed, removed, or reordered/u)
  assert.throws(() => alignLineBlock(original, original.join('\n')), /No new/u)
  assert.throws(() => alignLineBlock(original, '```cpp\n' + good + '\n```'), /fences/u)
  assert.throws(() => alignLineBlock(original, good.replace('正数直接返回', 'positive')), /Chinese/u)
  assert.throws(() => alignLineBlock(original, good + '\nint extra;'), /extra non-comment/u)
  assert.throws(() => alignLineBlock(original, good.replace('// 默认值', '/* 默认值 */')), /changed, removed/u)
  assert.throws(() => alignLineBlock(['  return 0;'], '  return 0; // 默认值 /* x */'), /changed, removed/u)
})

test('line block staging keeps EOL, refuses unsafe lines and replaces only the block', async t => {
  const root = await fixture(t)
  const source = await sourceOf(root, 'b.cpp', '#define A(x) \\\r\n  ((x) + 1)\r\nint f(int x) {\r\n  if (x > 0) return 1;\r\n  return 0;\r\n}\r\nint tail;\r\n')
  const info = inspectComment(source, 'line', '3-6')
  assert.equal(info.code.split('\n').length, 4)
  assert.match(info.rules, /逐字保留/u)
  const after = stageCommentText(source, 'line', '3-6', 'int f(int x) {\n  // 正数返回一\n  if (x > 0) return 1;\n  return 0;\n}')
  assert.match(after, /\{\r\n {2}\/\/ 正数返回一\r\n {2}if/u)
  assert.ok(after.endsWith('int tail;\r\n'))
  assert.ok(after.startsWith('#define A(x) \\\r\n'))
  // Appending after a continued preprocessor line is refused.
  assert.throws(() => stageCommentText(source, 'line', '1-2', '#define A(x) \\ // 宏\n  ((x) + 1)'), /unsafe|changed/u)
  assert.throws(() => inspectComment(source, 'line', '1-200'), /valid|at most/u)
})

test('function comments are validated against the parsed signature', async t => {
  const root = await fixture(t)
  const source = await sourceOf(root, 'f.cpp',
    'static int helper(int q) { return q * 2; }\nvoid run(int count, const char* name) {\n  if (count < 0) throw 1;\n  helper(count);\n}\n')
  const list = inspectComment(source, 'function')
  assert.deepEqual(list.generationOrder, list.targets.map(item => item.id))
  const run = list.targets.find(item => item.name === 'run').id
  const info = inspectComment(source, 'function', run)
  assert.equal(info.parsedFacts.hasReturnValue, false)
  assert.equal(info.parsedFacts.hasThrow, true)
  assert.deepEqual(info.parsedFacts.parameters.map(item => item.name), ['count', 'name'])
  assert.equal(info.calleeBriefs[0].signature.startsWith('static int helper'), true)
  assert.match(info.rules, /@exception 只有代码中明确出现 throw/u)
  const stage = comment => stageCommentText(source, 'function', run, comment)
  const ok = stage('/**\n * @brief 执行处理。\n * @param count 次数\n * @exception int 次数为负时抛出\n */')
  assert.match(ok, /@note 该注释由 AI-Coding 生成/u)
  assert.throws(() => stage('/**\n * @brief 执行处理。\n * @param other 无\n */'), /not a parameter/u)
  assert.throws(() => stage('/**\n * @brief 执行处理。\n * @return 结果\n */'), /void functions/u)
  assert.throws(() => stage('/**\n * @brief 执行处理。 [evidence:doc-1]\n */'), /evidence/u)
  assert.throws(() => stage('/**\n * @brief 执行处理。\n * @author AI-Coding\n */'), /AI-Coding/u)
  assert.throws(() => stage('/**\n * # 标题\n * @brief 执行处理。\n */'), /Markdown/u)
})

test('callee briefs are returned and callee-first order is computed', async t => {
  const root = await fixture(t)
  const source = await sourceOf(root, 'c.cpp',
    'int outer(int x) { return inner(x) + 1; }\n/** @brief 内部计算。 */\nint inner(int x) { return x * 2; }\n')
  const list = inspectComment(source, 'function')
  const names = list.generationOrder.map(id => list.targets.find(item => item.id === id).name)
  assert.deepEqual(names, ['inner', 'outer'])
  const outer = inspectComment(source, 'function', list.targets.find(item => item.name === 'outer').id)
  assert.equal(outer.calleeBriefs[0].brief, '内部计算。')
})

test('existing function and file Doxygen are replaced only when explicitly selected', async t => {
  const root = await fixture(t)
  const text = '/**\n * @file d.cpp\n * @brief 旧文件摘要\n */\n// 普通注释保留\n/**\n * @brief 旧摘要。\n */\nint add(int a, int b) { return a + b; }\n'
  const source = await sourceOf(root, 'd.cpp', text)
  const id = inspectComment(source, 'function').targets[0].id
  const comment = '/**\n * @brief 新摘要。\n * @param a 左值\n * @return 和\n */'
  assert.throws(() => stageCommentText(source, 'function', id, comment), /must be reviewed/u)
  const replaced = stageCommentText(source, 'function', id, comment, { replaceExisting: true })
  assert.ok(!replaced.includes('旧摘要。'))
  assert.match(replaced, /\/\/ 普通注释保留/u)
  assert.match(replaced, /@brief 新摘要。/u)
  assert.match(replaced, /旧文件摘要/u)
  const doc = '/**\n * @file d.cpp\n * @brief 新文件摘要\n * @details 提供加法。\n */'
  assert.throws(() => stageCommentText(source, 'document', '', doc), /must be reviewed/u)
  const header = stageCommentText(source, 'document', '', doc, { replaceExisting: true })
  assert.ok(!header.includes('旧文件摘要'))
  assert.match(header, /新文件摘要/u)
  assert.match(header, /@note 该注释由 AI-Coding 生成/u)
  const draft = await stageDraft('comment-generation', [source], [replaced])
  await applyDraft(draft.id)
  assert.match(await readFile(join(root, 'd.cpp'), 'utf8'), /新摘要/u)
})

test('document inspection reports function briefs, missing briefs and completeness', async t => {
  const root = await fixture(t)
  const source = await sourceOf(root, 'm.cpp', '#include <vector>\n/** @brief 甲。 */\nint a() { return 1; }\nint b() { return 2; }\n')
  const info = inspectComment(source, 'document')
  assert.match(info.date, /^\d{4}-\d{2}-\d{2}$/u)
  assert.deepEqual(info.includes, ['<vector>'])
  assert.equal(info.functions.length, 2)
  assert.equal(info.missingFunctionBriefs.length, 1)
  assert.equal(info.completeness, 'INCOMPLETE')
  assert.match(info.rules, /@details/u)
})

test('clang adds constructors, destructors and callee facts when available', { skip: !clangAvailable }, async t => {
  const root = await fixture(t)
  const source = await sourceOf(root, 'k.cpp',
    '#include <string>\nclass K {\n public:\n  K(int v) : v_(v) { init(); }\n  ~K() { }\n  void init() { v_ += 1; }\n  int v_;\n};\n')
  const list = inspectComment(source, 'function')
  const names = list.targets.map(item => item.name)
  assert.ok(names.includes('K'))
  const ctor = inspectComment(source, 'function', list.targets.find(item => item.name === 'K').id)
  assert.equal(ctor.parsedFacts.isConstructor, true)
  assert.equal(ctor.parsedFacts.hasReturnValue, false)
  assert.ok(ctor.parsedFacts.calls.includes('init'))
  assert.throws(() => stageCommentText(source, 'function', ctor.target, '/**\n * @brief 构造。\n * @return 无\n */'), /constructors/u)
})

test('initializer lists are not mistaken for functions', async t => {
  const root = await fixture(t)
  const source = await sourceOf(root, 'i.cpp', 'Foo::Foo(int a)\n    : m_a(a), m_b(0.0) {\n}\nint real(int x) { return x + 1; }\n')
  const names = inspectComment(source, 'function').targets.map(item => item.name)
  assert.ok(!names.includes('m_a') && !names.includes('m_b'))
  assert.ok(names.includes('real'))
})

test('clone scan classifies exact, renamed and similar functions with the reference thresholds', async t => {
  const root = await fixture(t)
  const make = (name, v, extra = '') => `int ${name}(int a, int b) {\n  int ${v} = a * 2 + b;\n  for (int i = 0; i < 10; i++) {\n    if (${v} > i) { ${v} -= i; } else { ${v} += 3; }\n  }\n  ${extra}return ${v} + a - b;\n}\n`
  await writeFile(join(root, 'one.cpp'), make('calc', 'r'))
  await writeFile(join(root, 'two.cpp'), make('other', 'r'))
  await writeFile(join(root, 'three.cpp'), make('calc2', 'total'))
  await writeFile(join(root, 'four.cpp'), make('calc3', 'q').replace('a * 2 + b', 'a * 5 + b'))
  await writeFile(join(root, 'five.cpp'), make('calc4', 'r', 'a += 1; b -= 1; '))
  const scan = await scanClones(root)
  const find = (type, basis) => scan.pairs.filter(pair => pair.type === type && pair.basis === basis)
  assert.ok(find('Type1', 'exact-tokens').some(pair => [pair.left.path, pair.right.path].sort().join() === 'one.cpp,two.cpp'))
  assert.ok(find('Type2', 'consistent-rename').length > 0)
  assert.equal(scan.counts.Type1 + scan.counts.Type2, scan.totalPairs)
  assert.ok(scan.pairs.every(pair => pair.left.id !== undefined && pair.id.length === 24))
  const order = scan.pairs.map(pair => pair.type)
  assert.ok(order.indexOf('Type2') === -1 || order.lastIndexOf('Type1') < order.indexOf('Type2'))
  const renamed = find('Type2', 'consistent-rename')[0]
  const suggestion = suggestionFor(renamed)
  assert.ok(suggestion.evidence.parameterCandidates.length > 0)
  assert.match(suggestion.preliminaryConclusion, /推荐重构|需要人工确认|不推荐重构/u)
  assert.match(suggestion.assessmentGuidance, /最小安全策略/u)
})

test('contextual macros block strict classification and short functions are skipped', async t => {
  const root = await fixture(t)
  const body = n => `int f${n}(int a) {\n  int line = __LINE__ + a;\n  for (int i = 0; i < a; i++) { line += i * 2; }\n  if (line > 10) { line -= 1; }\n  return line;\n}\n`
  await writeFile(join(root, 'a.cpp'), body(1))
  await writeFile(join(root, 'b.cpp'), body(2) + 'int tiny() { return 1; }\nint tiny2() { return 1; }\n')
  const scan = await scanClones(root)
  assert.equal(scan.pairs.filter(pair => pair.basis !== 'similarity').length, 0)
  assert.ok(scan.skippedShortFunctions >= 2)
})

test('clone staging records a clang syntax smoke check and still never writes source', { skip: !clangAvailable }, async t => {
  const root = await fixture(t)
  const body = 'int total(int x) { int y = x + 3; if (y > 10) { y = y - 2; } for (int i = 0; i < 3; i++) { y += i; } return y * 2; }\n'
  await writeFile(join(root, 'a.cpp'), body)
  await writeFile(join(root, 'b.cpp'), body)
  const scan = await scanClones(root)
  const pair = scan.pairs[0]
  const staged = await stageClone(root, pair, [{ path: pair.left.path, oldText: 'return y * 2;', newText: 'return y + y;' }],
    'Replace the expression only as a controlled draft; both paths still require compilation and behavior tests.')
  assert.equal(staged.syntaxCheck.errorsIncreased, false)
  assert.equal(await readFile(join(root, pair.left.path), 'utf8'), body)
  const broken = await stageClone(root, pair, [{ path: pair.left.path, oldText: 'return y * 2;', newText: 'return y + ;' }],
    'Deliberately broken draft to prove the syntax smoke check reports an increase in errors.')
  assert.equal(broken.syntaxCheck.errorsIncreased, true)
})
