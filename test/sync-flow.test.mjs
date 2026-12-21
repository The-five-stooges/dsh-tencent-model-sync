import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { syncModels } from '../lib/sync.js'

const okJson = (obj) => ({ ok: true, status: 200, json: async () => obj })
const errJson = (status) => ({ ok: false, status, json: async () => ({ error: { message: 'rejected' } }) })

function makeFetch(apiModels, { probes = {}, throwOnProbe = false, modelError = null } = {}) {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push(String(url))
    if (String(url).endsWith('/models')) {
      if (modelError) throw new Error(modelError)
      return okJson({ data: apiModels })
    }
    if (String(url).endsWith('/chat/completions')) {
      if (throwOnProbe) throw new Error('network down')
      const body = JSON.parse(init.body)
      const p = probes[body.model]
      return p ? p() : errJson(400)
    }
    throw new Error('unexpected url ' + url)
  }
  impl.calls = calls
  return impl
}

const CREDS = 'version: 1\nrefs:\n  TENCENT_API_KEY: test-key\n'

const OLD_PATCH = `- id: llm-pi-ai
  config:
    providers:
      tencent:
        displayName: "腾讯 TokenHub"
        apiKeyEnv: TENCENT_API_KEY
        api: openai-completions
        baseURL: https://tokenhub.tencentmaas.com/plan/v3
        models:
          - id: old-a
            name: Old A
            contextWindow: 1024000
            input: [text, image]
            reasoningEfforts:
              low: low
              high: high
              max: max
          - id: gone
            name: Gone
            contextWindow: 1024000
            input: [text]
            reasoningEfforts: false
- id: agent-default-model
  config:
    provider: tencent
    model: old-a
`

function makeHome({ creds = CREDS, patch = OLD_PATCH } = {}) {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sync-'))
  fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), creds, 'utf8')
  const patchPath = path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
  fs.mkdirSync(path.dirname(patchPath), { recursive: true })
  fs.writeFileSync(patchPath, patch, 'utf8')
  return {
    dshHome,
    patchPath,
    backupPath: patchPath + '.bak-model-sync',
    statePath: path.join(dshHome, 'tencent-model-sync', 'state.json'),
    logPath: path.join(dshHome, 'logs', 'tencent-model-sync.log'),
  }
}

const api = (id, over = {}) => ({
  id, name: id, context_length: 1000000, max_input_tokens: 1024000, max_output_tokens: 128000,
  supportsToolCall: true, supportsImages: true, supportsReasoning: true, ...over,
})

test('syncModels full sync adds, updates, removes and preserves other entries', async () => {
  const home = makeHome()
  const oldText = fs.readFileSync(home.patchPath, 'utf8')
  const fetchImpl = makeFetch([
    api('old-a', { name: 'Old A Renamed' }),
    api('off-ok', { name: 'Off OK', supportsImages: false }),
    api('no-tools', { supportsToolCall: false }),
    { id: 'auto' },
  ], { probes: { 'off-ok': () => okJson({ choices: [{ message: { content: 'hi' } }] }) } })

  const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
  assert.equal(r.ok, true)
  assert.equal(r.changed, true)
  assert.deepEqual(r.added, ['off-ok'])
  assert.deepEqual(r.removed, ['gone'])
  assert.deepEqual(r.updated, ['old-a'])
  assert.equal(r.modelCount, 2)

  const text = fs.readFileSync(home.patchPath, 'utf8')
  assert.match(text, /- id: agent-default-model/)
  assert.match(text, /model: old-a/)
  const { parseModelsFromPatch } = await import('../lib/sync.js')
  const models = parseModelsFromPatch(text).models
  assert.deepEqual(models.map((m) => m.id), ['old-a', 'off-ok'])
  assert.equal(models[0].name, 'Old A Renamed')
  assert.equal(Object.hasOwn(models[1].reasoningEfforts, 'off'), true)
  assert.equal(models[1].reasoningEfforts.off, null)

  assert.equal(fs.readFileSync(home.backupPath, 'utf8'), oldText)
  const state = JSON.parse(fs.readFileSync(home.statePath, 'utf8'))
  assert.equal(state.ok, true)
  assert.equal(state.offSupport['off-ok'], true)
  assert.equal(state.offSupport['old-a'], false)
  const log = fs.readFileSync(home.logPath, 'utf8')
  assert.match(log, /added=\[off-ok\]/)
})

