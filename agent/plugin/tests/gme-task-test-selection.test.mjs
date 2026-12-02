import test from 'node:test'
import assert from 'node:assert/strict'
import { validateVersionedTestScope, testInterfaceLabel } from '../test-generation/scope.mjs'

test('versioned test scope pins selected function identity and source SHA', async () => {
  const path = 'module/base/src/vers.cpp'
  const candidate = { key: `${path}::10:Foo::tag`, path, id: 'Foo::tag', start: 10, signature: 'int Foo::tag()', line: 2, sourceSha: 'a'.repeat(64) }
  const task = { input: { sourceRoot: 'C:/fixture', baseSha: 'b'.repeat(40) } }
  const scope = { targets: [candidate], interfaces: [testInterfaceLabel(candidate)], count: 1, sourcePaths: [path], repositories: ['tests/gme'], testPaths: ['tests/gme/src/base/base_vers_test.cpp'] }
  const scan = async () => ({ candidates: [candidate], errors: [] })
  const accepted = await validateVersionedTestScope(task, scope, scan)
  assert.deepEqual(accepted.targets, [candidate])
  assert.deepEqual(accepted.interfaces, [testInterfaceLabel(candidate)])
  await assert.rejects(validateVersionedTestScope(task, { ...scope, targets: [{ ...candidate, sourceSha: 'c'.repeat(64) }] }, scan), /changed|SHA|candidate/i)
  await assert.rejects(validateVersionedTestScope(task, { ...scope, interfaces: [candidate.key, candidate.key] }, scan), /count|duplicate|mismatch/i)
})
