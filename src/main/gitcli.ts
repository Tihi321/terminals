import { spawn } from 'node:child_process'
import { closeSync, openSync, readSync, statSync, readFileSync, existsSync, lstatSync, rmSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import type {
  GitCommit,
  GitDiffRequest,
  GitFile,
  GitNumstat,
  GitResult,
  GitStatus,
  GitBranch,
  GitBaseChanges,
  GitBaseFile
} from '../shared/types'

/** Everything here shells out to the `git` CLI (no shell, args as arrays) and never throws. */

const MAX_OUT = 12 * 1024 * 1024
const TIMEOUT = 20000
/** fetch/pull/push can be slow on a bad connection; credential helpers may also show a dialog. */
const NET_TIMEOUT = 120000
const HASH_RE = /^[0-9a-f]{4,40}$/i
const FULL_HASH_RE = /^[0-9a-f]{40}$/i
/** Untracked files above this size are not read for line counts. */
const COUNT_LIMIT = 1024 * 1024

interface RunOpts {
  input?: string
  maxBytes?: number
  /** Overrides the default timeout (network commands). */
  timeoutMs?: number
}
export interface RunOut {
  code: number
  stdout: string
  stderr: string
  truncated: boolean
  /** git could not be started. */
  spawnError?: string
}

// --no-optional-locks: status polling must never take index.lock away from the user's own git commands.
const BASE = ['--no-optional-locks', '-c', 'core.quotepath=off', '-c', 'core.safecrlf=false', '-c', 'color.ui=never']

export function run(cwd: string, args: string[], opts: RunOpts = {}): Promise<RunOut> {
  return new Promise((resolveRun) => {
    const max = opts.maxBytes ?? MAX_OUT
    const stdout: Buffer[] = []
    let size = 0
    let stderr = ''
    let truncated = false
    let done = false
    const finish = (r: Partial<RunOut> & { code: number }): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolveRun({ stdout: Buffer.concat(stdout).toString('utf8'), stderr, truncated, ...r })
    }
    let child
    try {
      child = spawn('git', [...BASE, ...args], {
        cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C.UTF-8' }
      })
    } catch (err) {
      resolveRun({ code: -1, stdout: '', stderr: '', truncated: false, spawnError: String(err) })
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ code: -1, stderr: stderr + '\ngit timed out' })
    }, opts.timeoutMs ?? TIMEOUT)
    child.stdout.on('data', (d: Buffer) => {
      if (truncated) return
      size += d.length
      if (size > max) {
        truncated = true
        stdout.push(d.subarray(0, Math.max(0, d.length - (size - max))))
        child.kill()
        return
      }
      stdout.push(d)
    })
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 20000) stderr += d.toString('utf8')
    })
    child.on('error', (err) => finish({ code: -1, spawnError: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'git is not installed or not on PATH' : String(err) }))
    child.on('close', (code) => finish({ code: code ?? -1 }))
    child.stdin.on('error', () => {})
    child.stdin.end(opts.input ?? '')
  })
}

export function failText(r: RunOut): string {
  if (r.spawnError) return r.spawnError
  return (r.stderr.trim() || r.stdout.trim() || `git exited with code ${r.code}`).slice(0, 4000)
}

const rootCache = new Map<string, string>()

/** Resolves the repository root for a folder (the folder may be a subdirectory of the repo). */
export async function repoRoot(folder: string): Promise<GitResult<{ root: string }>> {
  const dir = resolve(folder)
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return { ok: false, error: 'Folder does not exist' }
  } catch {
    return { ok: false, error: 'Folder does not exist' }
  }
  const cached = rootCache.get(dir)
  if (cached && existsSync(cached)) return { ok: true, root: cached }
  const r = await run(dir, ['rev-parse', '--show-toplevel'])
  if (r.spawnError) return { ok: false, error: r.spawnError }
  if (r.code !== 0) {
    const notRepo = /not a git repository/i.test(r.stderr)
    return { ok: false, error: notRepo ? 'Not a git repository' : failText(r), notRepo }
  }
  const root = resolve(r.stdout.trim())
  rootCache.set(dir, root)
  return { ok: true, root }
}

