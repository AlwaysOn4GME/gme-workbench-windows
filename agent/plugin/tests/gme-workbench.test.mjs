import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'

test('workbench client entry resolves to the task shell', async () => {
  const manifest = JSON.parse(await readFile(resolve(import.meta.dirname, '../gme-workbench/package.json'), 'utf8'))
  assert.equal(manifest.exports?.['./client'], './shell.js')
  const shell = await readFile(resolve(import.meta.dirname, '../gme-workbench/shell.js'), 'utf8')
  assert.match(shell, /gmeWorkbenchPages/u)
  assert.match(shell, /key: 'gme-tasks'/u)
})
