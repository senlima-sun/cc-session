#!/usr/bin/env node
// cc-sessions — lightweight local browser for Claude Code session history
// Zero dependencies. Scans every ~/.claude* config dir that has a projects/ folder.
//   node server.mjs            → http://127.0.0.1:4747
//   PORT=5000 node server.mjs

import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import readline from 'node:readline'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HOME = os.homedir()
const PORT = Number(process.env.PORT) || 4747
const ROOT = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------- accounts

export function discoverAccounts() {
  const out = []
  for (const name of fs.readdirSync(HOME)) {
    if (!name.startsWith('.claude')) continue
    const projDir = path.join(HOME, name, 'projects')
    let st
    try { st = fs.statSync(projDir) } catch { continue }
    if (!st.isDirectory()) continue
    const label = name === '.claude' ? 'default' : name.replace(/^\.claude-?/, '') || 'default'
    out.push({ id: name, label, dir: projDir })
  }
  out.sort((a, b) => (a.id === '.claude' ? -1 : b.id === '.claude' ? 1 : a.id.localeCompare(b.id)))
  return out
}

export function accountForPath(p) {
  const resolved = path.resolve(p)
  for (const a of discoverAccounts()) {
    if (resolved.startsWith(a.dir + path.sep)) return a
  }
  return null
}

export function assertSessionPath(p) {
  const resolved = path.resolve(p)
  if (!resolved.endsWith('.jsonl') || !accountForPath(resolved)) {
    throw Object.assign(new Error('path outside of a Claude projects dir'), { status: 403 })
  }
  return resolved
}

// ------------------------------------------------------- session metadata

const metaCache = new Map() // file -> { mtimeMs, size, meta }

const HEAD_BYTES = 1024 * 1024

function isNoise(text) {
  if (typeof text !== 'string') return true
  const t = text.trimStart()
  return t === '' || t.startsWith('<command-name>') || t.startsWith('<local-command') ||
    t.startsWith('<system-reminder') || t.startsWith('Caveat:') || t.startsWith('<task-notification')
}

function firstTextOfContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    for (const b of content) if (b && b.type === 'text' && typeof b.text === 'string') return b.text
  }
  return null
}

async function readHeadLines(file) {
  const fh = await fsp.open(file, 'r')
  try {
    const buf = Buffer.alloc(HEAD_BYTES)
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const lines = text.split('\n')
    if (bytesRead === HEAD_BYTES) lines.pop() // drop partial last line
    return lines
  } finally { await fh.close() }
}

export async function sessionMeta(file, stat) {
  const cached = metaCache.get(file)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.meta

  const meta = {
    id: path.basename(file, '.jsonl'),
    file,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    title: null,
    summary: null,
    firstPrompt: null,
    cwd: null,
    gitBranch: null,
    startedAt: null,
  }
  try {
    for (const line of await readHeadLines(file)) {
      if (!line) continue
      let j
      try { j = JSON.parse(line) } catch { continue }
      if (j.cwd && !meta.cwd) meta.cwd = j.cwd
      if (j.gitBranch && !meta.gitBranch) meta.gitBranch = j.gitBranch
      if (j.timestamp && !meta.startedAt) meta.startedAt = j.timestamp
      if (j.type === 'summary' && j.summary && !meta.summary) meta.summary = j.summary
      if (!meta.firstPrompt) {
        if (j.type === 'queue-operation' && j.operation === 'enqueue' && !isNoise(j.content)) {
          meta.firstPrompt = j.content
        } else if (j.type === 'user' && !j.isMeta && !j.isSidechain && j.message) {
          const t = firstTextOfContent(j.message.content)
          if (t && !isNoise(t)) meta.firstPrompt = t
        }
      }
      if (meta.summary && meta.firstPrompt && meta.cwd) break
    }
  } catch { /* unreadable file: keep defaults */ }
  meta.title = (meta.summary || meta.firstPrompt || meta.id).replace(/\s+/g, ' ').slice(0, 160)
  metaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta })
  return meta
}

