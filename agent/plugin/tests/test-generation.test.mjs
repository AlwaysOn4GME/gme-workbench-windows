import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { applyDraft, readOrInitTarget, readSource } from '../shared/core.mjs'
import { clangErrorCount } from '../shared/cpp.mjs'
import {
  apply as applyTestPlugin,
  inspectTestTarget,
  parseExistingTests,
  REQUIRED_COVERAGE_CATEGORIES,
  stageTestDraft,
  suggestTestCases,
  validateHeaderComment,
  validateTestCode,
  verifyExistingTestsPreserved,
} from '../test-generation/tools.mjs'

const repo = resolve(import.meta.dirname, '../../..')
const tools = join(repo, '.tools')
const clangAvailable = clangErrorCount('int x;') !== undefined

async function fixture(t) {
  await mkdir(tools, { recursive: true })
  const root = await mkdtemp(join(tools, 'plugin-test-gen-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'home')
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous })
  return root
}

test('test-generation plugin registers all five model-facing tools and requires a DSH Session', async () => {
  const registry = new Map()
  const ctx = { tools: { register(tool) { registry.set(tool.name, tool) } } }
  applyTestPlugin(ctx)
  assert.deepEqual([...registry.keys()].sort(), ['test_apply', 'test_inspect', 'test_review', 'test_stage', 'test_suggest'])
  const exec = { signal: new AbortController().signal }
  await assert.rejects(registry.get('test_inspect').execute({ path: 'sample.cpp' }, exec), /DSH Session/u)
  await assert.rejects(registry.get('test_suggest').execute({ path: 'sample.cpp', target: '1:add' }, exec), /DSH Session/u)
})