const goodPaths = (p: unknown): p is string[] =>
  Array.isArray(p) && p.length > 0 && p.every((x) => typeof x === 'string' && x.length > 0 && !x.includes('\0'))

// ---------- parsing (exported for the smoke test) ----------

/** Parses `git diff --numstat -z`. Keys are the new path. */
export function parseNumstat(out: string): GitNumstat[] {
  const parts = out.split('\0')
  const res: GitNumstat[] = []
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i]
    if (!rec) continue
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec)
    if (!m) continue
    const added = m[1] === '-' ? null : Number(m[1])
    const deleted = m[2] === '-' ? null : Number(m[2])
    if (m[3] === '') {
      // Rename: "a\td\t\0old\0new\0"
      const origPath = parts[++i]
      const path = parts[++i]
      if (path) res.push({ path, origPath, added, deleted })
    } else {
      res.push({ path: m[3], added, deleted })
    }
  }
  return res
}

/** Parses `git diff --name-status -z -M`: "M\0path\0" or "R100\0old\0new\0". Status is the first letter. */
export function parseNameStatus(out: string): { path: string; origPath?: string; status: string }[] {
  const parts = out.split('\0')
  const res: { path: string; origPath?: string; status: string }[] = []
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i]
    if (!code) continue
    const status = code[0]
    if (status === 'R' || status === 'C') {
      const origPath = parts[++i]
      const path = parts[++i]
      if (path) res.push({ path, origPath, status })
    } else {
      const path = parts[++i]
      if (path) res.push({ path, status })
    }
  }
  return res
}

/** Parses `git worktree list --porcelain` (blocks separated by blank lines). Used by the smoke check only. */
export function parseWorktreePorcelain(out: string): { path: string; branch: string | null }[] {
  const res: { path: string; branch: string | null }[] = []
  for (const block of out.split(/\r?\n\r?\n/)) {
    let path: string | null = null
    let branch: string | null = null
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length)
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).replace(/^refs\/heads\//, '')
    }
    if (path) res.push({ path, branch })
  }
  return res
}

interface Parsed {
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  hasCommits: boolean
  files: GitFile[]
}

const blank = (path: string): GitFile => ({
  path,
  staged: null,
  unstaged: null,
  untracked: false,
  conflicted: false,
  stagedAdded: 0,
  stagedDeleted: 0,
  unstagedAdded: 0,
  unstagedDeleted: 0
})

/** Parses `git status --porcelain=v2 -z --branch`. */
export function parseStatusV2(out: string): Parsed {
  const p: Parsed = { branch: null, detached: false, upstream: null, ahead: 0, behind: 0, hasCommits: true, files: [] }
  const recs = out.split('\0')
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]
    if (!r) continue
    if (r.startsWith('# ')) {
      const [key, ...rest] = r.slice(2).split(' ')
      const val = rest.join(' ')
      if (key === 'branch.oid') p.hasCommits = val !== '(initial)'
      else if (key === 'branch.head') {
        p.detached = val === '(detached)'
        p.branch = p.detached ? null : val
      } else if (key === 'branch.upstream') p.upstream = val
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(val)
        if (m) {
          p.ahead = Number(m[1])
          p.behind = Number(m[2])
        }
      }
      continue
    }
    const kind = r[0]
    if (kind === '?') {
      const f = blank(r.slice(2))
      f.untracked = true
      f.unstagedAdded = null
      f.unstagedDeleted = 0
      p.files.push(f)
    } else if (kind === '1' || kind === '2') {
      // 1 XY sub mH mI mW hH hI path        (8 spaces before path)
      // 2 XY sub mH mI mW hH hI Xscore path (9 spaces), then NUL origPath
      const n = kind === '1' ? 8 : 9
      const parts = splitN(r, n)
      const xy = parts[1] ?? '..'
      const f = blank(parts[n])
      f.staged = xy[0] === '.' ? null : xy[0]
      f.unstaged = xy[1] === '.' ? null : xy[1]
      if (kind === '2') f.origPath = recs[++i]
      p.files.push(f)
    } else if (kind === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path (10 spaces)
      const parts = splitN(r, 10)
      const f = blank(parts[10])
      f.conflicted = true
      f.staged = null
      f.unstaged = 'U'
      p.files.push(f)
    }
  }
  return p
}