test('syncModels is a no-op when API matches config', async () => {
  const patch = `- id: llm-pi-ai
  config:
    providers:
      tencent:
        api: openai-completions
        models:
          - id: same
            name: Same
            contextWindow: 1024000
            input: [text, image]
            reasoningEfforts: false
`
  const home = makeHome({ patch })
  const before = fs.readFileSync(home.patchPath, 'utf8')
  const mtimeBefore = fs.statSync(home.patchPath).mtimeMs
  const fetchImpl = makeFetch([api('same', { name: 'Same', supportsReasoning: false })])
  const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
  assert.equal(r.ok, true)
  assert.equal(r.changed, false)
  assert.deepEqual(r.added, [])
  assert.equal(fs.readFileSync(home.patchPath, 'utf8'), before)
  assert.equal(fs.statSync(home.patchPath).mtimeMs, mtimeBefore)
  assert.equal(fs.existsSync(home.backupPath), false)
})

test('syncModels aborts on empty or tool-less API catalog without touching patch', async () => {
  for (const data of [[], [{ id: 'auto' }, api('no-tools', { supportsToolCall: false })]]) {
    const home = makeHome()
    const before = fs.readFileSync(home.patchPath, 'utf8')
    const r = await syncModels({ dshHome: home.dshHome, fetchImpl: makeFetch(data) })
    assert.equal(r.ok, false)
    assert.match(r.error, /empty model catalog|no tool-capable models/)
    assert.equal(fs.readFileSync(home.patchPath, 'utf8'), before)
    assert.equal(fs.existsSync(home.backupPath), false)
    const state = JSON.parse(fs.readFileSync(home.statePath, 'utf8'))
    assert.equal(state.ok, false)
    assert.ok(state.error)
  }
})

test('syncModels rejects missing/invalid credentials without touching patch', async () => {
  const badCreds = [
    'version: 1\nrecords: {}\n',
    'version: 1\nrefs:\n  TENCENT_API_KEY: ""\n',
    'not: [valid\n',
  ]
  for (const creds of badCreds) {
    const home = makeHome({ creds })
    const before = fs.readFileSync(home.patchPath, 'utf8')
    let called = false
    const fetchImpl = async () => { called = true; throw new Error('should not fetch') }
    const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
    assert.equal(r.ok, false)
    assert.match(r.error, /TENCENT_API_KEY|credentials/i)
    assert.equal(called, false)
    assert.equal(fs.readFileSync(home.patchPath, 'utf8'), before)
  }
})

test('syncModels fails without writing when patch structure is missing or malformed', async () => {
  const badPatches = [
    '- id: other\n  config: {}\n',
    '- id: llm-pi-ai\n  config:\n    providers: {}\n',
    '- id: [unclosed\n',
  ]
  for (const patch of badPatches) {
    const home = makeHome({ patch })
    const before = fs.readFileSync(home.patchPath, 'utf8')
    const r = await syncModels({ dshHome: home.dshHome, fetchImpl: makeFetch([api('new-one')]) })
    assert.equal(r.ok, false)
    assert.match(r.error, /llm-pi-ai|tencent|YAML/i)
    assert.equal(fs.readFileSync(home.patchPath, 'utf8'), before)
    assert.equal(fs.existsSync(home.backupPath), false)
  }
})

