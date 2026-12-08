// Backend for Restic 备份 — Dopame OS app.
// Wraps the bundled restic binary (vendor/restic/<platform>/restic) and exposes a same-origin JSON API.
// No TCP port is opened: acdev maps the app backend to a unix socket and the page calls fetch('/api/...').
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, existsSync } from 'node:fs'
import { access, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

// ---------------------------------------------------------------------------
// paths and the bundled restic

const appData = process.env.ACDE_APP_DATA ?? join(homedir(), '.local', 'share', 'restic-backup')
const cacheDir = join(appData, 'restic-cache')
const registryFile = join(appData, 'repos.json')
const jobsFile = join(appData, 'jobs.json')

function platformKey(): string {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-amd64'
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'linux-arm64' : 'linux-amd64'
  return `${process.platform}-${process.arch}`
}

function resticBinary(): string {
  return join(import.meta.dir, 'vendor', 'restic', platformKey(), 'restic')
}

// ---------------------------------------------------------------------------
// small helpers

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function fail(message: string, code = 'bad_request', status = 400): Response {
  return json({ ok: false, error: { code, message } }, status)
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json()
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function int(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(n) ? n : fallback
}

function absolutePath(value: string): string | null {
  if (!value || value.includes('\0')) return null
  const expanded = value === '~' ? homedir() : value.startsWith('~/') ? join(homedir(), value.slice(2)) : value
  return isAbsolute(expanded) ? resolve(expanded) : null
}

function friendlyError(text: string): string {
  const clean = text.replace(/\r/g, '').trim()
  if (/wrong password|no key found/i.test(clean)) return '仓库密码不正确，请重新输入，或检查凭据管理中保存的密码。'
  if (/unable to open config file|is there a repository at|does not exist/i.test(clean)) {
    return '该目录不是可用的 restic 仓库，或目录不可访问。请检查仓库路径。'
  }
  if (/already locked|repository is already locked/i.test(clean)) return '仓库正被另一个 restic 进程锁定，请稍等几秒后重试。'
  if (/permission denied|operation not permitted/i.test(clean)) return '没有访问权限。请换一个当前用户可读写的目录。'
  if (/no such host|connection refused|unable to connect/i.test(clean)) return '无法连接远端仓库，请检查网络与仓库地址。'
  const fatal = clean.split('\n').find((line) => /fatal:/i.test(line))
  if (fatal) return fatal.replace(/^.*?fatal:\s*/i, '').trim() || 'restic 执行失败'
  const lines = clean.split('\n').filter(Boolean)
  return lines.slice(-3).join(' ').slice(0, 500) || 'restic 执行失败'
}

// ---------------------------------------------------------------------------
// running restic

interface RunResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

interface RunOptions {
  password?: string
  timeoutMs?: number
  progressFps?: number
  onLine?: (line: string) => void
}

function spawnRestic(args: string[], options: RunOptions): Promise<RunResult> {
  const binary = resticBinary()
  if (!existsSync(binary)) {
    return Promise.resolve({
      code: -1,
      stdout: '',
      stderr: `找不到随包 restic 二进制（${platformKey()}）。请运行 bun scripts/fetch-tools.mjs，或在支持该平台的机器上重新构建。`,
      timedOut: false,
    })
  }
  return new Promise((resolvePromise) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      RESTIC_CACHE_DIR: cacheDir,
      RESTIC_PASSWORD: options.password ?? process.env.RESTIC_PASSWORD,
    }
    if (options.progressFps) env.RESTIC_PROGRESS_FPS = String(options.progressFps)
    let child
    try {
      child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error), timedOut: false })
      return
    }
    let stdout = ''
    let stderr = ''
    let pending = ''
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | null = null
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, options.timeoutMs)
    }
    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stdout += text
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000)
      if (options.onLine) {
        pending += text
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          if (line.trim()) options.onLine(line)
        }
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000)
    })
    const done = (code: number) => {
      if (timer) clearTimeout(timer)
      if (options.onLine && pending.trim()) options.onLine(pending)
      resolvePromise({ code, stdout, stderr, timedOut })
    }
    child.on('error', (error) => {
      stderr += String(error)
      done(-1)
    })
    child.on('close', (code) => done(code ?? -1))
  })
}

async function runRestic(args: string[], options: RunOptions = {}): Promise<RunResult> {
  await ensureDirs()
  return spawnRestic(args, options)
}

