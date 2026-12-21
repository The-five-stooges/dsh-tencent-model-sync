import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse, parseDocument, isSeq, isMap } from 'yaml'

export const DEFAULTS = {
  baseURL: 'https://tokenhub.tencentmaas.com/plan/v3',
  credentialRef: 'TENCENT_API_KEY',
  provider: 'tencent',
  providerDisplayName: '腾讯 TokenHub',
  initialDelayMs: 10000,
  intervalMs: 21600000,
  requestTimeoutMs: 30000,
}

const REASONING_KEYS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function resolveDshHome(env = process.env, homedir = os.homedir()) {
  const fromEnv = env?.DSH_HOME
  const selected = typeof fromEnv === 'string' && fromEnv.trim().length > 0 ? fromEnv : path.join(homedir, '.dsh')
  return path.resolve(selected)
}

function canonicalEfforts(efforts) {
  if (efforts === undefined || efforts === false) return false
  if (efforts && typeof efforts === 'object') {
    const out = {}
    for (const key of REASONING_KEYS) {
      if (Object.hasOwn(efforts, key)) out[key] = efforts[key]
    }
    return out
  }
  return efforts
}

export function canonicalModel(model) {
  return {
    id: model?.id,
    name: model?.name ?? model?.id,
    contextWindow: model?.contextWindow,
    input: Array.isArray(model?.input) ? [...model.input] : [],
    reasoningEfforts: canonicalEfforts(model?.reasoningEfforts),
  }
}

export function normalizeModels(apiModels, { offSupport = new Set() } = {}) {
  const out = []
  for (const m of Array.isArray(apiModels) ? apiModels : []) {
    if (!m || typeof m.id !== 'string' || m.supportsToolCall !== true) continue
    const sizes = [m.context_length, m.max_input_tokens].filter((v) => Number.isInteger(v) && v > 0)
    const contextWindow = sizes.length > 0 ? Math.max(...sizes) : 1024000
    const input = m.supportsImages ? ['text', 'image'] : ['text']
    let reasoningEfforts = false
    if (m.supportsReasoning === true) {
      reasoningEfforts = { low: 'low', high: 'high', max: 'max' }
      if (offSupport instanceof Set && offSupport.has(m.id)) {
        reasoningEfforts = { off: null, ...reasoningEfforts }
      }
    }
    out.push({
      id: m.id,
      name: m.name ?? m.id,
      contextWindow,
      input,
      reasoningEfforts,
    })
  }
  if (out.length === 0) throw new Error('no tool-capable models in API catalog')
  return out
}

export function diffModels(oldModels, newModels) {
  const oldList = Array.isArray(oldModels) ? oldModels : []
  const newList = Array.isArray(newModels) ? newModels : []
  const oldById = new Map(oldList.map((m) => [m?.id, m]))
  const newById = new Map(newList.map((m) => [m?.id, m]))
  const added = newList.filter((m) => !oldById.has(m?.id)).map((m) => m.id)
  const removed = oldList.filter((m) => !newById.has(m?.id)).map((m) => m.id)
  const updated = newList
    .filter((m) => oldById.has(m?.id) && JSON.stringify(canonicalModel(oldById.get(m.id))) !== JSON.stringify(canonicalModel(m)))
    .map((m) => m.id)
  return { added, removed, updated, changed: added.length > 0 || removed.length > 0 || updated.length > 0 }
}

function locateTencentModels(doc, provider) {
  if (!isSeq(doc.contents)) throw new Error('patch YAML root is not a sequence')
  const entryIndex = doc.contents.items.findIndex((item) => isMap(item) && item.get('id') === 'llm-pi-ai')
  if (entryIndex === -1) throw new Error('patch has no llm-pi-ai entry')
  const entry = doc.contents.items[entryIndex]
  const tencent = entry.getIn(['config', 'providers', provider])
  if (tencent === undefined || tencent === null) {
    throw new Error(`patch llm-pi-ai has no config.providers.${provider}`)
  }
  const models = isMap(tencent) ? tencent.get('models') : undefined
  if (!isSeq(models)) throw new Error(`patch llm-pi-ai config.providers.${provider}.models is not an array`)
  return { entryIndex, models }
}

export function parseModelsFromPatch(text, { provider = DEFAULTS.provider } = {}) {
  const doc = parseDocument(text, { prettyErrors: true })
  if (doc.errors.length > 0) throw new Error(`patch YAML invalid: ${doc.errors[0].message.split('\n')[0]}`)
  const { entryIndex, models } = locateTencentModels(doc, provider)
  return { entryIndex, models: models.toJSON() ?? [] }
}