test('probe network error counts as no off support and sync continues', async () => {
  const patch = `- id: llm-pi-ai
  config:
    providers:
      tencent:
        api: openai-completions
        models: []
- id: keep-me
  config:
    x: 1
`
  const home = makeHome({ patch })
  const fetchImpl = makeFetch([api('new-net', { supportsImages: false })], { throwOnProbe: true })
  const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
  assert.equal(r.ok, true)
  assert.equal(r.changed, true)
  assert.deepEqual(r.added, ['new-net'])
  const { parseModelsFromPatch } = await import('../lib/sync.js')
  const [model] = parseModelsFromPatch(fs.readFileSync(home.patchPath, 'utf8')).models
  assert.deepEqual(model.reasoningEfforts, { low: 'low', high: 'high', max: 'max' })
  assert.equal(Object.hasOwn(model.reasoningEfforts, 'off'), false)
  const state = JSON.parse(fs.readFileSync(home.statePath, 'utf8'))
  assert.equal(Object.hasOwn(state.offSupport, 'new-net'), false)
  assert.match(fs.readFileSync(home.patchPath, 'utf8'), /- id: keep-me/)
})

test('dryRun writes nothing', async () => {
  const home = makeHome()
  const before = fs.readFileSync(home.patchPath, 'utf8')
  const fetchImpl = makeFetch([
    api('old-a', { name: 'Old A Renamed' }),
    api('off-ok'),
  ], { probes: { 'off-ok': () => okJson({ choices: [{ message: { content: 'hi' } }] }) } })
  const r = await syncModels({ dshHome: home.dshHome, dryRun: true, fetchImpl })
  assert.equal(r.ok, true)
  assert.equal(r.changed, true)
  assert.deepEqual(r.added, ['off-ok'])
  assert.equal(fs.readFileSync(home.patchPath, 'utf8'), before)
  assert.equal(fs.existsSync(home.backupPath), false)
  assert.equal(fs.existsSync(home.statePath), false)
  assert.equal(fs.existsSync(home.logPath), false)
})

test('model catalog fetch failure leaves config untouched and records error', async () => {
  const home = makeHome()
  const before = fs.readFileSync(home.patchPath, 'utf8')
  const fetchImpl = makeFetch([], { modelError: 'network down' })
  const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
  assert.equal(r.ok, false)
  assert.match(r.error, /network down/)
  assert.equal(fs.readFileSync(home.patchPath, 'utf8'), before)
})

test('concurrent patch edit during probing is preserved', async () => {
  const home = makeHome()
  const fetchImpl = makeFetch([
    api('old-a', { name: 'Old A Renamed' }),
    api('off-ok', { name: 'Off OK', supportsImages: false }),
  ], {
    probes: {
      'off-ok': () => {
        fs.appendFileSync(home.patchPath, '- id: concurrent-edit\n  config:\n    keep: yes\n')
        return okJson({ choices: [{ message: { content: 'hi' } }] })
      },
    },
  })
  const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
  assert.equal(r.ok, true)
  assert.equal(r.changed, true)
  const text = fs.readFileSync(home.patchPath, 'utf8')
  assert.match(text, /- id: concurrent-edit/)
  const { parseModelsFromPatch } = await import('../lib/sync.js')
  assert.deepEqual(parseModelsFromPatch(text).models.map((m) => m.id), ['old-a', 'off-ok'])
  assert.match(fs.readFileSync(home.backupPath, 'utf8'), /concurrent-edit/)
})

test('syncModels refuses catastrophic shrink', async () => {
  const patch = `- id: llm-pi-ai
  config:
    providers:
      tencent:
        api: openai-completions
        models:
          - id: m1
            name: m1
            contextWindow: 1024000
            input: [text]
            reasoningEfforts: false
          - id: m2
            name: m2
            contextWindow: 1024000
            input: [text]
            reasoningEfforts: false
          - id: m3
            name: m3
            contextWindow: 1024000
            input: [text]
            reasoningEfforts: false
          - id: m4
            name: m4
            contextWindow: 1024000
            input: [text]
            reasoningEfforts: false
`
  const home = makeHome({ patch })
  const before = fs.readFileSync(home.patchPath, 'utf8')
  const fetchImpl = makeFetch([api('m1', { name: 'm1', supportsReasoning: false, supportsImages: false })])
  const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
  assert.equal(r.ok, false)
  assert.match(r.error, /refusing to shrink/)
  assert.equal(fs.readFileSync(home.patchPath, 'utf8'), before)
  assert.equal(fs.existsSync(home.backupPath), false)
})