async function ensureDirs(): Promise<void> {
  await mkdir(appData, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
}

// ---------------------------------------------------------------------------
// repository registry

interface Schedule {
  enabled: boolean
  frequency: 'daily' | 'weekly'
  time: string
  source: string
  remindDays: number
}

interface RepoRecord {
  id: string
  path: string
  label: string
  repoId: string
  createdAt: string
  lastBackupAt: string | null
  lastSnapshotId: string | null
  lastBackupStatus: 'success' | 'failed' | null
  lastBackupError: string | null
  lastSource: string | null
  credentialRef: string | null
  schedule: Schedule | null
}

type Registry = { repos: RepoRecord[] }

let registryLock: Promise<unknown> = Promise.resolve()

function withRegistry<T>(fn: () => Promise<T>): Promise<T> {
  const run = registryLock.then(fn, fn)
  registryLock = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function loadRegistry(): Promise<Registry> {
  await ensureDirs()
  if (!existsSync(registryFile)) return { repos: [] }
  try {
    const parsed = JSON.parse(await readFile(registryFile, 'utf8')) as Registry
    return Array.isArray(parsed?.repos) ? parsed : { repos: [] }
  } catch {
    return { repos: [] }
  }
}

async function saveRegistry(registry: Registry): Promise<void> {
  await ensureDirs()
  await writeFile(registryFile, JSON.stringify(registry, null, 2) + '\n', 'utf8')
}

function repoSlug(path: string): string {
  return 'repo-' + createHash('sha256').update(path).digest('hex').slice(0, 10)
}

function findRepo(registry: Registry, key: string): RepoRecord | undefined {
  return registry.repos.find((repo) => repo.id === key || repo.path === key)
}

// ---------------------------------------------------------------------------
// jobs

interface JobProgress {
  percentDone: number | null
  filesDone: number | null
  totalFiles: number | null
  bytesDone: number | null
  totalBytes: number | null
  currentFile: string | null
  secondsElapsed: number | null
}

interface JobRecord {
  id: string
  kind: 'backup' | 'check'
  repoId: string
  repoPath: string
  state: 'running' | 'succeeded' | 'failed'
  startedAt: string
  endedAt: string | null
  progress: JobProgress
  logs: string[]
  result: Record<string, unknown> | null
  error: string | null
  warning: string | null
}

const jobs = new Map<string, JobRecord>()
let jobsLoaded = false
let jobsLock: Promise<unknown> = Promise.resolve()

function newProgress(): JobProgress {
  return { percentDone: null, filesDone: null, totalFiles: null, bytesDone: null, totalBytes: null, currentFile: null, secondsElapsed: null }
}

async function loadJobs(): Promise<void> {
  if (jobsLoaded) return
  jobsLoaded = true
  await ensureDirs()
  if (!existsSync(jobsFile)) return
  try {
    const parsed = JSON.parse(await readFile(jobsFile, 'utf8')) as { jobs?: JobRecord[] }
    for (const job of parsed.jobs ?? []) {
      if (job?.id && !jobs.has(job.id)) jobs.set(job.id, job)
    }
  } catch {
    // a damaged history file must not stop the app
  }
}

function persistJobs(): void {
  jobsLock = jobsLock.then(async () => {
    const finished = [...jobs.values()]
      .filter((job) => job.state !== 'running')
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
      .slice(0, 40)
    await writeFile(jobsFile, JSON.stringify({ jobs: finished }, null, 2) + '\n', 'utf8').catch(() => undefined)
  })
}

function createJob(kind: JobRecord['kind'], repo: RepoRecord): JobRecord {
  const job: JobRecord = {
    id: `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
    kind,
    repoId: repo.id,
    repoPath: repo.path,
    state: 'running',
    startedAt: new Date().toISOString(),
    endedAt: null,
    progress: newProgress(),
    logs: [],
    result: null,
    error: null,
    warning: null,
  }
  jobs.set(job.id, job)
  return job
}

function logLine(job: JobRecord, line: string): void {
  const text = line.trim()
  if (!text) return
  job.logs.push(text.length > 500 ? text.slice(0, 500) + '…' : text)
  if (job.logs.length > 120) job.logs.splice(0, job.logs.length - 120)
}

function finishJob(job: JobRecord, state: 'succeeded' | 'failed', error: string | null = null): void {
  if (job.state !== 'running') return
  job.state = state
  job.endedAt = new Date().toISOString()
  job.error = error
  if (state === 'failed') logLine(job, `失败：${error ?? '未知错误'}`)
  persistJobs()
}

// ---------------------------------------------------------------------------
// shapes sent to the page

function snapshotView(snap: Record<string, unknown>): Record<string, unknown> {
  const id = String(snap.id ?? '')
  const summary = (snap.summary ?? null) as Record<string, unknown> | null
  return {
    id,
    shortId: String(snap.short_id ?? id.slice(0, 8)),
    time: snap.time ?? null,
    hostname: snap.hostname ?? '',
    username: snap.username ?? '',
    tags: Array.isArray(snap.tags) ? snap.tags : [],
    paths: Array.isArray(snap.paths) ? snap.paths : [],
    summary: summary
      ? {
          totalFilesProcessed: summary.total_files_processed ?? null,
          totalBytesProcessed: summary.total_bytes_processed ?? null,
          filesNew: summary.files_new ?? null,
          dataAdded: summary.data_added ?? null,
          backupStart: summary.backup_start ?? null,
          backupEnd: summary.backup_end ?? null,
        }
      : null,
    programVersion: snap.program_version ?? null,
  }
}

function parseLines(stdout: string): unknown[] {
  const values: unknown[] = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      values.push(JSON.parse(trimmed))
    } catch {
      // restic occasionally writes a plain line; ignore it here
    }
  }
  return values
}

// ---------------------------------------------------------------------------
// API handlers

async function handleHealth(): Promise<Response> {
  const binary = resticBinary()
  if (!existsSync(binary)) {
    return json({
      ok: false,
      error: {
        code: 'missing_binary',
        message: `找不到随包 restic（${platformKey()}）。请运行 bun scripts/fetch-tools.mjs 获取，或重新构建应用。`,
      },
      platform: platformKey(),
    })
  }
  const result = await runRestic(['version', '--json'], { timeoutMs: 15_000 })
  if (result.code !== 0) {
    return json({ ok: false, error: { code: 'restic_failed', message: friendlyError(result.stderr || result.stdout) }, platform: platformKey() })
  }
  let version = 'unknown'
  try {
    version = String((JSON.parse(result.stdout) as { version?: string }).version ?? 'unknown')
  } catch {
    // keep "unknown"
  }
  return json({
    ok: true,
    restic: { version, platform: platformKey(), path: binary },
    dataDir: appData,
    home: homedir(),
  })
}

async function handleListRepos(): Promise<Response> {
  const registry = await loadRegistry()
  return json({ ok: true, repos: registry.repos })
}

async function handleInitRepo(body: Record<string, unknown>): Promise<Response> {
  const rawPath = str(body.path)
  const path = absolutePath(rawPath)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!path) return fail('请选择要初始化的目录（需要绝对路径）。')
  if (!password) return fail('仓库密码不能为空。')
  if (password.length < 6) return fail('仓库密码至少 6 个字符，避免使用弱密码。')

  try {
    await mkdir(path, { recursive: true })
    const entries = await readdir(path)
    if (entries.length > 0) {
      return fail(`目录不为空：${path}。请选择一个空目录，例如新建一个文件夹。`, 'not_empty', 409)
    }
  } catch (error) {
    return fail(`无法访问目录 ${path}：${(error as Error).message}。请选择一个当前用户可读写的空目录。`)
  }

  const result = await runRestic(['-r', path, 'init', '--json'], { password, timeoutMs: 120_000 })
  if (result.code !== 0) {
    return json({ ok: false, error: { code: 'init_failed', message: friendlyError(result.stderr || result.stdout) } }, 400)
  }
  let repoId = ''
  for (const line of parseLines(result.stdout)) {
    const value = line as { message_type?: string; id?: string }
    if (value.message_type === 'initialized' && value.id) repoId = value.id
  }
  if (!repoId) {
    const config = await runRestic(['-r', path, 'cat', 'config'], { password, timeoutMs: 30_000 })
    try {
      repoId = String((JSON.parse(config.stdout) as { id?: string }).id ?? '')
    } catch {
      repoId = ''
    }
  }

  const canonical = await realpath(path).catch(() => path)
  const record = await withRegistry(async () => {
    const registry = await loadRegistry()
    const existing = registry.repos.find((repo) => repo.path === canonical)
    if (existing) {
      existing.repoId = repoId || existing.repoId
      await saveRegistry(registry)
      return existing
    }
    const record: RepoRecord = {
      id: repoSlug(canonical),
      path: canonical,
      label: str(body.label) || basename(canonical) || canonical,
      repoId,
      createdAt: new Date().toISOString(),
      lastBackupAt: null,
      lastSnapshotId: null,
      lastBackupStatus: null,
      lastBackupError: null,
      lastSource: null,
      credentialRef: str(body.credentialRef) || null,
      schedule: null,
    }
    registry.repos.push(record)
    await saveRegistry(registry)
    return record
  })

  return json({ ok: true, repo: record, repoId })
}

async function handleGetRepo(id: string): Promise<Response> {
  const registry = await loadRegistry()
  const repo = findRepo(registry, id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  return json({ ok: true, repo })
}

async function handlePatchRepo(id: string, body: Record<string, unknown>): Promise<Response> {
  const updated = await withRegistry(async () => {
    const registry = await loadRegistry()
    const repo = findRepo(registry, id)
    if (!repo) return null
    if (typeof body.label === 'string' && body.label.trim()) repo.label = body.label.trim()
    if (typeof body.credentialRef === 'string') repo.credentialRef = body.credentialRef.trim() || null
    if (body.schedule === null) repo.schedule = null
    if (body.schedule && typeof body.schedule === 'object') {
      const input = body.schedule as Record<string, unknown>
      const frequency = input.frequency === 'weekly' ? 'weekly' : 'daily'
      const time = /^\d{2}:\d{2}$/.test(str(input.time)) ? str(input.time) : '09:00'
      const source = absolutePath(str(input.source)) ?? ''
      const remindDays = Math.min(365, Math.max(1, int(input.remindDays, 7)))
      repo.schedule = { enabled: Boolean(input.enabled), frequency, time, source, remindDays }
    }
    await saveRegistry(registry)
    return repo
  })
  if (!updated) return fail('找不到这个仓库。', 'not_found', 404)
  return json({ ok: true, repo: updated })
}

async function handleDeleteRepo(id: string): Promise<Response> {
  const removed = await withRegistry(async () => {
    const registry = await loadRegistry()
    const index = registry.repos.findIndex((repo) => repo.id === id || repo.path === id)
    if (index === -1) return false
    registry.repos.splice(index, 1)
    await saveRegistry(registry)
    return true
  })
  if (!removed) return fail('找不到这个仓库。', 'not_found', 404)
  return json({ ok: true, removed: true })
}

async function resolveRepo(key: string): Promise<RepoRecord | null> {
  if (!key) return null
  const registry = await loadRegistry()
  return findRepo(registry, key) ?? null
}

async function handleSnapshots(id: string, body: Record<string, unknown>): Promise<Response> {
  const repo = await resolveRepo(id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password) return fail('需要仓库密码。请先在应用内解锁这个仓库。', 'password_required')
  const result = await runRestic(['-r', repo.path, 'snapshots', '--json'], { password, timeoutMs: 120_000 })
  if (result.code !== 0) return fail(friendlyError(result.stderr || result.stdout), 'snapshots_failed')
  const parsed = parseLines(result.stdout)
  const rawList = parsed.length === 1 && Array.isArray(parsed[0]) ? (parsed[0] as Record<string, unknown>[]) : (parsed as Record<string, unknown>[])
  const snaps = rawList.map((value) => snapshotView(value))
  snaps.sort((a, b) => String(b.time ?? '').localeCompare(String(a.time ?? '')))
  return json({ ok: true, snapshots: snaps })
}

async function handleLs(id: string, body: Record<string, unknown>): Promise<Response> {
  const repo = await resolveRepo(id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password) return fail('需要仓库密码。请先在应用内解锁这个仓库。', 'password_required')
  const snapshot = str(body.snapshot)
  if (!snapshot) return fail('请选择一个快照。')
  const path = str(body.path)
  const args = ['-r', repo.path, 'ls', snapshot, '--json']
  if (path) args.push(path)
  const result = await runRestic(args, { password, timeoutMs: 180_000 })
  if (result.code !== 0) return fail(friendlyError(result.stderr || result.stdout), 'ls_failed')

  let snapshotMeta: Record<string, unknown> | null = null
  const nodes: Record<string, unknown>[] = []
  for (const line of parseLines(result.stdout)) {
    const value = line as Record<string, unknown>
    if (value.message_type === 'snapshot') snapshotMeta = value
    else if (value.message_type === 'node') nodes.push(value)
  }
  const target = path ? path.replace(/\/+$/, '') || '/' : null
  const entries = target
    ? nodes.filter((node) => {
        const nodePath = String(node.path ?? '')
        return nodePath !== target && dirname(nodePath) === target
      })
    : []
  entries.sort((a, b) => {
    const dirA = a.type === 'dir' ? 0 : 1
    const dirB = b.type === 'dir' ? 0 : 1
    if (dirA !== dirB) return dirA - dirB
    return String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh-CN')
  })
  return json({
    ok: true,
    snapshot: snapshotMeta ? snapshotView(snapshotMeta) : null,
    path: target,
    entries: entries.map((node) => ({
      name: node.name ?? '',
      type: node.type ?? 'file',
      path: node.path ?? '',
      size: node.size ?? null,
      mtime: node.mtime ?? null,
      permissions: node.permissions ?? null,
    })),
  })
}

async function handleRestore(id: string, body: Record<string, unknown>): Promise<Response> {
  const repo = await resolveRepo(id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password) return fail('需要仓库密码。请先在应用内解锁这个仓库。', 'password_required')
  const snapshot = str(body.snapshot)
  const file = str(body.file)
  const target = absolutePath(str(body.target))
  if (!snapshot) return fail('请选择一个快照。')
  if (!file || !file.startsWith('/')) return fail('请选择快照中的一个文件（绝对路径）。')
  if (!target) return fail('请选择恢复目标目录（绝对路径）。')
  try {
    await mkdir(target, { recursive: true })
    const info = await stat(target)
    if (!info.isDirectory()) return fail(`恢复目标不是目录：${target}`)
  } catch (error) {
    return fail(`无法创建或访问恢复目录 ${target}：${(error as Error).message}`)
  }
  const result = await runRestic(
    ['-r', repo.path, 'restore', snapshot, '--include', file, '--target', target, '--json'],
    { password, timeoutMs: 600_000 },
  )
  if (result.code !== 0) return fail(friendlyError(result.stderr || result.stdout), 'restore_failed')
  let summary: Record<string, unknown> | null = null
  for (const line of parseLines(result.stdout)) {
    const value = line as Record<string, unknown>
    if (value.message_type === 'summary') summary = value
  }
  const restoredPath = join(target, file)
  let bytes = 0
  try {
    bytes = (await stat(restoredPath)).size
  } catch {
    bytes = Number(summary?.bytes_restored ?? 0)
  }
  return json({
    ok: true,
    restoredPath,
    bytes,
    snapshot,
    file,
    target,
    summary: summary
      ? {
          totalFiles: summary.total_files ?? null,
          filesRestored: summary.files_restored ?? null,
          totalBytes: summary.total_bytes ?? null,
          bytesRestored: summary.bytes_restored ?? null,
        }
      : null,
  })
}

async function handleDiff(id: string, body: Record<string, unknown>): Promise<Response> {
  const repo = await resolveRepo(id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password) return fail('需要仓库密码。请先在应用内解锁这个仓库。', 'password_required')
  const from = str(body.from)
  const to = str(body.to)
  if (!from || !to) return fail('请选择要对比的两个快照。')
  if (from === to) return fail('请选择两个不同的快照。')
  const result = await runRestic(['-r', repo.path, 'diff', from, to, '--json'], { password, timeoutMs: 600_000 })
  if (result.code !== 0) return fail(friendlyError(result.stderr || result.stdout), 'diff_failed')
  const changes: { path: string; modifier: string }[] = []
  let statistics: Record<string, unknown> | null = null
  for (const line of parseLines(result.stdout)) {
    const value = line as Record<string, unknown>
    if (value.message_type === 'change') {
      changes.push({ path: String(value.path ?? ''), modifier: String(value.modifier ?? '?') })
    } else if (value.message_type === 'statistics') {
      statistics = value
    }
  }
  const count = (modifier: string) => changes.filter((change) => change.modifier === modifier).length
  return json({
    ok: true,
    from,
    to,
    changes,
    counts: { added: count('+'), removed: count('-'), modified: count('M'), typeChanged: count('T'), unchanged: count('U') },
    statistics,
  })
}

function forgetSnapshots(groups: unknown[]): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = []
  const seen = new Set<string>()
  for (const groupValue of groups) {
    const group = groupValue as Record<string, unknown>
    const reasons = Array.isArray(group.reasons) ? (group.reasons as Record<string, unknown>[]) : []
    const remove = Array.isArray(group.remove) ? (group.remove as Record<string, unknown>[]) : []
    for (const snap of remove) {
      const id = String(snap.id ?? '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      const reason = reasons.find((entry) => String((entry.snapshot as Record<string, unknown> | undefined)?.id ?? '') === id)
      const matches = Array.isArray(reason?.matches) && reason.matches.length ? reason.matches : ['超出保留策略']
      result.push({
        ...snapshotView(snap),
        matches,
      })
    }
  }
  return result
}

function forgetKept(groups: unknown[]): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = []
  const seen = new Set<string>()
  for (const groupValue of groups) {
    const group = groupValue as Record<string, unknown>
    const keep = Array.isArray(group.keep) ? (group.keep as Record<string, unknown>[]) : []
    for (const snap of keep) {
      const id = String(snap.id ?? '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      result.push(snapshotView(snap))
    }
  }
  return result
}

function validateKeep(body: Record<string, unknown>): { daily: number; weekly: number; monthly: number } | null {
  const daily = int(body.keepDaily, -1)
  const weekly = int(body.keepWeekly, -1)
  const monthly = int(body.keepMonthly, -1)
  if (daily < 0 || weekly < 0 || monthly < 0) return null
  if (daily === 0 && weekly === 0 && monthly === 0) return null
  if (daily > 3650 || weekly > 520 || monthly > 120) return null
  return { daily, weekly, monthly }
}

function forgetArgs(repo: RepoRecord, keep: { daily: number; weekly: number; monthly: number }, dryRun: boolean): string[] {
  const args = [
    '-r', repo.path, 'forget',
    '--keep-daily', String(keep.daily),
    '--keep-weekly', String(keep.weekly),
    '--keep-monthly', String(keep.monthly),
    '--json',
  ]
  if (dryRun) args.push('--dry-run')
  return args
}

async function handleForgetPreview(id: string, body: Record<string, unknown>): Promise<Response> {
  const repo = await resolveRepo(id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password) return fail('需要仓库密码。请先在应用内解锁这个仓库。', 'password_required')
  const keep = validateKeep(body)
  if (!keep) return fail('保留策略无效：至少保留一个每日/每周/每月快照，且数值不能过大。')
  const result = await runRestic(forgetArgs(repo, keep, true), { password, timeoutMs: 120_000 })
  if (result.code !== 0) return fail(friendlyError(result.stderr || result.stdout), 'forget_failed')
  let groups: unknown[] = []
  const parsed = parseLines(result.stdout)
  if (Array.isArray(parsed[0])) groups = parsed[0] as unknown[]
  else if (parsed[0] && typeof parsed[0] === 'object' && 'keep' in (parsed[0] as object)) groups = parsed
  return json({
    ok: true,
    dryRun: true,
    keep,
    keepSnapshots: forgetKept(groups),
    removeSnapshots: forgetSnapshots(groups),
    raw: result.stdout.slice(0, 2000),
  })
}

async function handleForget(id: string, body: Record<string, unknown>): Promise<Response> {
  const repo = await resolveRepo(id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  if (body.confirm !== true) return fail('执行删除前需要确认。请先预演，然后在确认对话框中确认。', 'confirm_required')
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password) return fail('需要仓库密码。请先在应用内解锁这个仓库。', 'password_required')
  const keep = validateKeep(body)
  if (!keep) return fail('保留策略无效：至少保留一个每日/每周/每月快照，且数值不能过大。')
  const result = await runRestic(forgetArgs(repo, keep, false), { password, timeoutMs: 300_000 })
  if (result.code !== 0) return fail(friendlyError(result.stderr || result.stdout), 'forget_failed')
  let groups: unknown[] = []
  const parsed = parseLines(result.stdout)
  if (Array.isArray(parsed[0])) groups = parsed[0] as unknown[]
  else if (parsed[0] && typeof parsed[0] === 'object' && 'keep' in (parsed[0] as object)) groups = parsed
  return json({
    ok: true,
    dryRun: false,
    keep,
    keepSnapshots: forgetKept(groups),
    removedSnapshots: forgetSnapshots(groups),
    output: result.stdout.split('\n').filter(Boolean).slice(-20),
  })
}

function jobView(job: JobRecord): JobRecord {
  return job
}

async function handleListJobs(repoKey: string | null): Promise<Response> {
  await loadJobs()
  let list = [...jobs.values()]
  if (repoKey) list = list.filter((job) => job.repoId === repoKey || job.repoPath === repoKey)
  list.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
  return json({ ok: true, jobs: list.slice(0, 40).map(jobView) })
}

async function handleGetJob(id: string): Promise<Response> {
  await loadJobs()
  const job = jobs.get(id)
  if (!job) return fail('找不到这个任务。', 'not_found', 404)
  return json({ ok: true, job: jobView(job) })
}

async function updateRepoAfterBackup(repoId: string, patch: Partial<RepoRecord>): Promise<void> {
  await withRegistry(async () => {
    const registry = await loadRegistry()
    const repo = registry.repos.find((entry) => entry.id === repoId)
    if (!repo) return
    Object.assign(repo, patch)
    await saveRegistry(registry)
  })
}

async function handleBackup(id: string, body: Record<string, unknown>): Promise<Response> {
  const repo = await resolveRepo(id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password) return fail('需要仓库密码。请先在应用内解锁这个仓库。', 'password_required')
  const source = absolutePath(str(body.source))
  if (!source) return fail('请选择要备份的源目录（绝对路径）。')
  try {
    const info = await stat(source)
    if (!info.isDirectory()) return fail(`源路径不是目录：${source}`)
    await access(source, fsConstants.R_OK)
  } catch (error) {
    return fail(`无法读取源目录 ${source}：${(error as Error).message}。请检查路径和权限。`)
  }
  const tags = Array.isArray(body.tags)
    ? body.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 20)
    : str(body.tags).split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 20)
  const job = createJob('backup', repo)
  job.logs.push(`开始备份 ${source} → ${repo.path}${tags.length ? `（标签：${tags.join(', ')}）` : ''}`)
  updateRepoAfterBackup(repo.id, { lastSource: source }).catch(() => undefined)

  const args = ['-r', repo.path, 'backup', source, '--json']
  for (const tag of tags) args.push('--tag', tag)
  let summary: Record<string, unknown> | null = null
  let errorLines: string[] = []

  spawnRestic(args, {
    password,
    progressFps: 10,
    onLine: (line) => {
      let value: Record<string, unknown>
      try {
        value = JSON.parse(line) as Record<string, unknown>
      } catch {
        logLine(job, line)
        return
      }
      if (value.message_type === 'status') {
        job.progress.percentDone = typeof value.percent_done === 'number' ? value.percent_done : job.progress.percentDone
        job.progress.filesDone = typeof value.files_done === 'number' ? value.files_done : job.progress.filesDone
        job.progress.totalFiles = typeof value.total_files === 'number' ? value.total_files : job.progress.totalFiles
        job.progress.bytesDone = typeof value.bytes_done === 'number' ? value.bytes_done : job.progress.bytesDone
        job.progress.totalBytes = typeof value.total_bytes === 'number' ? value.total_bytes : job.progress.totalBytes
        job.progress.secondsElapsed = typeof value.seconds_elapsed === 'number' ? value.seconds_elapsed : job.progress.secondsElapsed
        const current = Array.isArray(value.current_files) ? value.current_files : []
        job.progress.currentFile = current.length ? String(current[current.length - 1]) : job.progress.currentFile
      } else if (value.message_type === 'summary') {
        summary = value
      } else if (value.message_type === 'error') {
        const message = String((value.error as Record<string, unknown> | undefined)?.message ?? value.message ?? '')
        if (message) errorLines.push(message)
        logLine(job, message ? `错误：${message}` : line)
      } else if (value.message_type === 'verbose_status' || value.message_type === 'exit_error') {
        logLine(job, String(value.message ?? line))
      }
    },
  })
    .then(async (result) => {
      if (summary) {
        const snapshotId = String(summary.snapshot_id ?? '')
        const totalFiles = summary.total_files_processed ?? null
        const totalBytes = summary.total_bytes_processed ?? null
        job.progress.percentDone = 1
        job.progress.filesDone = typeof totalFiles === 'number' ? totalFiles : job.progress.filesDone
        job.progress.totalFiles = typeof totalFiles === 'number' ? totalFiles : job.progress.totalFiles
        job.progress.bytesDone = typeof totalBytes === 'number' ? totalBytes : job.progress.bytesDone
        job.progress.totalBytes = typeof totalBytes === 'number' ? totalBytes : job.progress.totalBytes
        job.result = {
          snapshotId,
          shortId: snapshotId.slice(0, 8),
          totalFilesProcessed: totalFiles,
          totalBytesProcessed: totalBytes,
          dataAdded: summary.data_added ?? null,
          durationSeconds: summary.total_duration ?? null,
          backupStart: summary.backup_start ?? null,
          backupEnd: summary.backup_end ?? null,
        }
        logLine(job, `备份完成：快照 ${snapshotId.slice(0, 8)}，${totalFiles ?? '?'} 个文件，${totalBytes ?? '?'} 字节`)
      }
      if (result.timedOut) {
        finishJob(job, 'failed', '备份超时，已停止。请检查源目录是否过大或磁盘是否可用。')
        await updateRepoAfterBackup(repo.id, { lastBackupStatus: 'failed', lastBackupError: '备份超时' })
        return
      }
      if (result.code === 0 || result.code === 3) {
        const warning = result.code === 3 ? '部分文件无法读取，快照已创建但可能不完整。' : null
        if (warning) {
          job.warning = warning
          logLine(job, warning)
        }
        if (!summary) job.result = { snapshotId: null, note: 'restic 未返回 summary' }
        finishJob(job, 'succeeded')
        await updateRepoAfterBackup(repo.id, {
          lastBackupAt: String(summary?.backup_end ?? new Date().toISOString()),
          lastSnapshotId: String(summary?.snapshot_id ?? '') || null,
          lastBackupStatus: 'success',
          lastBackupError: null,
          lastSource: source,
        })
      } else {
        const message = errorLines[0] || friendlyError(result.stderr || result.stdout)
        finishJob(job, 'failed', message)
        await updateRepoAfterBackup(repo.id, { lastBackupStatus: 'failed', lastBackupError: message })
      }
    })
    .catch(async (error) => {
      finishJob(job, 'failed', String((error as Error).message ?? error))
      await updateRepoAfterBackup(repo.id, { lastBackupStatus: 'failed', lastBackupError: String((error as Error).message ?? error) })
    })

  return json({ ok: true, jobId: job.id, job: jobView(job) })
}

async function handleCheck(id: string, body: Record<string, unknown>): Promise<Response> {
  const repo = await resolveRepo(id)
  if (!repo) return fail('找不到这个仓库。', 'not_found', 404)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!password) return fail('需要仓库密码。请先在应用内解锁这个仓库。', 'password_required')
  const subset = /^\d{1,3}%$/.test(str(body.subset)) ? str(body.subset) : '5%'
  const job = createJob('check', repo)
  job.logs.push(`开始完整性检查（读取 ${subset} 数据包）`)
  const args = ['-r', repo.path, 'check', `--read-data-subset=${subset}`]

  spawnRestic(args, {
    password,
    onLine: (line) => {
      logLine(job, line)
      const match = line.match(/(\d+(?:\.\d+)?)\s*%/)
      if (match) {
        const percent = Number.parseFloat(match[1])
        if (Number.isFinite(percent)) job.progress.percentDone = Math.max(job.progress.percentDone ?? 0, percent / 100)
        if (percent >= 100) job.progress.percentDone = 1
      }
    },
  })
    .then((result) => {
      const output = (result.stdout + '\n' + result.stderr).trim()
      const ok = result.code === 0 && /no errors were found/i.test(output)
      if (ok) {
        job.progress.percentDone = 1
        job.result = { ok: true, summary: '未发现错误（no errors were found）', subset }
        finishJob(job, 'succeeded')
      } else {
        const message = friendlyError(result.stderr || result.stdout) || '完整性检查未通过'
        job.result = { ok: false, summary: message, subset }
        finishJob(job, 'failed', message)
      }
    })
    .catch((error) => {
      finishJob(job, 'failed', String((error as Error).message ?? error))
    })

  return json({ ok: true, jobId: job.id, job: jobView(job) })
}

async function handleBrowse(body: Record<string, unknown>): Promise<Response> {
  const requested = str(body.path)
  const path = requested ? absolutePath(requested) : homedir()
  if (!path) return fail('请输入绝对路径。')
  let info
  try {
    info = await stat(path)
  } catch {
    return fail(`目录不存在：${path}`)
  }
  if (!info.isDirectory()) return fail(`这不是目录：${path}`)
  let writable = true
  try {
    await access(path, fsConstants.W_OK)
  } catch {
    writable = false
  }
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch (error) {
    return fail(`无法读取目录 ${path}：${(error as Error).message}`)
  }
  const dirs: { name: string; path: string }[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    let isDir = entry.isDirectory()
    if (!isDir && entry.isSymbolicLink()) {
      isDir = await stat(join(path, entry.name)).then((value) => value.isDirectory()).catch(() => false)
    }
    if (isDir) dirs.push({ name: entry.name, path: join(path, entry.name) })
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return json({
    ok: true,
    path,
    parent: path === dirname(path) ? null : dirname(path),
    dirs,
    writable,
    home: homedir(),
    separator: '/',
  })
}

// ---------------------------------------------------------------------------
// router

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] !== 'api') return new Response('not found', { status: 404 })
    try {
      if (parts[1] === 'health') return await handleHealth()

      if (parts[1] === 'browse' && request.method === 'POST') {
        return await handleBrowse(await readBody(request))
      }
      if (parts[1] === 'jobs') {
        if (parts.length === 2) return await handleListJobs(url.searchParams.get('repo'))
        if (parts.length === 3) return await handleGetJob(parts[2])
      }
      if (parts[1] === 'repos') {
        if (parts.length === 2 && request.method === 'GET') return await handleListRepos()
        if (parts.length === 3 && parts[2] === 'init' && request.method === 'POST') {
          return await handleInitRepo(await readBody(request))
        }
        const id = parts[2]
        if (parts.length === 3) {
          if (request.method === 'GET') return await handleGetRepo(id)
          if (request.method === 'PATCH') return await handlePatchRepo(id, await readBody(request))
          if (request.method === 'DELETE') return await handleDeleteRepo(id)
        }
        if (parts.length === 4 && request.method === 'POST') {
          const body = await readBody(request)
          switch (parts[3]) {
            case 'snapshots':
              return await handleSnapshots(id, body)
            case 'ls':
              return await handleLs(id, body)
            case 'restore':
              return await handleRestore(id, body)
            case 'diff':
              return await handleDiff(id, body)
            case 'forget-preview':
              return await handleForgetPreview(id, body)
            case 'forget':
              return await handleForget(id, body)
            case 'backup':
              return await handleBackup(id, body)
            case 'check':
              return await handleCheck(id, body)
          }
        }
      }
      return fail('接口不存在。', 'not_found', 404)
    } catch (error) {
      return fail(`后端错误：${(error as Error).message}`, 'internal', 500)
    }
  },
}
