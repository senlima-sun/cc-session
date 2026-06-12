#!/usr/bin/env node
// cc-sessions CLI — cross-account session access for humans and AI agents.
// Zero dependencies; reuses server.mjs helpers.
//   node cli.mjs help
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import {
  discoverAccounts, accountForPath, assertSessionPath,
  sessionMeta, listProjects, listSessions, parseSession, search, trashSession,
  renameSession, writeSessionFile, moveSession,
} from './server.mjs'

const HELP = `cc-sessions CLI — browse and manipulate Claude Code sessions across all accounts

usage: node cli.mjs <command> [args]

<session> = session id (full uuid or unique prefix, searched across every account) or a .jsonl path

discovery
  accounts                          list accounts (config dirs with a projects/ folder)
  projects [account]                list projects, optionally for one account
  sessions <project-dir>            list sessions in a project dir (newest first)
  search <query> [account]          full-text search across all sessions

reading
  read <session> [--full] [--json]  print a session transcript
                                    --full: include thinking + untruncated tool results
                                    --json: machine-readable {meta, title, messages}

management
  rename <session> <new title>      set the session title (rewrites summary lines)
  mv <session>... <account>         move one or more sessions to another account
                                    (same project dir; created in the target if absent)
  empty [account] [--delete]        list empty sessions (no prompts, no replies);
                                    --delete moves them to ~/.Trash

content manipulation (every write backs the original up to ~/.Trash first)
  lines <session>                   numbered map of raw jsonl lines (type + preview)
  line <session> <n>                print raw JSON of line n
  rm-lines <session> <n,n-m,...>    delete lines by number/range
  replace <session> <old> <new>     literal text replacement inside message content`

process.stdout.on('error', e => { if (e.code === 'EPIPE') process.exit(0); throw e })

const die = msg => { console.error(`error: ${msg}`); process.exit(1) }
const oneLine = s => String(s).replace(/\s+/g, ' ').trim()
const clip = (s, n) => { s = oneLine(s); return s.length > n ? s.slice(0, n) + '…' : s }

// ------------------------------------------------------------- resolution

async function allSessionFiles() {
  const out = []
  for (const a of discoverAccounts()) {
    let projects = []
    try { projects = await fsp.readdir(a.dir) } catch { continue }
    for (const p of projects) {
      const dir = path.join(a.dir, p)
      let files = []
      try { files = await fsp.readdir(dir) } catch { continue }
      for (const f of files) if (f.endsWith('.jsonl')) out.push({ account: a, file: path.join(dir, f) })
    }
  }
  return out
}

async function resolveSession(ref) {
  if (ref.includes(path.sep) || ref.endsWith('.jsonl')) {
    let p
    try { p = assertSessionPath(path.resolve(ref)) } catch (e) { die(e.message) }
    await fsp.access(p).catch(() => die(`no such file: ${p}`))
    return p
  }
  const all = await allSessionFiles()
  const exact = all.filter(e => path.basename(e.file, '.jsonl') === ref)
  if (exact.length === 1) return exact[0].file
  const prefix = all.filter(e => path.basename(e.file, '.jsonl').startsWith(ref))
  if (prefix.length === 1) return prefix[0].file
  if (prefix.length > 1) die(`ambiguous session id "${ref}":\n` + prefix.map(e => `  ${e.file}`).join('\n'))
  die(`no session matching "${ref}" in any account`)
}

// ----------------------------------------------------------------- output

function resumeCmd(file, id) {
  const a = accountForPath(file)
  const env = a && a.id !== '.claude' ? `CLAUDE_CONFIG_DIR="$HOME/${a.id}" ` : ''
  return `${env}claude --resume ${id}`
}