// ---------------------------------------------------------------- listing

export async function listProjects(account) {
  const out = []
  for (const name of await fsp.readdir(account.dir)) {
    const dir = path.join(account.dir, name)
    let st
    try { st = await fsp.stat(dir) } catch { continue }
    if (!st.isDirectory()) continue
    let files = []
    try { files = (await fsp.readdir(dir)).filter(f => f.endsWith('.jsonl')) } catch { continue }
    if (!files.length) continue
    let lastMtime = 0
    let newest = null
    for (const f of files) {
      try {
        const s = await fsp.stat(path.join(dir, f))
        if (s.mtimeMs > lastMtime) { lastMtime = s.mtimeMs; newest = { file: path.join(dir, f), stat: s } }
      } catch { /* ignore */ }
    }
    let cwd = null
    if (newest) cwd = (await sessionMeta(newest.file, newest.stat)).cwd
    out.push({ name, dir, cwd, sessionCount: files.length, lastMtime })
  }
  out.sort((a, b) => b.lastMtime - a.lastMtime)
  return out
}

export async function listSessions(projectDir) {
  const files = (await fsp.readdir(projectDir)).filter(f => f.endsWith('.jsonl'))
  const metas = []
  for (const f of files) {
    const full = path.join(projectDir, f)
    try { metas.push(await sessionMeta(full, await fsp.stat(full))) } catch { /* ignore */ }
  }
  metas.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return metas
}

// ----------------------------------------------------------- full session

const TOOL_RESULT_MAX = 20000
const TOOL_INPUT_MAX = 6000

// $/MTok [pattern, input, output, cacheWrite5m, cacheRead]; 1h cache write = 2x input
// source: platform.claude.com/docs/en/about-claude/pricing (2026-06)
const PRICING = [
  [/fable|mythos/, 10, 50, 12.5, 1],
  [/opus-4-[5-9](?!\d)/, 5, 25, 6.25, 0.5],
  [/opus/, 15, 75, 18.75, 1.5],
  [/sonnet/, 3, 15, 3.75, 0.3],
  [/haiku-4/, 1, 5, 1.25, 0.1],
  [/haiku/, 0.8, 4, 1, 0.08],
]

// usage entries are deduped per request upstream (streamed blocks repeat the same usage)
function computeStats(usageByReq, firstTs, lastTs) {
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const byModel = {}
  let cost = 0
  let costIncomplete = false
  for (const { model, usage } of usageByReq.values()) {
    const input = usage.input_tokens || 0
    const output = usage.output_tokens || 0
    const cacheRead = usage.cache_read_input_tokens || 0
    const w5 = usage.cache_creation ? (usage.cache_creation.ephemeral_5m_input_tokens || 0) : (usage.cache_creation_input_tokens || 0)
    const w1 = usage.cache_creation ? (usage.cache_creation.ephemeral_1h_input_tokens || 0) : 0
    if (!(input || output || cacheRead || w5 || w1)) continue
    t.input += input; t.output += output; t.cacheRead += cacheRead; t.cacheWrite += w5 + w1
    const m = byModel[model || 'unknown'] ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
    m.input += input; m.output += output; m.cacheRead += cacheRead; m.cacheWrite += w5 + w1
    const p = PRICING.find(([re]) => re.test(model || ''))
    if (p) {
      const c = (input * p[1] + output * p[2] + w5 * p[3] + w1 * p[1] * 2 + cacheRead * p[4]) / 1e6
      cost += c; m.cost += c
    } else costIncomplete = true
  }
  return {
    startedAt: firstTs, endedAt: lastTs,
    durationMs: firstTs && lastTs ? Date.parse(lastTs) - Date.parse(firstTs) : null,
    requests: usageByReq.size,
    ...t, cost, costIncomplete, byModel,
  }
}

