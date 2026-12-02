import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { extractFunctions, readSource, applyDraft, stageDraft } from '../shared/core.mjs'
import { apply as applyCommentPlugin, inspectComment, stageCommentText } from '../comment-generation/index.mjs'
import { apply as applyClonePlugin, scanClones, stageClone, suggestionFor } from '../clone-refactor/index.mjs'

const repo = resolve(import.meta.dirname, '../../..')
const tools = join(repo, '.tools')

async function fixture(t) {
  await mkdir(tools, { recursive: true })
  const root = await mkdtemp(join(tools, 'plugin-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'home')
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous })
  return root
}

test('comment draft leaves source unchanged and rejects a stale apply', async t => {
  const root = await fixture(t)
  const path = join(root, 'sample.cpp')
  const original = 'int add(int a, int b) {\r\n  return a + b;\r\n}\r\n'
  await writeFile(path, original)
  const source = await readSource(root, path)
  const targets = inspectComment(source, 'function').targets
  assert.equal(targets.length, 1)
  const context = inspectComment(source, 'function', targets[0].id)
  assert.match(context.fullSource, /return a \+ b/u)
  const after = stageCommentText(source, 'function', targets[0].id, '/**\n * @brief 返回两个整数的和。\n */')
  assert.match(after, /@note 该注释由 AI-Coding 生成/u)
  assert.match(after, /\r\n/u)
  const draft = await stageDraft('comment-generation', [source], [after])
  assert.equal(await readFile(path, 'utf8'), original)
  await writeFile(path, original + '// changed\r\n')
  await assert.rejects(applyDraft(draft.id), /Stale or changed source/u)
})

test('explicit apply writes one reviewed comment exactly once', async t => {
  const root = await fixture(t)
  const path = join(root, 'sample.cpp')
  await writeFile(path, '\ufeffint add(int a, int b) { return a + b; }\r\n')
  const source = await readSource(root, path)
  const after = stageCommentText(source, 'document', '', '/**\n * @file sample.cpp\n * @brief 包含整数求和函数。\n */')
  const draft = await stageDraft('comment-generation', [source], [after])
  await applyDraft(draft.id)
  const applied = await readFile(path, 'utf8')
  assert.ok(applied.startsWith('\ufeff'))
  assert.match(applied, /@file sample\.cpp/u)
  await assert.rejects(applyDraft(draft.id), /ENOENT/u)
})

test('line comments are Chinese, preserve indentation, and reject English-only drafts', async t => {
  const root = await fixture(t)
  const path = join(root, 'line.cpp')
  await writeFile(path, 'int square(int x) {\r\n  return x * x;\r\n}\r\n')
  const source = await readSource(root, path)
  assert.equal(inspectComment(source, 'line', '2').target, '2')
  const after = stageCommentText(source, 'line', '2', '// 返回输入值的平方。')
  assert.match(after, /  \/\/ 返回输入值的平方。\r\n  return x \* x;/u)
  assert.throws(() => stageCommentText(source, 'line', '2', '// Returns the square.'), /Chinese content/u)
})

test('model-facing source tools require a DSH Session', async () => {
  const registry = new Map()
  const ctx = { tools: { register(tool) { registry.set(tool.name, tool) } } }
  applyCommentPlugin(ctx)
  applyClonePlugin(ctx)
  const exec = { signal: new AbortController().signal }
  await assert.rejects(registry.get('comment_inspect').execute({ path: 'sample.cpp', mode: 'document' }, exec), /DSH Session/u)
  await assert.rejects(registry.get('clone_scan').execute({ scope: '.' }, exec), /DSH Session/u)
})

test('clone scan distinguishes exact and renamed lexical candidates; staging stays bounded', async t => {
  const root = await fixture(t)
  const body = 'int total(int x) { int y = x + 3; if (y > 10) { y = y - 2; } return y * 2; }\n'
  await writeFile(join(root, 'a.cpp'), body)
  await writeFile(join(root, 'b.cpp'), body.replace('total', 'identical'))
  await writeFile(join(root, 'c.cpp'), body.replaceAll('total', 'sum').replaceAll('y', 'z'))
  const scan = await scanClones(root)
  assert.ok(scan.pairs.some(pair => pair.type === 'Type1'))
  assert.ok(scan.pairs.some(pair => pair.type === 'Type2'))
  const pair = scan.pairs.find(item => item.type === 'Type1')
  const renamed = scan.pairs.find(item => item.type === 'Type2')
  assert.ok(suggestionFor(renamed).evidence.differingTokenExamples.length > 0)
  const draft = await stageClone(root, pair, [{ path: pair.left.path, oldText: 'return y * 2;', newText: 'return y + y;' }],
    'Replace the expression only as a controlled draft; both paths still require compilation and behavior tests.')
  assert.match(draft.preview, /return y \+ y/u)
  assert.equal(await readFile(join(root, pair.left.path), 'utf8'), body)
  await assert.rejects(stageClone(root, pair, [{ path: 'outside.cpp', oldText: 'return y * 2;', newText: 'return y;' }],
    'This proposal is long enough but its path is outside the candidate files.'), /candidate source files/u)
})