test('syncModels refuses removing the agent-default-model model', async () => {
  const home = makeHome()
  const before = fs.readFileSync(home.patchPath, 'utf8')
  const fetchImpl = makeFetch([api('gone', { name: 'Gone', supportsReasoning: false, supportsImages: false })])
  const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
  assert.equal(r.ok, false)
  assert.match(r.error, /default model/)
  assert.equal(fs.readFileSync(home.patchPath, 'utf8'), before)
  assert.equal(fs.existsSync(home.backupPath), false)
})

test('backup rotation keeps multiple generations', async () => {
  const home = makeHome()
  const original = fs.readFileSync(home.patchPath, 'utf8')
  const fetch1 = makeFetch([
    api('old-a', { name: 'Old A Renamed' }),
    api('off-ok', { name: 'Off OK', supportsImages: false }),
  ], { probes: { 'off-ok': () => okJson({ choices: [{ message: { content: 'hi' } }] }) } })
  let r = await syncModels({ dshHome: home.dshHome, fetchImpl: fetch1 })
  assert.equal(r.ok, true)
  const afterFirst = fs.readFileSync(home.patchPath, 'utf8')
  const fetch2 = makeFetch([
    api('old-a', { name: 'Old A Renamed 2' }),
    api('off-ok', { name: 'Off OK', supportsImages: false }),
  ])
  r = await syncModels({ dshHome: home.dshHome, fetchImpl: fetch2 })
  assert.equal(r.ok, true)
  assert.equal(r.changed, true)
  assert.deepEqual(r.updated, ['old-a'])
  assert.equal(fs.readFileSync(home.backupPath, 'utf8'), afterFirst)
  assert.equal(fs.readFileSync(home.backupPath + '.1', 'utf8'), original)
})

test('existing off declaration seeds cache without probing', async () => {
  const patch = `- id: llm-pi-ai
  config:
    providers:
      tencent:
        api: openai-completions
        models:
          - id: seeded
            name: Seeded
            contextWindow: 1024000
            input: [text, image]
            reasoningEfforts:
              off:
              low: low
              high: high
              max: max
`
  const home = makeHome({ patch })
  const fetchImpl = makeFetch([api('seeded', { name: 'Seeded' })], { throwOnProbe: true })
  const r = await syncModels({ dshHome: home.dshHome, fetchImpl })
  assert.equal(r.ok, true)
  assert.equal(r.changed, false)
  assert.equal(fetchImpl.calls.some((u) => u.endsWith('/chat/completions')), false)
  const state = JSON.parse(fs.readFileSync(home.statePath, 'utf8'))
  assert.equal(state.offSupport.seeded, true)
})

test('state cache prevents re-probe; corrupt state falls back to empty cache', async () => {
  const patch = `- id: llm-pi-ai
  config:
    providers:
      tencent:
        api: openai-completions
        models: []
`
  const home = makeHome({ patch })
  const probe400 = () => errJson(400)
  const first = makeFetch([api('cached-model')], { probes: { 'cached-model': probe400 } })
  let r = await syncModels({ dshHome: home.dshHome, fetchImpl: first })
  assert.equal(r.ok, true)
  const second = makeFetch([api('cached-model')], { throwOnProbe: true })
  r = await syncModels({ dshHome: home.dshHome, fetchImpl: second })
  assert.equal(r.ok, true)
  assert.equal(r.changed, false)
  assert.equal(second.calls.some((u) => u.endsWith('/chat/completions')), false)

  fs.writeFileSync(home.statePath, '{broken', 'utf8')
  const third = makeFetch([api('cached-model')], { probes: { 'cached-model': probe400 } })
  r = await syncModels({ dshHome: home.dshHome, fetchImpl: third })
  assert.equal(r.ok, true)
  assert.equal(third.calls.some((u) => u.endsWith('/chat/completions')), true)
})
