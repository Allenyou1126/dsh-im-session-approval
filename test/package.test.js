import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = resolve(root, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

test('the manifest identifies a private DSH bundle with the expected engines', () => {
  assert.equal(manifest.name, 'dsh-im-session-approval')
  assert.equal(manifest.private, true)
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.main, 'index.js')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.engines.dsh, '^0.2.3-alpha.4 || ^0.3.0-rc.1')
  assert.equal(manifest.engines.node, '>=24.22.3')
  assert.deepEqual(manifest.dependencies ?? {}, {})
})

test('the patch file exists and names the row', () => {
  const patchPath = resolve(root, manifest.dsh.bundle.patch)
  assert.ok(existsSync(patchPath))
  const patch = readFileSync(patchPath, 'utf8')
  assert.match(patch, /id: im-session-approval/)
  assert.match(patch, /name: 'dsh-im-session-approval'/)
  assert.match(patch, /- im/)
})

test('every declared runtime file exists', () => {
  for (const entry of manifest.files) {
    assert.ok(existsSync(resolve(root, entry)), `missing files entry: ${entry}`)
  }
})

test('the literal package exports point at existing files', () => {
  for (const target of Object.values(manifest.exports)) {
    if (target.includes('*')) continue
    assert.ok(existsSync(resolve(root, target)), `missing export target: ${target}`)
  }
})

test('both locale files parse and carry plugin metadata', () => {
  for (const locale of ['en', 'zh']) {
    const path = resolve(root, 'locale', `${locale}.json`)
    const data = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(typeof data.meta?.title, 'string')
    assert.ok(data.meta.title.length > 0)
    assert.equal(typeof data.meta?.description, 'string')
    assert.ok(data.meta.description.length > 0)
  }
})

test('the icon is a small SVG with a viewBox', () => {
  const path = resolve(root, 'icon.svg')
  assert.ok(statSync(path).size < 256 * 1024)
  const svg = readFileSync(path, 'utf8').trim()
  assert.match(svg, /^<svg\b/)
  assert.match(svg, /viewBox="0 0 96 96"/)
})