test('both Cordis plugins register their model-facing tools', () => {
  const names = []
  const ctx = { tools: { register(tool) { names.push(tool.name) } } }
  applyCommentPlugin(ctx)
  applyClonePlugin(ctx)
  assert.deepEqual(names.sort(), ['clone_apply', 'clone_inspect', 'clone_review', 'clone_scan', 'clone_stage', 'clone_suggest',
    'comment_apply', 'comment_inspect', 'comment_read', 'comment_review', 'comment_stage'])
})

test('comment workflow reviews and applies inside a DSH Session only after UI approval', async t => {
  const root = await fixture(t)
  const path = join(root, 'sample.cpp')
  await writeFile(path, 'int add(int a, int b) { return a + b; }\n')
  const registry = new Map()
  let decision = 'rejected'
  const agent = { id: 'agent-test' }
  const ctx = {
    tools: { register(tool) { registry.set(tool.name, tool) } },
    workingDirectory: { async ensure() { return root } },
    approval: { async request(request) {
      assert.equal(request.agent, agent)
      assert.match(request.reason, /Review SHA-256/u)
      return decision
    } },
  }
  applyCommentPlugin(ctx)
  const exec = { agent, callId: 'call-test', signal: new AbortController().signal }
  const inspect = JSON.parse(await registry.get('comment_inspect').execute({ path, mode: 'function' }, exec))
  const target = inspect.targets[0].id
  const details = JSON.parse(await registry.get('comment_inspect').execute({ path, mode: 'function', target }, exec))
  const staged = JSON.parse(await registry.get('comment_stage').execute({ path, mode: 'function', target,
    source_sha: details.sha, comment: '/**\n * @brief 返回两个整数的和。\n */' }, exec))
  const reviewed = JSON.parse(await registry.get('comment_review').execute({ draft_id: staged.draftId }, exec))
  assert.match(reviewed.preview, /@brief/u)
  assert.equal((await registry.get('comment_apply').execute({ draft_id: staged.draftId,
    review_sha: reviewed.reviewSha }, exec)).includes('"applied":false'), true)
  assert.doesNotMatch(await readFile(path, 'utf8'), /@brief/u)
  decision = 'allowed-once'
  const applied = JSON.parse(await registry.get('comment_apply').execute({ draft_id: staged.draftId,
    review_sha: reviewed.reviewSha }, exec))
  assert.equal(applied.status, 'applied')
  assert.match(await readFile(path, 'utf8'), /@brief/u)
})

test('large document inspection can read numbered source slices without changing files', async t => {
  const root = await fixture(t)
  const path = join(root, 'large.cpp')
  const content = ('// context line\n').repeat(5000) + 'int tail() { return 42; }\n'
  await writeFile(path, content)
  const registry = new Map()
  const ctx = { tools: { register(tool) { registry.set(tool.name, tool) } },
    workingDirectory: { async ensure() { return root } } }
  applyCommentPlugin(ctx)
  const exec = { agent: { id: 'agent-test' }, signal: new AbortController().signal }
  const document = JSON.parse(await registry.get('comment_inspect').execute({ path, mode: 'document' }, exec))
  assert.equal(document.fullSource, undefined)
  assert.ok(document.lineCount > 5000)
  const tail = JSON.parse(await registry.get('comment_read').execute({ path, source_sha: document.sha,
    start_line: 5000, max_lines: 3 }, exec))
  assert.ok(tail.lines.some(line => /return 42/u.test(line.text)))
  assert.equal(await readFile(path, 'utf8'), content)
})

