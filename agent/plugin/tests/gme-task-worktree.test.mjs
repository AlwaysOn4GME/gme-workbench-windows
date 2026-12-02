import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareTaskWorktree, inspectTaskWorktree, captureTaskDiff, deleteTaskWorkspace } from '../gme-worktree/git.mjs'
import { validateTaskWrite } from '../gme-worktree/paths.mjs'

function git(...args) { return execFileSync('git', args, { encoding: 'utf8', timeout: 10000, maxBuffer: 100_000 }).trim() }
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'gme-worktree-'))
  const sub = join(base, 'test-repo'), sourceRoot = join(base, 'source'), home = join(base, 'agent-home')
  mkdirSync(sub); git('init', sub)
  writeFileSync(join(sub, 'sample_test.cpp'), 'old\n')
  git('-C', sub, 'add', '.')
  git('-C', sub, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-m', 'test base')
  mkdirSync(sourceRoot); git('init', sourceRoot)
  git('-C', sourceRoot, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'tests/gme')
  git('-C', sourceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-am', 'base')
  return { base, sourceRoot, home, baseSha: git('-C', sourceRoot, 'rev-parse', 'HEAD'), subSha: git('-C', sub, 'rev-parse', 'HEAD') }
}

test('two tasks get separate external worktrees, build roots and pinned test submodules', async () => {
  const f = fixture(), original = readFileSync(join(f.sourceRoot, 'tests/gme/sample_test.cpp'), 'utf8')
  const sourceRegistrations = git('-C', f.sourceRoot, 'worktree', 'list', '--porcelain')
  const submoduleRegistrations = git('-C', join(f.sourceRoot, 'tests/gme'), 'worktree', 'list', '--porcelain')
  const input = { sourceRoot: f.sourceRoot, home: f.home, baseSha: f.baseSha, confirmedRepositories: ['tests/gme'] }
  const [a, b] = await Promise.all(['task-a', 'task-b'].map(taskId => prepareTaskWorktree({ ...input, taskId })))
  assert.notEqual(a.root, b.root); assert.notEqual(a.buildRoot, b.buildRoot)
  assert.equal(a.repositories[0].sha, f.subSha)
  assert.equal(git('-C', join(a.root, 'tests/gme'), 'rev-parse', 'HEAD'), f.subSha)
  assert.equal(readFileSync(join(f.sourceRoot, 'tests/gme/sample_test.cpp'), 'utf8'), original)
  assert.equal(git('-C', f.sourceRoot, 'rev-parse', 'HEAD'), f.baseSha)
  assert.equal((await inspectTaskWorktree({ ...a, sourceRoot: f.sourceRoot })).ok, true)
  const stopped = { id: 'task-a', state: 'needs_attention', input: { sourceRoot: f.sourceRoot } }
  await deleteTaskWorkspace(stopped, f.home)
  await deleteTaskWorkspace(stopped, f.home)
  assert.equal(existsSync(a.root), false)
  assert.equal(existsSync(a.buildRoot), false)
  assert.equal(existsSync(b.root), true)
  assert.equal(existsSync(b.buildRoot), true)
  assert.equal(git('-C', f.sourceRoot, 'worktree', 'list', '--porcelain'), sourceRegistrations)
  assert.equal(git('-C', join(f.sourceRoot, 'tests/gme'), 'worktree', 'list', '--porcelain'), submoduleRegistrations)
  assert.equal(readFileSync(join(f.sourceRoot, 'tests/gme/sample_test.cpp'), 'utf8'), original)
})

test('deletion removes only a checkpointed legacy Git worktree and its own registration', async () => {
  const f = fixture(), id = 'legacy-clone'
  const root = join(f.home, 'worktrees', id)
  const peer = join(f.home, 'worktrees', 'legacy-peer')
  const build = join(f.home, 'builds', id)
  mkdirSync(build, { recursive: true })
  git('-C', f.sourceRoot, 'worktree', 'add', '--detach', root, f.baseSha)
  git('-C', f.sourceRoot, 'worktree', 'add', '--detach', peer, f.baseSha)
  git('-C', root, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init')
  const task = { id, state: 'review_ready', input: { sourceRoot: f.sourceRoot, baseSha: f.baseSha } }
  const checkpoint = { taskId: id, root, sourceRoot: f.sourceRoot, baseSha: f.baseSha }
  const registration = join(f.sourceRoot, '.git', 'worktrees', id)
  const backlink = join(registration, 'gitdir')
  const original = readFileSync(backlink, 'utf8')
  await assert.rejects(deleteTaskWorkspace(task, f.home, { ...checkpoint, root: peer }),
    /Legacy worktree registration requires maintenance/u)
  writeFileSync(backlink, join(peer, '.git') + '\n')
  await assert.rejects(deleteTaskWorkspace(task, f.home, checkpoint), /does not belong/u)
  assert.equal(existsSync(root), true)
  assert.equal(existsSync(build), true)
  writeFileSync(backlink, original)
  await deleteTaskWorkspace(task, f.home, checkpoint)
  await deleteTaskWorkspace(task, f.home, checkpoint)
  assert.equal(existsSync(root), false)
  assert.equal(existsSync(build), false)
  assert.equal(existsSync(registration), false)
  assert.equal(existsSync(peer), true)
  assert.equal(git('-C', f.sourceRoot, 'rev-parse', 'HEAD'), f.baseSha)
})

test('code task initializes pinned ACIS build dependency without granting it a publish branch', async () => {
  const f = fixture(), sdk = join(f.base, 'acis-repo')
  mkdirSync(sdk); git('init', sdk)
  writeFileSync(join(sdk, 'CMakeLists.txt'), 'add_library(acis INTERFACE)\n')
  git('-C', sdk, 'add', '.')
  git('-C', sdk, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-m', 'sdk base')
  git('-C', f.sourceRoot, '-c', 'protocol.file.allow=always', 'submodule', 'add', sdk, '_deps/acis')
  git('-C', f.sourceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-am', 'pin sdk')
  const sdkSha = git('-C', sdk, 'rev-parse', 'HEAD')
  const tree = await prepareTaskWorktree({ taskId: 'build-deps', sourceRoot: f.sourceRoot, home: f.home,
    baseSha: git('-C', f.sourceRoot, 'rev-parse', 'HEAD'), confirmedRepositories: ['tests/gme'], buildDependencies: true })
  assert.equal(existsSync(join(tree.root, '_deps/acis/CMakeLists.txt')), true)
  assert.equal(git('-C', join(tree.root, '_deps/acis'), 'rev-parse', 'HEAD'), sdkSha)
  assert.deepEqual(tree.repositories.map(repo => repo.path), ['tests/gme'])
  assert.equal((await inspectTaskWorktree({ ...tree, confirmedPaths: [] })).ok, true)
  writeFileSync(join(tree.root, '_deps/acis/CMakeLists.txt'), 'changed\n')
  assert.equal((await inspectTaskWorktree({ ...tree, confirmedPaths: [] })).ok, false)
})

test('write fence admits only confirmed files and rejects traversal and symlinks', async () => {
  const f = fixture()
  const tree = await prepareTaskWorktree({ taskId: 'fence', sourceRoot: f.sourceRoot, home: f.home, baseSha: f.baseSha, confirmedRepositories: ['tests/gme'] })
  const confirmedPaths = ['tests/gme/sample_test.cpp', 'tests/gme/new_test.cpp', 'tests/gme/linked/new.cpp']
  assert.equal(validateTaskWrite({ root: tree.root, confirmedPaths, path: 'tests/gme/sample_test.cpp' }), join(tree.root, 'tests/gme/sample_test.cpp'))
  assert.equal(validateTaskWrite({ root: tree.root, confirmedPaths, path: 'tests/gme/new_test.cpp' }), join(tree.root, 'tests/gme/new_test.cpp'))
  assert.throws(() => validateTaskWrite({ root: tree.root, confirmedPaths, path: '../escape' }), /path|scope/i)
  assert.throws(() => validateTaskWrite({ root: tree.root, confirmedPaths, path: 'tests/gme/unconfirmed.cpp' }), /scope/i)
  const outside = join(f.base, 'outside'); mkdirSync(outside)
  symlinkSync(outside, join(tree.root, 'tests/gme/linked'), 'junction')
  assert.throws(() => validateTaskWrite({ root: tree.root, confirmedPaths, path: 'tests/gme/linked/new.cpp' }), /symlink|scope|outside/i)
  assert.equal(existsSync(join(outside, 'new.cpp')), false)
})

test('worktree home inside source and uninitialized submodule are blocked', async () => {
  const f = fixture()
  await assert.rejects(prepareTaskWorktree({ taskId: 'unsafe', sourceRoot: f.sourceRoot, home: join(f.sourceRoot, 'agent-home'), baseSha: f.baseSha, confirmedRepositories: ['tests/gme'] }), /home|source/i)
  await assert.rejects(prepareTaskWorktree({ taskId: 'missing', sourceRoot: f.sourceRoot, home: f.home, baseSha: f.baseSha, confirmedRepositories: ['tests/missing'] }), /submodule|repository/i)
})

test('resume inspection rejects unconfirmed dirty files', async () => {
  const f = fixture()
  const tree = await prepareTaskWorktree({ taskId: 'inspect', sourceRoot: f.sourceRoot, home: f.home, baseSha: f.baseSha, confirmedRepositories: ['tests/gme'] })
  writeFileSync(join(tree.root, 'tests/gme/sample_test.cpp'), 'changed\n')
  assert.equal((await inspectTaskWorktree({ ...tree, confirmedPaths: ['tests/gme/sample_test.cpp'] })).ok, true)
  writeFileSync(join(tree.root, 'tests/gme/extra.cpp'), 'unconfirmed\n')
  assert.equal((await inspectTaskWorktree({ ...tree, confirmedPaths: ['tests/gme/sample_test.cpp'] })).ok, false)
  writeFileSync(join(tree.root, 'outside.txt'), 'unconfirmed\n')
  assert.equal((await inspectTaskWorktree({ ...tree, confirmedPaths: ['tests/gme/sample_test.cpp'] })).ok, false)
})

test('pinned task worktree survives original checkout HEAD advance', async () => {
  const f = fixture()
  const tree = await prepareTaskWorktree({ taskId: 'head-advance', sourceRoot: f.sourceRoot, home: f.home, baseSha: f.baseSha, confirmedRepositories: ['tests/gme'] })
  writeFileSync(join(f.sourceRoot, 'README.md'), 'new source checkout commit\n')
  git('-C', f.sourceRoot, 'add', 'README.md')
  git('-C', f.sourceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-m', 'advance')
  assert.equal((await inspectTaskWorktree({ ...tree, confirmedPaths: [] })).ok, true)
})

test('preparation reconciles a task worktree left by a crash before checkpoint', async () => {
  const f = fixture(), input = { taskId: 'replay', sourceRoot: f.sourceRoot, home: f.home, baseSha: f.baseSha, confirmedRepositories: ['tests/gme'] }
  const first = await prepareTaskWorktree(input)
  const again = await prepareTaskWorktree(input)
  assert.equal(again.root, first.root)
  assert.equal(again.repositories[0].sha, f.subSha)
})

test('confirmed test changes produce a readable evidence diff', async () => {
  const f = fixture()
  const tree = await prepareTaskWorktree({ taskId: 'diff', sourceRoot: f.sourceRoot, home: f.home, baseSha: f.baseSha, confirmedRepositories: ['tests/gme'] })
  writeFileSync(join(tree.root, 'tests/gme/sample_test.cpp'), 'new\n')
  const text = await captureTaskDiff({ scope: { testPaths: ['tests/gme/sample_test.cpp'] } }, tree)
  assert.match(text, /-old/u)
  assert.match(text, /\+new/u)
})

test('evidence diff preserves a BOM and shows only the added comment', async () => {
  const f = fixture(), file = join(f.sourceRoot, 'tests/gme/sample_test.cpp')
  writeFileSync(file, '\uFEFFfirst\r\nsecond\r\n')
  git('-C', join(f.sourceRoot, 'tests/gme'), 'add', 'sample_test.cpp')
  git('-C', join(f.sourceRoot, 'tests/gme'), '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-m', 'bom source')
  git('-C', join(f.sourceRoot, 'tests/gme'), 'push', 'origin', 'HEAD:refs/heads/main')
  git('-C', f.sourceRoot, 'add', 'tests/gme')
  git('-C', f.sourceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-m', 'pin bom source')
  const tree = await prepareTaskWorktree({ taskId: 'bom-diff', sourceRoot: f.sourceRoot, home: f.home,
    baseSha: git('-C', f.sourceRoot, 'rev-parse', 'HEAD'), confirmedRepositories: ['tests/gme'] })
  writeFileSync(join(tree.root, 'tests/gme/sample_test.cpp'), '\uFEFFfirst\r\n// added\r\nsecond\r\n')
  const diff = await captureTaskDiff({ scope: { writePaths: ['tests/gme/sample_test.cpp'] } }, tree)
  assert.match(diff, /\+\/\/ added/u)
  assert.doesNotMatch(diff, /-first|-second/u)
})

test('diff capture skips a confirmed new file that the draft never created', async () => {
  const f = fixture()
  const tree = await prepareTaskWorktree({ taskId: 'optional-new', sourceRoot: f.sourceRoot, home: f.home,
    baseSha: f.baseSha, confirmedRepositories: ['tests/gme'] })
  writeFileSync(join(tree.root, 'tests/gme/sample_test.cpp'), 'new\n')
  const text = await captureTaskDiff({ scope: { writePaths: ['tests/gme/sample_test.cpp', 'tests/gme/optional_new.cpp'],
    files: [{ path: 'tests/gme/sample_test.cpp', sourceSha: 'existing' },
      { path: 'tests/gme/optional_new.cpp', sourceSha: 'NEW_FILE', isNew: true }] } }, tree)
  assert.match(text, /\+new/u)
  assert.doesNotMatch(text, /optional_new/u)
})