const fmtTok = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n)
const fmtDur = ms => {
  if (ms == null) return '?'
  const m = Math.round(ms / 60e3)
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`
}

function printTranscript(meta, title, messages, stats, full) {
  const a = accountForPath(meta.file)
  console.log(`# ${title || meta.title}`)
  console.log(`file: ${meta.file}`)
  console.log(`account: ${a?.label ?? '?'}   cwd: ${meta.cwd ?? '?'}${meta.gitBranch ? `   branch: ${meta.gitBranch}` : ''}`)
  console.log(`resume: ${resumeCmd(meta.file, meta.id)}`)
  if (stats && stats.requests) {
    const totalIn = stats.input + stats.cacheRead + stats.cacheWrite
    console.log(`time: ${stats.startedAt ?? '?'} → ${stats.endedAt ?? '?'} (${fmtDur(stats.durationMs)})`)
    console.log(`tokens: ${fmtTok(totalIn)} in (${fmtTok(stats.cacheRead)} cache-read, ${fmtTok(stats.cacheWrite)} cache-write) · ${fmtTok(stats.output)} out · ${stats.requests} requests`)
    console.log(`cost: ≈ $${stats.cost.toFixed(2)}${stats.costIncomplete ? ' (some models unpriced)' : ''} — API-rate estimate; $0 effective on a subscription plan`)
  }
  console.log('')
  for (const m of messages) {
    const side = m.side ? 'subagent:' : ''
    if (m.kind === 'divider') { console.log(`--- ${m.text} ---\n`); continue }
    if (m.kind === 'user') { console.log(`[${side}user]\n${m.text}\n`); continue }
    for (const b of m.blocks || []) {
      if (b.t === 'text') console.log(`[${side}assistant]\n${b.text}\n`)
      else if (b.t === 'thinking' && full) console.log(`[${side}thinking]\n${b.text}\n`)
      else if (b.t === 'tool') {
        if (full) {
          console.log(`[${side}tool: ${b.name}]${b.isError ? ' (error)' : ''}\ninput: ${b.input}`)
          if (b.result != null) console.log(`result: ${b.result}`)
          console.log('')
        } else {
          console.log(`[${side}tool: ${b.name}] ${clip(b.input || '', 160)}${b.isError ? ' (error)' : ''}`)
          if (b.result != null) console.log(`  → ${clip(b.result, 400)}`)
          console.log('')
        }
      }
    }
  }
}

// ------------------------------------------------------------ empty check

async function isEmptySession(file, stat) {
  const meta = await sessionMeta(file, stat)
  if (meta.summary || meta.firstPrompt) return false
  if (stat.size > 2 * 1024 * 1024) return false // big files are never empty
  const { messages } = await parseSession(file)
  return !messages.some(m => m.kind === 'user' || (m.kind === 'assistant' && m.blocks.length))
}

// -------------------------------------------------------- line-level edits

function linePreview(raw) {
  let j
  try { j = JSON.parse(raw) } catch { return ['invalid', clip(raw, 100)] }
  const flags = `${j.isSidechain ? ' (sidechain)' : ''}${j.isMeta ? ' (meta)' : ''}`
  if (j.type === 'summary') return ['summary', clip(j.summary || '', 100)]
  if (j.type === 'system') return [`system`, clip(j.subtype || j.content || '', 100)]
  if (j.type === 'user' || j.type === 'assistant') {
    const c = j.message?.content
    let text = ''
    if (typeof c === 'string') text = c
    else if (Array.isArray(c)) {
      const b = c[0] || {}
      text = b.type === 'text' ? b.text
        : b.type === 'thinking' ? `[thinking] ${b.thinking || ''}`
        : b.type === 'tool_use' ? `[tool_use ${b.name}] ${JSON.stringify(b.input ?? {})}`
        : b.type === 'tool_result' ? `[tool_result] ${typeof b.content === 'string' ? b.content : ''}`
        : `[${b.type}]`
    }
    return [j.type + flags, clip(text, 100)]
  }
  return [j.type || '?', clip(raw, 100)]
}

function parseRanges(spec, max) {
  const nums = new Set()
  for (const part of spec.split(',')) {
    const m = part.trim().match(/^(\d+)(?:-(\d+))?$/)
    if (!m) die(`bad line range: "${part}"`)
    const a = Number(m[1]), b = Number(m[2] ?? m[1])
    if (a < 1 || b > max || a > b) die(`line range ${part} out of bounds (file has ${max} lines)`)
    for (let i = a; i <= b; i++) nums.add(i)
  }
  return nums
}

