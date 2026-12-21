import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeModels, diffModels, parseModelsFromPatch, updateModelsInPatch, canonicalModel } from '../lib/sync.js'

const apiModel = (over = {}) => ({
  id: 'm1', name: 'M1', context_length: 1000000, max_input_tokens: 1024000, max_output_tokens: 128000,
  supportsToolCall: true, supportsImages: true, supportsReasoning: true, ...over,
})

test('normalizeModels filters tool-less/auto and maps fields with max context', () => {
  const out = normalizeModels([
    apiModel(),
    apiModel({ id: 'no-tools', supportsToolCall: false }),
    { id: 'auto' },
  ], { offSupport: new Set(['m1']) })
  assert.equal(out.length, 1)
  assert.deepEqual(out[0], {
    id: 'm1', name: 'M1', contextWindow: 1024000, input: ['text', 'image'],
    reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' },
  })
})

test('normalizeModels uses context_length fallback, text-only input, reasoning off and no off when unsupported', () => {
  const out = normalizeModels([
    apiModel({ id: 'glm', name: undefined, context_length: 256000, max_input_tokens: undefined, supportsImages: false }),
  ])
  assert.deepEqual(out[0], {
    id: 'glm', name: 'glm', contextWindow: 256000, input: ['text'],
    reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  })
})

test('normalizeModels throws when no tool-capable models', () => {
  assert.throws(() => normalizeModels([{ id: 'auto' }, apiModel({ id: 'x', supportsToolCall: false })]), /no tool-capable models/)
  assert.throws(() => normalizeModels([]), /no tool-capable models/)
})

test('diffModels reports added/removed/updated and no change', () => {
  const a = { id: 'a', name: 'A', contextWindow: 1, input: ['text'], reasoningEfforts: false }
  const b = { id: 'b', name: 'B', contextWindow: 1, input: ['text'], reasoningEfforts: false }
  assert.deepEqual(diffModels([a], [a]), { added: [], removed: [], updated: [], changed: false })
  const d = diffModels([a], [b, { ...a, contextWindow: 2 }])
  assert.deepEqual(d.added, ['b'])
  assert.deepEqual(d.removed, [])
  assert.deepEqual(d.updated, ['a'])
  assert.equal(d.changed, true)
  assert.deepEqual(diffModels([a, b], [a]).removed, ['b'])
})

test('parse/update patch only replace tencent models and preserve other entries', () => {
  const text = `- id: llm-pi-ai\n  config:\n    providers:\n      tencent:\n        apiKeyEnv: TENCENT_API_KEY\n        api: openai-completions\n        models:\n          - id: old\n            contextWindow: 1\n- id: agent-default-model\n  config:\n    provider: tencent\n    model: old\n`
  const { models } = parseModelsFromPatch(text)
  assert.deepEqual(models.map(m => m.id), ['old'])
  const next = [{ id: 'new', name: 'New', contextWindow: 1024000, input: ['text'], reasoningEfforts: false }]
  const out = updateModelsInPatch(text, next)
  assert.deepEqual(parseModelsFromPatch(out).models.map(m => m.id), ['new'])
  assert.match(out, /apiKeyEnv: TENCENT_API_KEY/)
  assert.match(out, /- id: agent-default-model/)
  assert.match(out, /provider: tencent/)
  assert.match(out, /model: old/)
})

test('parseModelsFromPatch throws on malformed or missing structure', () => {
  assert.throws(() => parseModelsFromPatch('not: [valid'), /YAML/i)
  assert.throws(() => parseModelsFromPatch('- id: other\n  config: {}\n'), /llm-pi-ai/)
  assert.throws(() => parseModelsFromPatch('- id: llm-pi-ai\n  config:\n    providers: {}\n'), /tencent/)
  assert.throws(() => parseModelsFromPatch('- id: llm-pi-ai\n  config:\n    providers:\n      tencent:\n        api: x\n'), /models/)
})

test('canonicalModel treats reasoningEfforts key order identically', () => {
  const m = { id: 'x', reasoningEfforts: { max: 'max', low: 'low', off: null, high: 'high' } }
  assert.deepEqual(canonicalModel(m).reasoningEfforts, { off: null, low: 'low', high: 'high', max: 'max' })
})