test('clone review and apply reject a different Session workspace and changed source', async t => {
  const root = await fixture(t)
  const other = await mkdtemp(join(tools, 'plugin-other-'))
  t.after(() => rm(other, { recursive: true, force: true }))
  const body = 'int total(int x) { int y = x + 3; if (y > 10) { y = y - 2; } return y * 2; }\n'
  await writeFile(join(root, 'left.cpp'), body)
  await writeFile(join(root, 'right.cpp'), body)
  const pair = (await scanClones(root)).pairs[0]
  const draft = await stageClone(root, pair, [{ path: pair.left.path, oldText: 'return y * 2;', newText: 'return y + y;' }],
    'Review this change before applying; this controlled test has no build or behavior validation.')
  const registry = new Map()
  let cwd = other
  const ctx = { tools: { register(tool) { registry.set(tool.name, tool) } },
    workingDirectory: { async ensure() { return cwd } },
    approval: { async request() { return 'allowed-once' } } }
  applyClonePlugin(ctx)
  const exec = { agent: { id: 'agent-test' }, callId: 'call-test', signal: new AbortController().signal }
  await assert.rejects(registry.get('clone_review').execute({ draft_id: draft.id }, exec), /another Session workspace/u)
  cwd = root
  const reviewed = JSON.parse(await registry.get('clone_review').execute({ draft_id: draft.id }, exec))
  await writeFile(join(root, pair.left.path), body + '// changed\n')
  await assert.rejects(registry.get('clone_apply').execute({ draft_id: draft.id,
    review_sha: reviewed.reviewSha }, exec), /Stale or changed source/u)
})

test('approved clone application runs through DSH tools and reports missing verification', async t => {
  const root = await fixture(t)
  const body = 'int total(int x) { int y = x + 3; if (y > 10) { y = y - 2; } return y * 2; }\n'
  await writeFile(join(root, 'left.cpp'), body)
  await writeFile(join(root, 'right.cpp'), body)
  const registry = new Map()
  let approvalReason = ''
  const ctx = { tools: { register(tool) { registry.set(tool.name, tool) } },
    workingDirectory: { async ensure() { return root } },
    approval: { async request(request) { approvalReason = request.reason; return 'allowed-once' } } }
  applyClonePlugin(ctx)
  const exec = { agent: { id: 'agent-test' }, callId: 'clone-call', signal: new AbortController().signal }
  const scanned = JSON.parse(await registry.get('clone_scan').execute({ scope: '.' }, exec))
  const pair = scanned.candidates[0]
  const inspected = JSON.parse(await registry.get('clone_inspect').execute({ candidate_id: pair.candidateId }, exec))
  assert.match(inspected.left.fullSource, /return y \* 2/u)
  const staged = JSON.parse(await registry.get('clone_stage').execute({ candidate_id: pair.candidateId,
    rationale: 'Use a controlled replacement for this fixture, then inspect the exact diff and rescan.',
    changes_json: JSON.stringify([{ path: inspected.left.path, oldText: 'return y * 2;', newText: 'return y + y;' }]) }, exec))
  const reviewed = JSON.parse(await registry.get('clone_review').execute({ draft_id: staged.draftId }, exec))
  await assert.rejects(registry.get('clone_apply').execute({ draft_id: staged.draftId,
    review_sha: '0'.repeat(64) }, exec), /Draft changed since review/u)
  const applied = JSON.parse(await registry.get('clone_apply').execute({ draft_id: staged.draftId,
    review_sha: reviewed.reviewSha }, exec))
  assert.match(approvalReason, /unverified/u)
  assert.equal(applied.status, 'applied')
  assert.equal(applied.verification, 'not-run')
  const rescanned = JSON.parse(await registry.get('clone_scan').execute({ scope: '.' }, exec))
  assert.equal(rescanned.candidates.length, 0)
})

test('applied clone draft removes the selected exact-token pair', async t => {
  const root = await fixture(t)
  const body = 'int total(int x) { int y = x + 3; if (y > 10) { y = y - 2; } return y * 2; }\n'
  await writeFile(join(root, 'left.cpp'), body)
  await writeFile(join(root, 'right.cpp'), body)
  const pair = (await scanClones(root)).pairs[0]
  assert.equal(pair.type, 'Type1')
  const draft = await stageClone(root, pair, [{ path: pair.left.path, oldText: 'return y * 2;', newText: 'return y + y;' }],
    'This fixture changes one branch and must be rescanned after a human-approved application.')
  await applyDraft(draft.id)
  assert.equal((await scanClones(root)).pairs.length, 0)
})

