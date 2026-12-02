import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preflight } from '../gme-verify/environment.mjs'
import { verifyTask } from '../gme-verify/cmake.mjs'

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'gme-verify-')), root = join(base, 'worktree'), buildRoot = join(base, 'build')
  mkdirSync(join(root, 'tests/gme'), { recursive: true }); mkdirSync(buildRoot)
  const task = { id: 'verify-one', scope: { interfaces: ['sample'], repositories: ['tests/gme'] }, verification: { module: 'KERNEL', gtestFilter: 'KernelTest.Sample' } }
  return { base, root, buildRoot, task }
}

test('preflight distinguishes missing compiler/ACIS/Qt from unused Qt', async () => {
  const f = fixture()
  const base = { hasCompiler: true, hasCmake: true, hasAcis: true, hasQt: false, hasTestSubmodule: true }
  assert.equal((await preflight(f.task, { root: f.root }, undefined, { probe: async () => base })).ok, true)
  for (const key of ['hasCompiler', 'hasAcis', 'hasTestSubmodule']) {
    const value = await preflight(f.task, { root: f.root }, undefined, { probe: async () => ({ ...base, [key]: false }) })
    assert.equal(value.ok, false); assert.ok(value.missing.some(x => x.code))
  }
  f.task.verification.requiresQt = true
  assert.equal((await preflight(f.task, { root: f.root }, undefined, { probe: async () => base })).ok, false)
})

test('verify uses module-selective CMake flags and requires new GoogleTest XML', async () => {
  const f = fixture(), calls = []
  const run = async (command, args) => {
    calls.push([command, args])
    if (args.some(x => String(x).startsWith('--gtest_output='))) {
      const xmlPath = args.find(x => x.startsWith('--gtest_output=xml:')).slice('--gtest_output=xml:'.length)
      writeFileSync(xmlPath, '<testsuites tests="1" failures="0"><testsuite><testcase classname="KernelTest" name="Sample"/></testsuite></testsuites>')
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  const result = await verifyTask(f.task, { root: f.root }, f.buildRoot, undefined, { run, preflight: async () => ({ ok: true, missing: [] }), testExecutable: join(f.buildRoot, 'tests.exe') })
  assert.equal(result.status, 'passed')
  assert.ok(calls[0][1].includes('-DBUILD_ALL_MODULE=OFF'))
  assert.ok(calls[0][1].includes('-DDEVELOP_KERNEL=ON'))
  assert.ok(calls[2][1].includes('--gtest_filter=KernelTest.Sample'))
  const noXml = await verifyTask(f.task, { root: f.root }, join(f.base, 'other-build'), undefined, { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), preflight: async () => ({ ok: true, missing: [] }), testExecutable: join(f.buildRoot, 'tests.exe') })
  assert.equal(noXml.status, 'code-failed')
})

test('compile and test failures cannot pass verification', async () => {
  const f = fixture()
  const result = await verifyTask(f.task, { root: f.root }, f.buildRoot, undefined, { run: async () => ({ exitCode: 1, stdout: '', stderr: 'compiler error' }), preflight: async () => ({ ok: true, missing: [] }) })
  assert.equal(result.status, 'code-failed')
  assert.equal(result.commands.length, 1)
})

test('GoogleTest XML accepts the normal name-before-classname attribute order', async () => {
  const f = fixture()
  const result = await verifyTask(f.task, { root: f.root }, f.buildRoot, undefined, {
    preflight: async () => ({ ok: true, missing: [] }), testExecutable: join(f.buildRoot, 'tests.exe'),
    run: async (_command, args) => {
      const output = args.find(x => String(x).startsWith('--gtest_output=xml:'))
      if (output) writeFileSync(output.slice('--gtest_output=xml:'.length), '<testsuites tests="1" failures="0"><testsuite><testcase name="Sample" status="run" classname="KernelTest"/></testsuite></testsuites>')
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })
  assert.equal(result.status, 'passed')
})

test('multiple new cases pass only when every requested case ran, and stale XML cannot pass retry', async () => {
  const f = fixture()
  f.task.verification.gtestFilter = 'KernelTest.First:KernelTest.Second'
  const xmlPath = join(f.buildRoot, 'new-cases.xml')
  writeFileSync(xmlPath, '<testsuites failures="0"><testcase name="Old" classname="KernelTest"/></testsuites>')
  const run = async (_command, args) => {
    if (args.some(x => String(x).startsWith('--gtest_output='))) writeFileSync(xmlPath,
      '<testsuites failures="0"><testcase name="First" classname="KernelTest"/><testcase name="Second" classname="KernelTest"/></testsuites>')
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  const options = { run, preflight: async () => ({ ok: true, missing: [] }), testExecutable: join(f.buildRoot, 'tests.exe') }
  assert.equal((await verifyTask(f.task, { root: f.root }, f.buildRoot, undefined, options)).status, 'passed')
  const stale = await verifyTask(f.task, { root: f.root }, f.buildRoot, undefined, { ...options, run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) })
  assert.equal(stale.status, 'code-failed')
})