/** Splits on the first n spaces; the remainder (a path that may contain spaces) is element n. */
function splitN(s: string, n: number): string[] {
  const out: string[] = []
  let start = 0
  for (let k = 0; k < n; k++) {
    const idx = s.indexOf(' ', start)
    if (idx < 0) break
    out.push(s.slice(start, idx))
    start = idx + 1
  }
  out.push(s.slice(start))
  return out
}

/** Line count of a file, or null for binary/too-large/unreadable files. */
export function countLines(file: string): number | null {
  try {
    const st = statSync(file)
    if (!st.isFile() || st.size > COUNT_LIMIT) return null
    if (st.size === 0) return 0
    const fd = openSync(file, 'r')
    try {
      const head = Buffer.alloc(Math.min(8000, st.size))
      readSync(fd, head, 0, head.length, 0)
      if (head.includes(0)) return null
    } finally {
      closeSync(fd)
    }
    const buf = readFileSync(file)
    let n = 0
    for (const b of buf) if (b === 10) n++
    if (buf[buf.length - 1] !== 10) n++
    return n
  } catch {
    return null
  }
}

// ---------- public API ----------

export async function gitStatus(folder: string): Promise<GitResult<{ status: GitStatus }>> {
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  const root = rr.root
  const [st, unstaged, staged] = await Promise.all([
    run(root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']),
    run(root, ['diff', '--numstat', '-z', '--no-ext-diff']),
    run(root, ['diff', '--cached', '--numstat', '-z', '--no-ext-diff'])
  ])
  if (st.code !== 0) return { ok: false, error: failText(st) }
  const parsed = parseStatusV2(st.stdout)
  const un = new Map(parseNumstat(unstaged.code === 0 ? unstaged.stdout : '').map((n) => [n.path, n]))
  const sg = new Map(parseNumstat(staged.code === 0 ? staged.stdout : '').map((n) => [n.path, n]))
  for (const f of parsed.files) {
    if (f.untracked) {
      f.unstagedAdded = countLines(resolve(root, f.path))
      continue
    }
    const a = un.get(f.path)
    if (a) {
      f.unstagedAdded = a.added
      f.unstagedDeleted = a.deleted
    }
    const b = sg.get(f.path)
    if (b) {
      f.stagedAdded = b.added
      f.stagedDeleted = b.deleted
    }
  }
  return { ok: true, status: { root, ...parsed } }
}

export async function gitDiff(folder: string, req: GitDiffRequest): Promise<GitResult<{ text: string; truncated: boolean }>> {
  if (!req || typeof req.path !== 'string' || !req.path || req.path.includes('\0')) return { ok: false, error: 'Invalid path' }
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  const common = ['--no-color', '--no-ext-diff', '--no-textconv']
  let args: string[]
  let okCodes = [0]
  switch (req.mode) {
    case 'unstaged':
      args = ['diff', ...common, '--', req.path]
      break
    case 'staged':
      args = ['diff', '--cached', ...common, '--', req.path]
      break
    case 'untracked':
      // git treats the pseudo-path /dev/null as the empty side on every platform, including Git for Windows.
      args = ['diff', '--no-index', ...common, '--', '/dev/null', req.path]
      okCodes = [0, 1]
      break
    case 'commit':
      if (typeof req.hash !== 'string' || !HASH_RE.test(req.hash)) return { ok: false, error: 'Invalid commit hash' }
      args = ['show', '--format=', '--first-parent', ...common, req.hash, '--', req.path]
      break
    case 'base':
      if (typeof req.base !== 'string' || !FULL_HASH_RE.test(req.base)) return { ok: false, error: 'Invalid base commit' }
      args = ['diff', ...common, '-M', req.base, '--', req.path]
      break
    default:
      return { ok: false, error: 'Invalid diff mode' }
  }
  let r = await run(rr.root, args)
  if (req.mode === 'untracked' && !okCodes.includes(r.code) && !r.spawnError) {
    r = await run(rr.root, args.map((a) => (a === '/dev/null' ? 'NUL' : a)))
  }
  if (!okCodes.includes(r.code) && !r.truncated) return { ok: false, error: failText(r) }
  return { ok: true, text: r.stdout, truncated: r.truncated }
}

/**
 * Files changed on HEAD's branch vs merge-base(HEAD, base), including uncommitted and untracked changes.
 * Returns `onBase: true` (no diff computed) when HEAD is detached or already on `base`. `baseIsSet` and `fallback` are filled in by the caller.
 */
export async function gitBaseChanges(folder: string, base: string): Promise<GitResult<{ changes: Omit<GitBaseChanges, 'baseIsSet' | 'fallback'> }>> {
  if (typeof base !== 'string' || !base || base.startsWith('-') || base.includes('\0')) return { ok: false, error: 'Invalid base branch' }
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  const root = rr.root
  const br = await run(root, ['symbolic-ref', '-q', '--short', 'HEAD'])
  const branch = br.code === 0 && br.stdout.trim() ? br.stdout.trim() : null
  if (branch === null || branch === base || branch === base.replace(/^origin\//, '')) {
    return { ok: true, changes: { base, branch, onBase: true, mergeBase: '', ahead: 0, files: [] } }
  }
  const mb = await run(root, ['merge-base', 'HEAD', base])
  const mergeBase = mb.stdout.trim()
  if (mb.code !== 0 || !FULL_HASH_RE.test(mergeBase)) {
    return { ok: false, error: mb.spawnError ?? `No common history with ${base}` }
  }
  const [ahead, names, nums, untracked] = await Promise.all([
    run(root, ['rev-list', '--count', `${base}..HEAD`]),
    run(root, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', mergeBase]),
    run(root, ['diff', '--numstat', '-z', '-M', '--no-ext-diff', mergeBase]),
    run(root, ['ls-files', '--others', '--exclude-standard', '-z'])
  ])
  if (names.code !== 0) return { ok: false, error: failText(names) }
  const counts = new Map(parseNumstat(nums.code === 0 ? nums.stdout : '').map((n) => [n.path, n]))
  const files: GitBaseFile[] = parseNameStatus(names.stdout).map((f) => {
    const n = counts.get(f.path)
    return { path: f.path, origPath: f.origPath, status: f.status, added: n ? n.added : null, deleted: n ? n.deleted : null }
  })
  if (untracked.code === 0) {
    for (const p of untracked.stdout.split('\0')) {
      if (p) files.push({ path: p, status: 'U', added: countLines(resolve(root, p)), deleted: 0 })
    }
  }
  const n = Number.parseInt(ahead.stdout.trim(), 10)
  return { ok: true, changes: { base, branch, onBase: false, mergeBase, ahead: Number.isFinite(n) ? n : 0, files } }
}

async function changePaths(folder: string, paths: string[] | null, label: string): Promise<GitResult<{ root: string }>> {
  if (paths !== null && !goodPaths(paths)) return { ok: false, error: `${label}: invalid paths` }
  return repoRoot(folder)
}

export async function gitStage(folder: string, paths: string[] | null): Promise<GitResult> {
  const rr = await changePaths(folder, paths, 'Stage')
  if (!rr.ok) return rr
  const r = await run(rr.root, paths === null ? ['add', '-A'] : ['add', '--', ...paths])
  return r.code === 0 ? { ok: true } : { ok: false, error: failText(r) }
}

export async function gitUnstage(folder: string, paths: string[] | null): Promise<GitResult> {
  const rr = await changePaths(folder, paths, 'Unstage')
  if (!rr.ok) return rr
  const spec = paths === null ? ['.'] : paths
  const head = await run(rr.root, ['rev-parse', '--verify', '-q', 'HEAD'])
  // Without a HEAD there is nothing to restore from; `git reset` clears the index entries instead.
  const args = head.code === 0 ? ['restore', '--staged', '--', ...spec] : ['reset', '-q', '--', ...spec]
  const r = await run(rr.root, args)
  return r.code === 0 ? { ok: true } : { ok: false, error: failText(r) }
}

/**
 * Throws away local changes so the files match HEAD again: tracked files are restored (index and worktree),
 * files that are not in HEAD (staged-new or untracked) are removed from the index and deleted.
 */
export async function gitDiscard(folder: string, paths: string[]): Promise<GitResult> {
  const rr = await changePaths(folder, paths, 'Discard')
  if (!rr.ok) return rr
  const root = rr.root
  const uniq = [...new Set(paths)]
  const abs = new Map<string, string>()
  for (const p of uniq) {
    const a = resolve(root, p)
    if (a === root || !a.startsWith(root.endsWith(sep) ? root : root + sep)) return { ok: false, error: `Discard: path outside the repository: ${p}` }
    abs.set(p, a)
  }
  const lit = ['--literal-pathspecs']
  const head = await run(root, ['rev-parse', '--verify', '-q', 'HEAD'])
  const inHead = new Set<string>()
  if (head.code === 0) {
    const t = await run(root, [...lit, 'ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', ...uniq])
    if (t.code !== 0) return { ok: false, error: failText(t) }
    for (const p of t.stdout.split('\0')) if (p) inHead.add(p)
  }
  const tracked = uniq.filter((p) => inHead.has(p))
  const others = uniq.filter((p) => !inHead.has(p))
  if (tracked.length > 0) {
    const r = await run(root, [...lit, 'restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked])
    if (r.code !== 0) return { ok: false, error: failText(r) }
  }
  if (others.length > 0) {
    const ls = await run(root, [...lit, 'ls-files', '-z', '--', ...others])
    if (ls.code !== 0) return { ok: false, error: failText(ls) }
    const indexed = ls.stdout.split('\0').filter(Boolean)
    if (indexed.length > 0) {
      const r = await run(root, [...lit, 'rm', '-q', '-f', '--cached', '--', ...indexed])
      if (r.code !== 0) return { ok: false, error: failText(r) }
    }
    for (const p of others) {
      const a = abs.get(p) as string
      try {
        const st = lstatSync(a, { throwIfNoEntry: false })
        if (!st) continue
        if (st.isDirectory()) return { ok: false, error: `Discard: ${p} is a directory` }
        rmSync(a, { force: true })
      } catch (err) {
        return { ok: false, error: `Discard: could not delete ${p}: ${err instanceof Error ? err.message : String(err)}` }
      }
    }
  }
  return { ok: true }
}

export async function gitCommit(folder: string, message: string, stageTracked: boolean): Promise<GitResult> {
  if (typeof message !== 'string' || !message.trim()) return { ok: false, error: 'Enter a commit message' }
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  if (stageTracked) {
    const a = await run(rr.root, ['add', '-u'])
    if (a.code !== 0) return { ok: false, error: failText(a) }
  }
  const r = await run(rr.root, ['commit', '-F', '-'], { input: message.replace(/\r\n/g, '\n') })
  // Hook output goes to stderr, "nothing to commit" to stdout: show both.
  if (r.code === 0) return { ok: true }
  const text = [r.stderr.trim(), r.stdout.trim()].filter(Boolean).join('\n')
  return { ok: false, error: (r.spawnError ?? (text || `git commit exited with code ${r.code}`)).slice(0, 4000) }
}

export async function gitLog(folder: string): Promise<GitResult<{ commits: GitCommit[] }>> {
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  const head = await run(rr.root, ['rev-parse', '--verify', '-q', 'HEAD'])
  if (head.code !== 0) return { ok: true, commits: [] }
  const r = await run(rr.root, ['log', '-n', '100', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ar%x1e'])
  if (r.code !== 0) return { ok: false, error: failText(r) }
  const commits: GitCommit[] = []
  for (const rec of r.stdout.split('\x1e')) {
    const [hash, short, subject, author, date] = rec.trim().split('\x1f')
    if (hash && HASH_RE.test(hash)) commits.push({ hash, short, subject: subject ?? '', author: author ?? '', date: date ?? '' })
  }
  return { ok: true, commits }
}

export async function gitCommitFiles(folder: string, hash: string): Promise<GitResult<{ files: GitNumstat[] }>> {
  if (typeof hash !== 'string' || !HASH_RE.test(hash)) return { ok: false, error: 'Invalid commit hash' }
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  const r = await run(rr.root, ['show', '--numstat', '--format=', '-z', '--first-parent', hash])
  if (r.code !== 0) return { ok: false, error: failText(r) }
  return { ok: true, files: parseNumstat(r.stdout) }
}

// ---------- sync + branches ----------

const BRANCH_FORMAT = '%(HEAD)%1f%(refname)%1f%(authorname)%1f%(committerdate:unix)%1f%(contents:subject)%1e'

/**
 * Parses `git for-each-ref --format=BRANCH_FORMAT refs/heads refs/remotes` (already sorted).
 * Skips `<remote>/HEAD` and remote branches that have a local branch of the same short name.
 */
export function parseBranches(out: string): GitBranch[] {
  const rows: GitBranch[] = []
  for (const rec of out.split('\x1e')) {
    const [head, ref, author, date, subject] = rec.replace(/^\s+/, '').split('\x1f')
    if (!ref) continue
    let name: string
    let remote: boolean
    if (ref.startsWith('refs/heads/')) {
      name = ref.slice('refs/heads/'.length)
      remote = false
    } else if (ref.startsWith('refs/remotes/')) {
      name = ref.slice('refs/remotes/'.length)
      remote = true
      if (!name.includes('/') || name.endsWith('/HEAD')) continue
    } else continue
    rows.push({
      name,
      remote,
      current: !remote && head === '*',
      author: author ?? '',
      date: Number(date) || 0,
      subject: subject ?? ''
    })
  }
  const locals = new Set(rows.filter((b) => !b.remote).map((b) => b.name))
  return rows.filter((b) => !b.remote || !locals.has(b.name.slice(b.name.indexOf('/') + 1)))
}

export async function gitBranches(folder: string): Promise<GitResult<{ branches: GitBranch[] }>> {
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  const r = await run(rr.root, ['for-each-ref', '--sort=-committerdate', `--format=${BRANCH_FORMAT}`, 'refs/heads', 'refs/remotes'])
  if (r.code !== 0) return { ok: false, error: failText(r) }
  return { ok: true, branches: parseBranches(r.stdout) }
}

async function netRun(folder: string, args: string[] | ((root: string) => Promise<string[] | string>)): Promise<GitResult> {
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  let a: string[]
  if (typeof args === 'function') {
    const res = await args(rr.root)
    if (typeof res === 'string') return { ok: false, error: res }
    a = res
  } else a = args
  const r = await run(rr.root, a, { timeoutMs: NET_TIMEOUT })
  return r.code === 0 ? { ok: true } : { ok: false, error: failText(r) }
}

export const gitFetch = (folder: string): Promise<GitResult> => netRun(folder, ['fetch', '--prune'])

/** Fast-forward only: diverged histories fail with git's own message instead of merging or rebasing. */
export const gitPull = (folder: string): Promise<GitResult> => netRun(folder, ['pull', '--ff-only'])

/** publish = first push of a branch without upstream: `push -u <origin|first remote> <branch>`. */
export function gitPush(folder: string, publish?: boolean): Promise<GitResult> {
  if (!publish) return netRun(folder, ['push'])
  return netRun(folder, async (root) => {
    const br = await run(root, ['symbolic-ref', '-q', '--short', 'HEAD'])
    const branch = br.stdout.trim()
    if (br.code !== 0 || !branch) return 'Cannot publish a detached HEAD'
    const rm = await run(root, ['remote'])
    const remotes = rm.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    if (remotes.length === 0) return 'No git remote configured'
    return ['push', '-u', remotes.includes('origin') ? 'origin' : remotes[0], branch]
  })
}

export async function gitSwitch(folder: string, name: string, opts: { create?: boolean; track?: boolean } = {}): Promise<GitResult> {
  if (typeof name !== 'string' || !name.trim() || name.includes('\0')) return { ok: false, error: 'Enter a branch name' }
  const rr = await repoRoot(folder)
  if (!rr.ok) return rr
  const n = name.trim()
  // Also rejects leading '-' so the name can never be read as an option.
  const chk = await run(rr.root, ['check-ref-format', '--branch', n])
  if (chk.code !== 0 || n.startsWith('-')) return { ok: false, error: `'${n}' is not a valid branch name` }
  const args = opts.create ? ['switch', '-c', n] : opts.track ? ['switch', '--track', n] : ['switch', n]
  const r = await run(rr.root, args, { timeoutMs: NET_TIMEOUT })
  return r.code === 0 ? { ok: true } : { ok: false, error: failText(r) }
}