function toolResultText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(b => {
      if (!b || typeof b !== 'object') return ''
      if (b.type === 'text') return b.text || ''
      if (b.type === 'image') return '[image]'
      return `[${b.type}]`
    }).filter(Boolean).join('\n')
  }
  if (content == null) return ''
  return JSON.stringify(content)
}

function truncate(s, max) {
  if (typeof s !== 'string') return s
  return s.length > max ? s.slice(0, max) + `\n… [truncated, ${s.length.toLocaleString()} chars total]` : s
}

export async function parseSession(file) {
  const messages = []
  const toolBlocks = new Map() // tool_use_id -> block
  let title = null
  let lastAssistant = null // { msgId, msg }
  const usageByReq = new Map() // requestId/msgId -> { model, usage }
  let firstTs = null
  let lastTs = null

  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    if (j.timestamp) { if (!firstTs) firstTs = j.timestamp; lastTs = j.timestamp }

    if (j.type === 'summary') { if (!title) title = j.summary; continue }
    if (j.type === 'system' && j.subtype === 'compact_boundary') {
      messages.push({ kind: 'divider', text: 'context compacted', ts: j.timestamp })
      lastAssistant = null
      continue
    }
    const side = !!j.isSidechain

    if (j.type === 'user' && j.message) {
      const content = j.message.content
      let emittedText = false
      if (typeof content === 'string') {
        if (!j.isMeta && !isNoise(content)) {
          messages.push({ kind: 'user', text: content, ts: j.timestamp, side })
          emittedText = true
        }
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (!b || typeof b !== 'object') continue
          if (b.type === 'tool_result') {
            const blk = toolBlocks.get(b.tool_use_id)
            if (blk) {
              blk.result = truncate(toolResultText(b.content), TOOL_RESULT_MAX)
              blk.isError = !!b.is_error
            }
          } else if (b.type === 'text' && !j.isMeta && !isNoise(b.text)) {
            messages.push({ kind: 'user', text: b.text, ts: j.timestamp, side })
            emittedText = true
          } else if (b.type === 'image') {
            messages.push({ kind: 'user', text: '*[pasted image]*', ts: j.timestamp, side })
            emittedText = true
          }
        }
      }
      if (emittedText) lastAssistant = null
      continue
    }

    if (j.type === 'assistant' && j.message) {
      const msgId = j.message.id || j.uuid
      if (j.message.usage) usageByReq.set(j.requestId || msgId, { model: j.message.model || '', usage: j.message.usage })
      let msg
      if (lastAssistant && lastAssistant.msgId === msgId && lastAssistant.msg.side === side) {
        msg = lastAssistant.msg
      } else {
        msg = { kind: 'assistant', model: j.message.model || null, ts: j.timestamp, side, blocks: [] }
        messages.push(msg)
        lastAssistant = { msgId, msg }
      }
      const content = j.message.content
      if (Array.isArray(content)) {
        for (const b of content) {
          if (!b || typeof b !== 'object') continue
          if (b.type === 'text' && b.text) msg.blocks.push({ t: 'text', text: b.text })
          else if (b.type === 'thinking' && b.thinking) msg.blocks.push({ t: 'thinking', text: b.thinking })
          else if (b.type === 'redacted_thinking') msg.blocks.push({ t: 'thinking', text: '[redacted]' })
          else if (b.type === 'tool_use') {
            const blk = {
              t: 'tool', name: b.name || 'tool',
              input: truncate(JSON.stringify(b.input ?? {}, null, 2), TOOL_INPUT_MAX),
              result: null, isError: false,
            }
            if (b.id) toolBlocks.set(b.id, blk)
            msg.blocks.push(blk)
          }
        }
      } else if (typeof content === 'string' && content) {
        msg.blocks.push({ t: 'text', text: content })
      }
      continue
    }
  }
  return { title, messages, stats: computeStats(usageByReq, firstTs, lastTs) }
}

// ------------------------------------------------------------ stats cache

const statsCache = new Map() // file -> { mtimeMs, size, stats }