export function updateModelsInPatch(text, newModels, { provider = DEFAULTS.provider } = {}) {
  const doc = parseDocument(text, { prettyErrors: true })
  if (doc.errors.length > 0) throw new Error(`patch YAML invalid: ${doc.errors[0].message.split('\n')[0]}`)
  const { entryIndex } = locateTencentModels(doc, provider)
  doc.setIn([entryIndex, 'config', 'providers', provider, 'models'], doc.createNode(newModels))
  return doc.toString({ lineWidth: 0 })
}

export function readApiKey(credentialsText, ref = DEFAULTS.credentialRef) {
  let doc
  try {
    doc = parse(credentialsText)
  } catch {
    throw new Error('credentials YAML invalid')
  }
  const value = doc?.refs?.[ref]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`missing ${ref} in credentials`)
  }
  return value
}

export async function fetchApiModels({
  apiKey,
  baseURL = DEFAULTS.baseURL,
  fetchImpl = fetch,
  timeoutMs = DEFAULTS.requestTimeoutMs,
}) {
  const res = await fetchImpl(`${baseURL}/models`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`Tencent model catalog request failed: HTTP ${res.status}`)
  const json = await res.json()
  if (!json || !Array.isArray(json.data) || json.data.length === 0) {
    throw new Error('empty model catalog in Tencent API response')
  }
  return json.data
}

export async function probeOffSupport({
  apiKey,
  baseURL = DEFAULTS.baseURL,
  modelId,
  fetchImpl = fetch,
  timeoutMs = DEFAULTS.requestTimeoutMs,
}) {
  try {
    const res = await fetchImpl(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 8,
        thinking: { type: 'disabled' },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return res.status >= 400 && res.status < 500 ? false : null
    const json = await res.json()
    if (json?.error) return false
    const message = json?.choices?.[0]?.message
    if (!message || typeof message !== 'object') return null
    const reasoning = message.reasoning_content
    return typeof reasoning !== 'string' || reasoning.length === 0
  } catch {
    return null
  }
}

export function loadState(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        ...parsed,
        offSupport: parsed.offSupport && typeof parsed.offSupport === 'object' && !Array.isArray(parsed.offSupport)
          ? parsed.offSupport
          : {},
      }
    }
  } catch {
    // missing or corrupt state starts fresh
  }
  return { offSupport: {} }
}

export function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true })
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')
}

export function appendLog(logPath, line) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
}

function stripReasoningEfforts(model) {
  return model?.reasoningEfforts && typeof model.reasoningEfforts === 'object' ? model.reasoningEfforts : null
}

function readDefaultModel(text) {
  const doc = parseDocument(text, { prettyErrors: true })
  if (doc.errors.length > 0 || !isSeq(doc.contents)) return undefined
  const entry = doc.contents.items.find((item) => isMap(item) && item.get('id') === 'agent-default-model')
  if (!entry) return undefined
  const config = entry.get('config')
  if (!isMap(config) || config.get('provider') !== DEFAULTS.provider) return undefined
  const model = config.get('model')
  return typeof model === 'string' ? model : undefined
}

function assertSafeSync(oldModels, newModels, patchText) {
  const oldIds = new Set((Array.isArray(oldModels) ? oldModels : []).map((m) => m?.id).filter(Boolean))
  const newIds = new Set(newModels.map((m) => m.id))
  if (oldIds.size > 0 && newIds.size * 2 < oldIds.size) {
    throw new Error(`refusing to shrink model list from ${oldIds.size} to ${newIds.size}`)
  }
  const defaultModel = readDefaultModel(patchText)
  if (defaultModel && oldIds.has(defaultModel) && !newIds.has(defaultModel)) {
    throw new Error(`refusing to remove default model ${defaultModel} referenced by agent-default-model`)
  }
}

function rotateBackups(backupPath, maxGenerations = 5) {
  if (!fs.existsSync(backupPath)) return
  for (let i = maxGenerations; i >= 2; i--) {
    const src = `${backupPath}.${i - 1}`
    const dst = `${backupPath}.${i}`
    if (!fs.existsSync(src)) continue
    try { fs.rmSync(dst, { force: true }) } catch { /* ignore */ }
    fs.renameSync(src, dst)
  }
  const first = `${backupPath}.1`
  try { fs.rmSync(first, { force: true }) } catch { /* ignore */ }
  fs.renameSync(backupPath, first)
}