// replace `from`→`to` inside every string of a message-content tree
function replaceDeep(node, from, to, counter) {
  if (typeof node === 'string') {
    const parts = node.split(from)
    counter.n += parts.length - 1
    return parts.join(to)
  }
  if (Array.isArray(node)) return node.map(x => replaceDeep(x, from, to, counter))
  if (node && typeof node === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(node)) out[k] = replaceDeep(v, from, to, counter)
    return out
  }
  return node
}

// ---------------------------------------------------------------- commands

const argv = process.argv.slice(2)
const flags = new Set(argv.filter(a => a.startsWith('--')))
const args = argv.filter(a => !a.startsWith('--'))
const cmd = args.shift()

const fmtWhen = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')

switch (cmd) {
  case 'accounts': {
    for (const a of discoverAccounts()) console.log(`${a.label.padEnd(12)} ${a.id.padEnd(16)} ${a.dir}`)
    break
  }

  case 'projects': {
    const accounts = discoverAccounts().filter(a => !args[0] || a.id === args[0] || a.label === args[0])
    if (!accounts.length) die(`no account "${args[0]}"`)
    for (const a of accounts) {
      for (const p of await listProjects(a)) {
        console.log(`${a.label.padEnd(12)} ${String(p.sessionCount).padStart(4)}  ${fmtWhen(p.lastMtime)}  ${p.cwd || p.name}\n${''.padEnd(12)}       dir: ${p.dir}`)
      }
    }
    break
  }

  case 'sessions': {
    if (!args[0]) die('usage: sessions <project-dir>')
    const dir = path.resolve(args[0])
    if (!accountForPath(path.join(dir, 'x.jsonl'))) die('directory is not inside a Claude projects dir')
    for (const s of await listSessions(dir)) {
      console.log(`${s.id}  ${fmtWhen(s.mtimeMs)}  ${clip(s.title, 80)}`)
    }
    break
  }

  case 'search': {
    if (!args[0]) die('usage: search <query> [account]')
    const results = await search(args[0], args[1] || null)
    for (const r of results) {
      console.log(`${r.id}  ${r.account ?? '?'}  ${fmtWhen(r.mtimeMs)}  ${clip(r.title, 70)}`)
      if (r.snippet) console.log(`  …${clip(r.snippet, 160)}…`)
    }
    if (!results.length) console.log('no matches')
    break
  }

  case 'read': {
    if (!args[0]) die('usage: read <session> [--full] [--json]')
    const file = await resolveSession(args[0])
    const meta = await sessionMeta(file, await fsp.stat(file))
    const parsed = await parseSession(file)
    if (flags.has('--json')) console.log(JSON.stringify({ meta: { ...meta, account: accountForPath(file)?.id }, ...parsed }, null, 2))
    else printTranscript(meta, parsed.title, parsed.messages, parsed.stats, flags.has('--full'))
    break
  }

  case 'rename': {
    if (!args[0] || !args[1]) die('usage: rename <session> <new title>')
    const file = await resolveSession(args[0])
    const title = args.slice(1).join(' ')
    const backup = await renameSession(file, title)
    console.log(`renamed → "${title}"\nbackup: ${backup}`)
    break
  }

  case 'mv':
  case 'move': {
    if (args.length < 2) die('usage: mv <session>... <account>')
    const acctRef = args[args.length - 1]
    const account = discoverAccounts().find(a => a.id === acctRef || a.label === acctRef)
    if (!account) die(`no account "${acctRef}" — run: ccs accounts`)
    const files = []
    for (const ref of args.slice(0, -1)) files.push(await resolveSession(ref)) // dies on bad/ambiguous ref before moving anything
    let moved = 0
    for (const file of files) {
      try { console.log(`moved ${path.basename(file, '.jsonl')} → ${await moveSession(file, account.id)}`); moved++ }
      catch (e) { console.error(`skip ${path.basename(file, '.jsonl')}: ${e.message}`) }
    }
    console.log(`${moved}/${files.length} session(s) moved to "${account.label}"`)
    break
  }

  case 'empty': {
    const accounts = discoverAccounts().filter(a => !args[0] || a.id === args[0] || a.label === args[0])
    if (!accounts.length) die(`no account "${args[0]}"`)
    const empties = []
    for (const a of accounts) {
      for (const p of await listProjects(a)) {
        for (const f of (await fsp.readdir(p.dir)).filter(f => f.endsWith('.jsonl'))) {
          const full = path.join(p.dir, f)
          try {
            const st = await fsp.stat(full)
            if (await isEmptySession(full, st)) empties.push(full)
          } catch { /* ignore */ }
        }
      }
    }
    for (const f of empties) {
      if (flags.has('--delete')) console.log(`trashed: ${f} → ${await trashSession(f)}`)
      else console.log(f)
    }
    console.log(empties.length
      ? `${empties.length} empty session(s)${flags.has('--delete') ? ' moved to ~/.Trash' : ' (re-run with --delete to trash them)'}`
      : 'no empty sessions')
    break
  }

  case 'lines': {
    if (!args[0]) die('usage: lines <session>')
    const file = await resolveSession(args[0])
    const lines = (await fsp.readFile(file, 'utf8')).split('\n')
    lines.forEach((l, i) => {
      if (!l) return
      const [type, preview] = linePreview(l)
      console.log(`${String(i + 1).padStart(5)}  ${type.padEnd(22)} ${preview}`)
    })
    break
  }

  case 'line': {
    if (!args[0] || !args[1]) die('usage: line <session> <n>')
    const file = await resolveSession(args[0])
    const lines = (await fsp.readFile(file, 'utf8')).split('\n')
    const n = Number(args[1])
    if (!(n >= 1 && n <= lines.length)) die(`line ${args[1]} out of bounds (file has ${lines.length} lines)`)
    console.log(lines[n - 1])
    break
  }

  case 'rm-lines': {
    if (!args[0] || !args[1]) die('usage: rm-lines <session> <n,n-m,...>')
    const file = await resolveSession(args[0])
    const lines = (await fsp.readFile(file, 'utf8')).split('\n')
    const drop = parseRanges(args[1], lines.length)
    const out = lines.filter((_, i) => !drop.has(i + 1))
    const backup = await writeSessionFile(file, out.join('\n'))
    console.log(`removed ${drop.size} line(s)\nbackup: ${backup}`)
    break
  }

  case 'replace': {
    if (!args[0] || !args[1] || args[2] === undefined) die('usage: replace <session> <old> <new>')
    const file = await resolveSession(args[0])
    const [from, to] = [args[1], args[2]]
    const counter = { n: 0 }
    const lines = (await fsp.readFile(file, 'utf8')).split('\n')
    const out = lines.map(l => {
      if (!l) return l
      let j
      try { j = JSON.parse(l) } catch { return l }
      let changed = false
      if (j.message && j.message.content !== undefined) {
        const before = counter.n
        j.message.content = replaceDeep(j.message.content, from, to, counter)
        changed = counter.n > before
      }
      if (typeof j.summary === 'string' && j.summary.includes(from)) {
        const parts = j.summary.split(from)
        counter.n += parts.length - 1
        j.summary = parts.join(to)
        changed = true
      }
      return changed ? JSON.stringify(j) : l
    })
    if (!counter.n) { console.log('no occurrences found — file unchanged'); break }
    const backup = await writeSessionFile(file, out.join('\n'))
    console.log(`replaced ${counter.n} occurrence(s)\nbackup: ${backup}`)
    break
  }

  case 'help':
  case undefined:
  case '--help': {
    console.log(HELP)
    break
  }

  default:
    die(`unknown command "${cmd}" — run: node cli.mjs help`)
}