async function sessionStats(file, stat) {
  const c = statsCache.get(file)
  if (c && c.mtimeMs === stat.mtimeMs && c.size === stat.size) return c.stats
  const { stats } = await parseSession(file)
  statsCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, stats })
  return stats
}

// ------------------------------------------------------------------ search

function execFileP(cmd, args, env) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, env }, (err, stdout) => {
      // grep/rg exit 1 = no matches
      if (err && err.code !== 1 && typeof err.code !== 'undefined' && err.code !== 0) {
        if (err.code === 'ENOENT') return reject(err)
        if (typeof err.code === 'number' && err.code > 1) return reject(err)
      }
      resolve(stdout || '')
    })
  })
}

// ripgrep, with fallbacks: real rg → Claude Code's bundled rg (ARGV0=rg) → grep
let rgRunner // null = use grep
function claudeBinary() {
  const candidates = [path.join(HOME, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  return candidates.find(p => { try { fs.accessSync(p, fs.constants.X_OK); return true } catch { return false } })
}
async function resolveRg() {
  if (rgRunner !== undefined) return rgRunner
  try {
    await execFileP('rg', ['--version'])
    rgRunner = args => execFileP('rg', args)
    return rgRunner
  } catch { /* no standalone rg */ }
  const claude = claudeBinary()
  if (claude) {
    rgRunner = args => execFileP(claude, args, { ...process.env, ARGV0: 'rg' })
    return rgRunner
  }
  rgRunner = null
  return null
}

async function searchFiles(query, dirs) {
  const rg = await resolveRg()
  const out = rg
    ? await rg(['-li', '--fixed-strings', '--glob', '*.jsonl', query, ...dirs])
    : await execFileP('grep', ['-rilF', '--include=*.jsonl', query, ...dirs])
  return out.split('\n').filter(Boolean)
}

function cleanSnippet(raw) {
  return raw
    .replace(/\\n/g, ' ').replace(/\\t/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    .replace(/\s+/g, ' ').trim()
}

// One rg/grep call extracts a ±90-char window around the first match in each file.
async function snippetsFor(files, query) {
  if (!files.length) return {}
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = `.{0,90}${escaped}.{0,90}`
  const rg = await resolveRg()
  const out = rg
    ? await rg(['-i', '-o', '-m1', '--no-heading', '--with-filename', '-e', pattern, ...files])
    : await execFileP('grep', ['-ioE', '-m1', pattern, ...files])
  const map = {}
  for (const line of out.split('\n')) {
    const i = line.indexOf(':')
    if (i < 1) continue
    const file = line.slice(0, i)
    if (!map[file]) map[file] = cleanSnippet(line.slice(i + 1))
  }
  return map
}

export async function search(query, accountId) {
  const accounts = discoverAccounts().filter(a => !accountId || a.id === accountId)
  const dirs = accounts.map(a => a.dir)
  if (!dirs.length) return []
  const files = await searchFiles(query, dirs)
  const results = []
  for (const f of files) {
    try {
      const st = await fsp.stat(f)
      const meta = await sessionMeta(f, st)
      results.push({ ...meta, account: accountForPath(f)?.id })
    } catch { /* ignore */ }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const top = results.slice(0, 80)
  try {
    const snippets = await snippetsFor(top.slice(0, 40).map(r => r.file), query)
    for (const r of top) r.snippet = snippets[r.file] || null
  } catch { /* snippets are best-effort */ }
  return top
}

// ------------------------------------------------------------- mutations

// a project dir must be a DIRECT child of an account's projects/ dir
function assertProjectDir(p) {
  const resolved = path.resolve(p)
  const account = accountForPath(path.join(resolved, 'x.jsonl'))
  if (!account || path.dirname(resolved) !== account.dir) {
    throw Object.assign(new Error('not a project dir'), { status: 403 })
  }
  return { resolved, account }
}

function dropCachesUnder(dir) {
  for (const k of metaCache.keys()) if (k.startsWith(dir + path.sep)) metaCache.delete(k)
  for (const k of statsCache.keys()) if (k.startsWith(dir + path.sep)) statsCache.delete(k)
}

export async function trashProject(dir) {
  const { resolved } = assertProjectDir(dir)
  const trash = path.join(HOME, '.Trash')
  await fsp.mkdir(trash, { recursive: true })
  const dest = path.join(trash, `cc-project-${Date.now()}-${path.basename(resolved)}`)
  await fsp.rename(resolved, dest)
  dropCachesUnder(resolved)
  return dest
}

export async function moveProject(dir, targetAccountId) {
  const { resolved, account } = assertProjectDir(dir)
  const target = discoverAccounts().find(a => a.id === targetAccountId)
  if (!target) throw Object.assign(new Error(`no account "${targetAccountId}"`), { status: 400 })
  if (target.id === account.id) throw Object.assign(new Error('already in that account'), { status: 400 })
  const dest = path.join(target.dir, path.basename(resolved))
  try { await fsp.access(dest); throw Object.assign(new Error('destination project already exists'), { status: 409 }) }
  catch (e) { if (e.status) throw e }
  await fsp.rename(resolved, dest)
  dropCachesUnder(resolved)
  return dest
}

// move a single session into the same-named project dir under another account (created if absent)
export async function moveSession(file, targetAccountId) {
  const resolved = assertSessionPath(file)
  const source = accountForPath(resolved)
  const target = discoverAccounts().find(a => a.id === targetAccountId)
  if (!target) throw Object.assign(new Error(`no account "${targetAccountId}"`), { status: 400 })
  if (target.id === source.id) throw Object.assign(new Error('already in that account'), { status: 400 })
  const project = path.basename(path.dirname(resolved)) // same encoded-cwd project dir name
  const destDir = path.join(target.dir, project)
  await fsp.mkdir(destDir, { recursive: true })
  const dest = path.join(destDir, path.basename(resolved))
  try { await fsp.access(dest); throw Object.assign(new Error('a session with that id already exists in the target'), { status: 409 }) }
  catch (e) { if (e.status) throw e }
  await fsp.rename(resolved, dest)
  metaCache.delete(resolved)
  statsCache.delete(resolved)
  return dest
}

export async function backupToTrash(file) {
  const trash = path.join(HOME, '.Trash')
  await fsp.mkdir(trash, { recursive: true })
  const dest = path.join(trash, `cc-session-backup-${Date.now()}-${path.basename(file)}`)
  await fsp.copyFile(file, dest)
  return dest
}

// backup to ~/.Trash, then atomic write (tmp + rename); returns the backup path
export async function writeSessionFile(file, text) {
  const backup = await backupToTrash(file)
  const tmp = file + '.tmp'
  await fsp.writeFile(tmp, text)
  await fsp.rename(tmp, file)
  metaCache.delete(file)
  statsCache.delete(file)
  return backup
}

// retitle by rewriting existing summary lines (or prepending one)
export async function renameSession(file, title) {
  const lines = (await fsp.readFile(file, 'utf8')).split('\n')
  let found = false
  let lastUuid = null
  const out = lines.map(l => {
    if (!l) return l
    try {
      const j = JSON.parse(l)
      if (j.uuid) lastUuid = j.uuid
      if (j.type === 'summary') { found = true; j.summary = title; return JSON.stringify(j) }
    } catch { /* keep raw */ }
    return l
  })
  if (!found) out.unshift(JSON.stringify({ type: 'summary', summary: title, leafUuid: lastUuid }))
  return writeSessionFile(file, out.join('\n'))
}

export async function trashSession(file) {
  const resolved = assertSessionPath(file)
  const trash = path.join(HOME, '.Trash')
  await fsp.mkdir(trash, { recursive: true })
  const dest = path.join(trash, `cc-session-${Date.now()}-${path.basename(resolved)}`)
  await fsp.rename(resolved, dest)
  metaCache.delete(resolved)
  statsCache.delete(resolved)
  return dest
}

// ----------------------------------------------- usage limits (5h / weekly)
// Mirrors how Claude Code surfaces plan usage: resolve the account's OAuth token
// (macOS Keychain first, falling back to the legacy .credentials.json file) and
// GET /api/oauth/usage. Outbound call goes to api.anthropic.com with the user's own
// token — same request Claude Code makes for /usage. Cached 5 min per account.

const KEYCHAIN_SERVICE = 'Claude Code-credentials'
const USAGE_TTL = 5 * 60_000
const usageCache = new Map() // accountId -> { at, data }

function keychainService(configDir) {
  const resolved = path.resolve(configDir)
  if (resolved === path.resolve(path.join(HOME, '.claude'))) return KEYCHAIN_SERVICE
  return `${KEYCHAIN_SERVICE}-${createHash('sha256').update(resolved).digest('hex').slice(0, 8)}`
}

function readKeychain(configDir) {
  return new Promise(resolve => {
    if (process.platform !== 'darwin') return resolve(null)
    execFile('/usr/bin/security', ['find-generic-password', '-s', keychainService(configDir), '-w'],
      { timeout: 4000 }, (err, stdout) => {
        if (err || !stdout) return resolve(null)
        try { resolve(JSON.parse(stdout.trim())) } catch { resolve(null) }
      })
  })
}

function readCredFile(configDir) {
  try { return JSON.parse(fs.readFileSync(path.join(configDir, '.credentials.json'), 'utf8')) } catch { return null }
}

// keychain token is authoritative; subscriptionType may be supplemented from the file
async function accountCreds(configDir) {
  const now = Date.now()
  const kc = await readKeychain(configDir), file = readCredFile(configDir)
  const live = data => {
    const o = data?.claudeAiOauth
    if (!o?.accessToken) return null
    if (o.expiresAt != null && o.expiresAt <= now) return null
    return o
  }
  const primary = live(kc) || live(file)
  if (!primary) return null
  const subscriptionType = primary.subscriptionType || file?.claudeAiOauth?.subscriptionType || ''
  return { accessToken: primary.accessToken, subscriptionType }
}

function planName(sub) {
  const s = (sub || '').toLowerCase()
  if (s.includes('max')) return 'Max'
  if (s.includes('pro')) return 'Pro'
  if (s.includes('team')) return 'Team'
  if (!sub || s.includes('api')) return null
  return sub[0].toUpperCase() + sub.slice(1)
}

function fetchUsageApi(accessToken) {
  return new Promise(resolve => {
    const req = https.request({
      hostname: 'api.anthropic.com', path: '/api/oauth/usage', method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'cc-sessions' },
      timeout: 15000,
    }, res => {
      let body = ''
      res.on('data', c => body += c)
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ error: `http-${res.statusCode}` })
        try { resolve({ data: JSON.parse(body) }) } catch { resolve({ error: 'parse' }) }
      })
    })
    req.on('error', () => resolve({ error: 'network' }))
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }) })
    req.end()
  })
}