test('test_inspect and test_suggest align with gme-test-agent 9 coverage categories and string[] preconditions', async t => {
  const root = await fixture(t)
  const modDir = join(root, 'module', 'base', 'src')
  await mkdir(modDir, { recursive: true })
  const srcPath = join(modDir, 'interval_helper.cpp')
  const code = [
    'namespace GME {',
    'double gme_clamp_value(double val, double low, double high, const int* flag) {',
    '  if (flag == nullptr) return 0.0;',
    '  if (low > high) throw 1;',
    '  if (val - low < SPAresabs) return low;',
    '  if (val > high) return high;',
    '  return val;',
    '}',
    '}',
  ].join('\n')
  await writeFile(srcPath, code)
  const source = await readSource(root, srcPath)
  const listing = inspectTestTarget(source)
  assert.equal(listing.moduleName, 'base')
  assert.equal(listing.recommendedSuite, 'Base_IntervalHelperTest')
  assert.equal(listing.recommendedTestPath, 'tests/gme/src/base/base_interval_helper_test.cpp')
  assert.deepEqual(listing.coverageCategories, REQUIRED_COVERAGE_CATEGORIES)
  assert.equal(listing.targets.length, 1)

  const targetId = listing.targets[0].id
  const targetTest = await readOrInitTarget(root, listing.recommendedTestPath)
  assert.equal(targetTest.isNew, true)
  const inspected = inspectTestTarget(source, targetId, targetTest)
  assert.equal(inspected.parsedFacts.hasThrow, true)
  assert.equal(inspected.branches.conditions.length, 4)
  assert.equal(inspected.branches.toleranceChecks.length, 1)
  assert.equal(inspected.branches.nullChecks.length, 1)
  assert.match(inspected.uniqueSymbol, /gme_clamp_value\(/u)
  assert.equal(inspected.acisApi, 'api_clamp_value')
  assert.equal(inspected.existingTest.isNew, true)

  const suggestion = suggestTestCases(source, targetId, targetTest)
  assert.equal(suggestion.schema_version, 1)
  assert.equal(suggestion.coverageChecklist.length, 9)
  assert.deepEqual(
    suggestion.coverageChecklist.map(item => item.category),
    [...REQUIRED_COVERAGE_CATEGORIES],
  )
  for (const gap of suggestion.candidateGaps) {
    assert.ok(Array.isArray(gap.preconditions), `gap ${gap.gap_id} preconditions must be string[]`)
    assert.ok(gap.preconditions.length >= 1)
    assert.equal(typeof gap.preconditions[0], 'string')
    assert.match(gap.header_comment, /^测试/u)
  }
  const categories = suggestion.candidateGaps.map(g => g.category)
  assert.ok(categories.includes('documented_contract'))
  assert.ok(categories.includes('implementation_branches'))
  assert.ok(categories.includes('boundary_tolerance'))
  assert.ok(categories.includes('invalid_error'))
  assert.match(suggestion.fixtureAdvice, /TestWithParam/u)
})

test('validateTestCode enforces GoogleTest structure, UniqueSymbol first statement, TestWithParam restriction, and header_comment', () => {
  const valid = [
    '#include "gtest/gtest.h"',
    'TEST(MathTest, MultiplyBasic) {',
    '  EXPECT_EQ(2 * 3, 6);',
    '}',
  ].join('\n')
  assert.ok(validateTestCode(valid).includes('EXPECT_EQ'))
  assert.throws(() => validateTestCode('```cpp\n' + valid + '\n```'), /Markdown fences/u)
  assert.throws(() => validateTestCode('TEST(A, B) { EXPECT_EQ(1, 1); }'), /include "gtest\/gtest\.h"/u)
  assert.throws(() => validateTestCode('#include "gtest/gtest.h"\nint x = 1;'), /at least one TEST/u)
  assert.throws(() => validateTestCode('#include "gtest/gtest.h"\nTEST(A, B) { int x = 1; }'), /at least one GoogleTest assertion/u)
  assert.throws(() => validateTestCode('#include "gtest/gtest.h"\nTEST(A, B) { EXPECT_TRUE(true); }'), /trivial EXPECT_TRUE\(true\)/u)
  assert.throws(
    () => validateTestCode('#include "gtest/gtest.h"\nTEST(A, B) { const char* p = "C:\\\\Users\\\\dev\\\\data.sat"; EXPECT_TRUE(p != nullptr); }'),
    /hardcoded machine absolute paths/u,
  )

  // UniqueSymbol first-statement validation
  const withUniqueSymbolFirst = [
    '#include "gtest/gtest.h"',
    'class Base_MathTest : public ::testing::Test {};',
    'TEST_F(Base_MathTest, AddBasic) {',
    '  RecordProperty("UniqueSymbol", "int add(int, int)");',
    '  EXPECT_EQ(1 + 2, 3);',
    '}',
  ].join('\n')
  assert.ok(validateTestCode(withUniqueSymbolFirst, { uniqueSymbol: 'int add(int, int)' }))

  const uniqueSymbolNotFirst = [
    '#include "gtest/gtest.h"',
    'class Base_MathTest : public ::testing::Test {};',
    'TEST_F(Base_MathTest, AddBasic) {',
    '  int x = 1;',
    '  RecordProperty("UniqueSymbol", "int add(int, int)");',
    '  EXPECT_EQ(x + 2, 3);',
    '}',
  ].join('\n')
  assert.throws(
    () => validateTestCode(uniqueSymbolNotFirst, { uniqueSymbol: 'int add(int, int)' }),
    /first statement/u,
  )

  // Parameterized fixture (TestWithParam) must be rejected for TEST_F
  const existingWithParam = [
    '#include "gtest/gtest.h"',
    'class Base_ParamFixture : public ::testing::TestWithParam<int> {};',
  ].join('\n')
  const badParamUse = [
    'TEST_F(Base_ParamFixture, InvalidUse) {',
    '  EXPECT_EQ(1, 1);',
    '}',
  ].join('\n')
  assert.throws(
    () => validateTestCode(badParamUse, { isAppend: true, existingText: existingWithParam }),
    /parameterized fixture Base_ParamFixture/u,
  )

  // header_comment validation
  assert.equal(validateHeaderComment('测试add在零值输入下的行为'), '测试add在零值输入下的行为')
  assert.throws(() => validateHeaderComment('验证add在零值输入下的行为'), /starting with "测试"/u)
  assert.throws(() => validateHeaderComment('测试1. 零值输入'), /numbering/u)
  assert.throws(() => validateHeaderComment('测试第一行\n第二行'), /single line/u)
})

test('new test file workflow stages, reviews, rejects unapproved apply, and writes after approval', async t => {
  const root = await fixture(t)
  const srcPath = join(root, 'math_ops.cpp')
  await writeFile(srcPath, 'int divide(int a, int b) {\n  if (b == 0) return 0;\n  return a / b;\n}\n')
  const registry = new Map()
  let decision = 'rejected'
  const agent = { id: 'agent-test-gen' }
  const ctx = {
    tools: { register(tool) { registry.set(tool.name, tool) } },
    workingDirectory: { async ensure() { return root } },
    approval: { async request(req) {
      assert.equal(req.agent, agent)
      assert.match(req.reason, /Review SHA-256/u)
      return decision
    } },
  }
  applyTestPlugin(ctx)
  const exec = { agent, signal: new AbortController().signal }

  const list = JSON.parse(await registry.get('test_inspect').execute({ path: 'math_ops.cpp' }, exec))
  const fnId = list.targets[0].id
  const detail = JSON.parse(await registry.get('test_inspect').execute({ path: 'math_ops.cpp', target: fnId, test_path: 'tests/math_ops_test.cpp' }, exec))
  assert.equal(detail.existingTest.sha, 'NEW_FILE')

  const testCode = [
    '#include "gtest/gtest.h"',
    'int divide(int a, int b);',
    'TEST(MathOpsTest, DivideNormalAndZero) {',
    '  EXPECT_EQ(divide(10, 2), 5);',
    '  EXPECT_EQ(divide(10, 0), 0);',
    '}',
  ].join('\n')
  const staged = JSON.parse(await registry.get('test_stage').execute({
    path: 'math_ops.cpp',
    source_sha: detail.sha,
    target: fnId,
    test_path: 'tests/math_ops_test.cpp',
    test_sha: 'NEW_FILE',
    test_code: testCode,
  }, exec))
  assert.equal(staged.isNewFile, true)
  assert.equal(staged.caseCount, 1)
  assert.equal(staged.gtestFilter, 'MathOpsTest.DivideNormalAndZero')
  if (clangAvailable) assert.equal(staged.syntaxCheck.errorsIncreased, false)
  await assert.rejects(stat(join(root, 'tests/math_ops_test.cpp')), /ENOENT/u)

  const reviewed = JSON.parse(await registry.get('test_review').execute({ draft_id: staged.draftId }, exec))
  const rejected = JSON.parse(await registry.get('test_apply').execute({ draft_id: staged.draftId, review_sha: reviewed.reviewSha }, exec))
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.applied, false)
  await assert.rejects(stat(join(root, 'tests/math_ops_test.cpp')), /ENOENT/u)

  decision = 'allowed-once'
  const applied = JSON.parse(await registry.get('test_apply').execute({ draft_id: staged.draftId, review_sha: reviewed.reviewSha }, exec))
  assert.equal(applied.status, 'applied')
  const written = await readFile(join(root, 'tests/math_ops_test.cpp'), 'utf8')
  assert.match(written, /TEST\(MathOpsTest, DivideNormalAndZero\)/u)
})

