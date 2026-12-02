import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listModules, listFiles, scanDefinitions } from '../gme-source-catalog/catalog.mjs'
import { createCatalogApi } from '../gme-source-catalog/index.mjs'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim()
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gme-catalog-'))
  const sub = join(root, 'base-repo'), sourceRoot = join(root, 'source')
  mkdirSync(join(sub, 'src'), { recursive: true }); git('init', sub)
  writeFileSync(join(sub, 'src/vers.cpp'), 'int Foo::tag() { return 1; }\nint Foo::tag(int x) { return x; }\n')
  git('-C', sub, 'add', '.'); git('-C', sub, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-m', 'base')
  mkdirSync(sourceRoot); git('init', sourceRoot)
  git('-C', sourceRoot, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'module/base')
  git('-C', sourceRoot, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit', '-am', 'pin')
  return { root, sourceRoot, task: { id: 'fixture', state: 'draft', input: { sourceRoot, baseSha: git('-C', sourceRoot, 'rev-parse', 'HEAD') } } }
}

test('catalog lists pinned module files and distinct function definitions', async () => {
  const { task } = fixture()
  assert.deepEqual((await listModules(task)).map(x => [x.path, x.ready]), [['module/base', true]])
  assert.deepEqual((await listFiles(task, 'module/base')).map(x => x.path), ['module/base/src/vers.cpp'])
  assert.ok((await listFiles(task, 'module/base'))[0].bytes > 0)
  const scan = await scanDefinitions(task, ['module/base/src/vers.cpp'])
  assert.equal(scan.errors.length, 0)
  assert.equal(scan.candidates.length, 2)
  assert.notEqual(scan.candidates[0].key, scan.candidates[1].key)
  assert.ok(scan.candidates.every(x => x.path === 'module/base/src/vers.cpp' && x.sourceSha.length === 64))
})

test('catalog reports unavailable module and rejects paths outside pinned source', async () => {
  const f = fixture()
  rmSync(join(f.sourceRoot, 'module/base'), { recursive: true, force: true })
  assert.equal((await listModules(f.task))[0].ready, false)
  await assert.rejects(listFiles(f.task, 'module/base'), /unavailable|missing/i)
  await assert.rejects(scanDefinitions(f.task, ['../outside.cpp']), /path|relative/i)
})

test('catalog rejects symlink and oversized source', async () => {
  const f = fixture(), sourceDir = join(f.sourceRoot, 'module/base/src')
  rmSync(sourceDir, { recursive: true })
  symlinkSync(join(f.root, 'base-repo/src'), sourceDir, 'junction')
  const linked = await scanDefinitions(f.task, ['module/base/src/vers.cpp'])
  assert.match(linked.errors[0].reason, /symlink/i)
  const g = fixture(), path = join(g.sourceRoot, 'module/base/src/vers.cpp')
  writeFileSync(path, 'x'.repeat(256 * 1024 + 1))
  const large = await scanDefinitions(g.task, ['module/base/src/vers.cpp'])
  assert.match(large.errors[0].reason, /262144/i)
})

test('catalog HTTP route is scoped to an existing draft and same origin', async () => {
  const f = fixture(), fetch = createCatalogApi(id => id === 'fixture' ? f.task : null)
  const base = 'http://localhost/api/gme-source-catalog?id=fixture'
  const modules = await (await fetch(new Request(`${base}&kind=modules`))).json()
  assert.equal(modules.modules[0].path, 'module/base')
  const rejected = await fetch(new Request(`${base}&kind=functions`, { method: 'POST', headers: { origin: 'http://evil.test' }, body: JSON.stringify({ sourcePaths: ['module/base/src/vers.cpp'] }) }))
  assert.equal(rejected.status, 403)
  const missing = await fetch(new Request('http://localhost/api/gme-source-catalog?id=other&kind=modules'))
  assert.equal(missing.status, 404)
})