const clampPct = v => (v == null || !Number.isFinite(v)) ? null : Math.round(Math.max(0, Math.min(100, v)))

export async function accountUsage(account) {
  const cached = usageCache.get(account.id)
  if (cached && Date.now() - cached.at < USAGE_TTL) return cached.data
  const creds = await accountCreds(path.join(HOME, account.id))
  let data
  if (!creds) data = { available: false, reason: 'no-credentials' }
  else {
    const plan = planName(creds.subscriptionType)
    if (!plan) data = { available: false, reason: 'api-user' }
    else {
      const r = await fetchUsageApi(creds.accessToken)
      if (r.error) data = { available: false, reason: r.error, plan }
      else data = {
        available: true, plan,
        fiveHour: clampPct(r.data.five_hour?.utilization),
        sevenDay: clampPct(r.data.seven_day?.utilization),
        fiveHourResetAt: r.data.five_hour?.resets_at || null,
        sevenDayResetAt: r.data.seven_day?.resets_at || null,
      }
    }
  }
  usageCache.set(account.id, { at: Date.now(), data })
  return data
}

// ------------------------------------------------------------------ server

function sendJSON(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  try {
    if (url.pathname === '/api/accounts') {
      const accounts = discoverAccounts()
      return sendJSON(res, 200, await Promise.all(accounts.map(async a => ({
        ...a, projects: await listProjects(a),
      }))))
    }
    if (url.pathname === '/api/usage') {
      const id = url.searchParams.get('account')
      const accounts = discoverAccounts().filter(a => !id || a.id === id)
      const out = {}
      await Promise.all(accounts.map(async a => { out[a.id] = await accountUsage(a) }))
      return sendJSON(res, 200, out)
    }
    if (url.pathname === '/api/sessions') {
      const dir = path.resolve(url.searchParams.get('dir') || '')
      if (!accountForPath(path.join(dir, 'x.jsonl'))) return sendJSON(res, 403, { error: 'forbidden' })
      return sendJSON(res, 200, await listSessions(dir))
    }
    if (url.pathname === '/api/session') {
      const file = assertSessionPath(url.searchParams.get('file') || '')
      const st = await fsp.stat(file)
      const meta = await sessionMeta(file, st)
      const parsed = await parseSession(file)
      return sendJSON(res, 200, { meta: { ...meta, account: accountForPath(file)?.id }, ...parsed })
    }
    if (url.pathname === '/api/stats') {
      const dir = path.resolve(url.searchParams.get('dir') || '')
      if (!accountForPath(path.join(dir, 'x.jsonl'))) return sendJSON(res, 403, { error: 'forbidden' })
      const out = {}
      for (const f of (await fsp.readdir(dir)).filter(f => f.endsWith('.jsonl'))) {
        const full = path.join(dir, f)
        try { out[full] = await sessionStats(full, await fsp.stat(full)) } catch { /* ignore */ }
      }
      return sendJSON(res, 200, out)
    }
    if (url.pathname === '/api/search') {
      const q = url.searchParams.get('q') || ''
      if (q.trim().length < 2) return sendJSON(res, 200, [])
      return sendJSON(res, 200, await search(q, url.searchParams.get('account') || null))
    }
    if (url.pathname === '/api/delete-project' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { dir } = JSON.parse(body || '{}')
      const dest = await trashProject(dir)
      return sendJSON(res, 200, { ok: true, movedTo: dest })
    }
    if (url.pathname === '/api/move-project' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { dir, account } = JSON.parse(body || '{}')
      const dest = await moveProject(dir, account)
      return sendJSON(res, 200, { ok: true, movedTo: dest })
    }
    if (url.pathname === '/api/move-session' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { file, account } = JSON.parse(body || '{}')
      const dest = await moveSession(file, account)
      return sendJSON(res, 200, { ok: true, movedTo: dest })
    }
    if (url.pathname === '/api/rename' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { file, title } = JSON.parse(body || '{}')
      if (!title || typeof title !== 'string' || !title.trim()) return sendJSON(res, 400, { error: 'title required' })
      const backup = await renameSession(assertSessionPath(file), title.trim())
      return sendJSON(res, 200, { ok: true, backup })
    }
    if (url.pathname === '/api/delete' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { file } = JSON.parse(body || '{}')
      const dest = await trashSession(file)
      return sendJSON(res, 200, { ok: true, movedTo: dest })
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = await fsp.readFile(path.join(ROOT, 'public', 'index.html'))
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(html)
    }
    sendJSON(res, 404, { error: 'not found' })
  } catch (e) {
    sendJSON(res, e.status || 500, { error: String(e.message || e) })
  }
})

// only listen when run directly (cli.mjs imports this module for its helpers)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`cc-sessions → http://127.0.0.1:${PORT}`)
    for (const a of discoverAccounts()) console.log(`  account "${a.label}"  ${a.dir}`)
  })
}