export async function syncModels(options = {}) {
  const {
    dshHome = resolveDshHome(),
    dryRun = false,
    fetchImpl = fetch,
    now = () => new Date(),
    logger,
  } = options
  const credentialsPath = path.join(dshHome, '.credentials.yaml')
  const patchPath = path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
  const statePath = path.join(dshHome, 'tencent-model-sync', 'state.json')
  const logPath = path.join(dshHome, 'logs', 'tencent-model-sync.log')
  const backupPath = patchPath + '.bak-model-sync'
  const startedAt = now().toISOString()
  const state = loadState(statePath)
  try {
    const apiKey = readApiKey(fs.readFileSync(credentialsPath, 'utf8'))
    const apiModels = await fetchApiModels({ apiKey, fetchImpl })
    const patchText = fs.readFileSync(patchPath, 'utf8')
    const { models: oldModels } = parseModelsFromPatch(patchText)

    const filtered = apiModels.filter((m) => m && typeof m.id === 'string' && m.supportsToolCall === true)
    const oldById = new Map((Array.isArray(oldModels) ? oldModels : []).map((m) => [m?.id, m]))
    const offCache = { ...state.offSupport }
    const offSupport = new Set()
    for (const m of filtered) {
      if (m.supportsReasoning !== true) continue
      let supported
      if (typeof offCache[m.id] === 'boolean') {
        supported = offCache[m.id]
      } else {
        const old = oldById.get(m.id)
        const oldEfforts = stripReasoningEfforts(old)
        if (oldEfforts && Object.hasOwn(oldEfforts, 'off')) {
          supported = true
          offCache[m.id] = true
        } else {
          const probed = await probeOffSupport({ apiKey, modelId: m.id, fetchImpl })
          supported = probed === true
          if (probed === true || probed === false) offCache[m.id] = probed
        }
      }
      if (supported) offSupport.add(m.id)
    }

    const newModels = normalizeModels(filtered, { offSupport })
    assertSafeSync(oldModels, newModels, patchText)
    let diff = diffModels(oldModels, newModels)

    if (diff.changed && !dryRun) {
      const freshPatchText = fs.readFileSync(patchPath, 'utf8')
      const { models: freshOldModels } = parseModelsFromPatch(freshPatchText)
      diff = diffModels(freshOldModels, newModels)
      if (diff.changed) {
        assertSafeSync(freshOldModels, newModels, freshPatchText)
        rotateBackups(backupPath)
        fs.copyFileSync(patchPath, backupPath)
        const nextText = updateModelsInPatch(freshPatchText, newModels)
        const tmpPath = `${patchPath}.tmp-${process.pid}-${Date.now()}`
        try {
          fs.writeFileSync(tmpPath, nextText, 'utf8')
          fs.renameSync(tmpPath, patchPath)
        } catch (error) {
          try { fs.rmSync(tmpPath, { force: true }) } catch { /* best effort cleanup */ }
          throw error
        }
      }
    }

    const nowIso = now().toISOString()
    if (!dryRun) {
      saveState(statePath, {
        ...state,
        offSupport: offCache,
        ok: true,
        error: null,
        lastRunAt: nowIso,
        lastOkAt: nowIso,
        added: diff.added,
        removed: diff.removed,
        updated: diff.updated,
        modelCount: newModels.length,
      })
      appendLog(logPath, `ok changed=${diff.changed} added=[${diff.added.join(',')}] removed=[${diff.removed.join(',')}] updated=[${diff.updated.join(',')}] models=${newModels.length}`)
    }
    return {
      ok: true,
      dryRun,
      changed: diff.changed,
      added: diff.added,
      removed: diff.removed,
      updated: diff.updated,
      modelCount: newModels.length,
    }
  } catch (error) {
    const message = error?.message ?? String(error)
    if (!dryRun) {
      try {
        saveState(statePath, {
          ...state,
          offSupport: state.offSupport ?? {},
          ok: false,
          error: message,
          lastRunAt: startedAt,
        })
        appendLog(logPath, `error: ${message}`)
      } catch { /* state/log failure must not mask the original error */ }
    }
    logger?.warn?.(`tencent-model-sync: ${message}`)
    return {
      ok: false,
      dryRun,
      changed: false,
      added: [],
      removed: [],
      updated: [],
      modelCount: 0,
      error: message,
    }
  }
}