test('append mode with anchor preserves existing tests and adjacent doc comments without splitting them', async t => {
  const root = await fixture(t)
  await writeFile(
    join(root, 'box.cpp'),
    [
      'int gme_box_area(int w, int h) { return w > 0 && h > 0 ? w * h : 0; }',
      'int api_box_area(int w, int h) { return w > 0 && h > 0 ? w * h : 0; }',
    ].join('\n'),
  )
  const existingTestText = [
    '#include "gtest/gtest.h"',
    'int gme_box_area(int w, int h);',
    'int api_box_area(int w, int h);',
    'class Base_BoxTest : public ::testing::Test {};',
    '',
    '/**',
    ' * @brief 已有用例1注释（不可与 FirstCase 拆开）',
    ' */',
    'TEST_F(Base_BoxTest, FirstCase) {',
    '  RecordProperty("UniqueSymbol", "int gme_box_area(int, int)");',
    '  EXPECT_TRUE(same_acis_gme(gme_box_area(3, 4), api_box_area(3, 4)));',
    '}',
    '',
    '/// 已有用例2单行注释（不可与 SecondCase 拆开）',
    'TEST_F(Base_BoxTest, SecondCase) {',
    '  RecordProperty("UniqueSymbol", "int gme_box_area(int, int)");',
    '  EXPECT_EQ(gme_box_area(2, 2), 4);',
    '}',
    '',
  ].join('\r\n')
  await writeFile(join(root, 'box_test.cpp'), existingTestText)

  const parsed = parseExistingTests(existingTestText)
  assert.deepEqual(parsed.nonParameterizedFixtures, ['Base_BoxTest'])
  assert.deepEqual(parsed.uniqueSymbols, ['int gme_box_area(int, int)'])
  assert.equal(parsed.hasSameAcisGme, true)
  assert.equal(parsed.cases.length, 2)

  const source = await readSource(root, join(root, 'box.cpp'))
  const targetTest = await readOrInitTarget(root, join(root, 'box_test.cpp'))
  const fnId = inspectTestTarget(source).targets[0].id
  const appendSnippet = [
    'TEST_F(Base_BoxTest, NonPositiveDimensionsReturnZero) {',
    '  RecordProperty("UniqueSymbol", "int gme_box_area(int, int)");',
    '  EXPECT_TRUE(same_acis_gme(gme_box_area(0, 5), api_box_area(0, 5)));',
    '  EXPECT_TRUE(same_acis_gme(gme_box_area(-2, 5), api_box_area(-2, 5)));',
    '}',
  ].join('\n')

  // Insert right after FirstCase using anchor="Base_BoxTest.FirstCase"
  const staged = await stageTestDraft(source, targetTest, fnId, appendSnippet, 'append', {
    anchor: 'Base_BoxTest.FirstCase',
    uniqueSymbol: 'int gme_box_area(int, int)',
    headerComment: '测试gme_box_area在非正数尺寸输入下与ACIS行为一致',
  })
  assert.equal(staged.caseCount, 3)
  assert.equal(staged.addedCases.length, 1)
  assert.equal(staged.gtestFilter, 'Base_BoxTest.NonPositiveDimensionsReturnZero')
  if (clangAvailable) assert.equal(staged.syntaxCheck.errorsIncreased, false)

  await applyDraft(staged.id)
  const updated = await readFile(join(root, 'box_test.cpp'), 'utf8')
  // Verify the new test is between FirstCase and SecondCase's doc comment!
  const firstIdx = updated.indexOf('TEST_F(Base_BoxTest, FirstCase)')
  const newIdx = updated.indexOf('TEST_F(Base_BoxTest, NonPositiveDimensionsReturnZero)')
  const secondCommentIdx = updated.indexOf('/// 已有用例2单行注释（不可与 SecondCase 拆开）')
  const secondIdx = updated.indexOf('TEST_F(Base_BoxTest, SecondCase)')
  assert.ok(firstIdx < newIdx, 'new test must appear after FirstCase')
  assert.ok(newIdx < secondCommentIdx, 'new test must appear before SecondCase doc comment')
  assert.ok(secondCommentIdx < secondIdx, 'SecondCase doc comment must remain attached to SecondCase')
  assert.doesNotThrow(() => verifyExistingTestsPreserved(existingTestText, updated))
})
