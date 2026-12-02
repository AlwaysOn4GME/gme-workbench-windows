import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(readFileSync(join(project, 'platform.json'), 'utf8'))
const runtime = realpathSync(process.env.GME_DSH_RUNTIME || join(project, '.tools', 'dsh-0.2.2-rc.5'))
const scope = join(runtime, 'node_modules', '@deepseek-ai')
if (JSON.parse(readFileSync(join(scope, 'dsh', 'package.json'), 'utf8')).version !== manifest.dsh) {
  throw new Error('Install @deepseek-ai/dsh@' + manifest.dsh)
}
const plugins = join(project, 'agent', 'plugin')
const home = resolve(project, '.state', 'dsh-home')
const profile = join(home, 'profiles', 'web')
const dependencies = {}
function link(target, path) {
  const actual = realpathSync(target)
  mkdirSync(dirname(path), { recursive: true })
  if (lstatSync(path, { throwIfNoEntry: false })) {
    if (realpathSync(path) !== actual) throw new Error('Existing link has a different target: ' + path)
  } else symlinkSync(actual, path, process.platform === 'win32' ? 'junction' : 'dir')
}
for (const name of manifest.bundles) {
  if (name.startsWith('@deepseek-ai/')) continue
  const folder = join(plugins, manifest.components[name].directory)
  const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
  if (pkg.name !== name || pkg.engines.dsh !== '=' + manifest.dsh ||
      !existsSync(join(folder, pkg.dsh.bundle.patch)) || !existsSync(join(folder, pkg.main || pkg.exports['.']))) {
    throw new Error('Invalid plugin checkout: ' + name)
  }
  link(folder, join(profile, 'node_modules', name))
  dependencies[name] = 'link:' + folder.replaceAll('\\', '/')
}
for (const name of ['dsh-tools', 'dsh-llm']) {
  link(join(scope, name), join(plugins, 'node_modules', '@deepseek-ai', name))
}
const config = { name: 'gme-workbench-' + manifest.platform, private: true, dependencies, dsh: { profile: { bundles: manifest.bundles } } }
const spec = join(profile, 'package.json')
if (existsSync(spec) && JSON.stringify(JSON.parse(readFileSync(spec, 'utf8'))) !== JSON.stringify(config)) {
  throw new Error('The existing profile differs. Review its package.json before updating it.')
}
if (!existsSync(spec)) {
  const temp = spec + '.' + process.pid + '.tmp'
  writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(temp, spec)
}
for (const file of ['cordis.yml', 'cordis.patch.yml']) {
  const path = join(profile, file)
  if (!existsSync(path)) writeFileSync(path, '[]\n', { flag: 'wx', mode: 0o600 })
}
console.log(manifest.platform, 'web profile ready:', profile)
