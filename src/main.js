// Restic 备份 — page controller for the Dopame OS app.
import { api } from './api.js'
import { formatBytes, formatTime, formatDuration, daysSince, percent } from './format.js'
import {
  listCredentials,
  saveCredential,
  deleteCredential,
  getCredential,
  setSessionPassword,
  passwordForRepo,
  passwordSource,
} from './credentials.js'
import { registerActions } from './actions.js'

// ---------------------------------------------------------------------------
// state

const state = {
  health: null,
  repos: [],
  activeRepoId: localStorage.getItem('restic.activeRepo') || null,
  view: 'backup',
  passwordInfo: new Map(),
  snapshots: [],
  snapshotsRepoId: null,
  snapshotsLoading: false,
  snapshotsLoaded: false,
  snapshotsError: null,
  snapshotsRequest: 0,
  selectedSnapshot: null,
  tree: null,
  treeRequest: 0,
  jobs: [],
  watchedJobId: null,
  checkJobId: null,
  compare: { from: '', to: '', result: null, error: null, loading: false },
  retention: { daily: 7, weekly: 4, monthly: 6, preview: null, error: null, loading: false },
  check: { subset: '5%', error: null, loading: false },
  restore: { file: '', target: '' },
  lastRestoreTarget: '',
  backupSource: '',
  backupTags: '',
  scheduleDraft: null,
  picker: { targetId: null, data: null, error: null, loading: false },
  flash: null,
  flashTimer: null,
  jobPollBusy: false,
  scheduleBusy: false,
  scheduleIssue: null,
}

const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

function setFlash(kind, text) {
  state.flash = { kind, text }
  if (state.flashTimer) clearTimeout(state.flashTimer)
  state.flashTimer = setTimeout(() => {
    state.flash = null
    renderMain()
  }, 8000)
}

function activeRepo() {
  return state.repos.find((repo) => repo.id === state.activeRepoId) ?? null
}

function repoPasswordKnown(repo) {
  return Boolean(repo && state.passwordInfo.get(repo.id))
}

function runningJobFor(repoId) {
  return state.jobs.find((job) => job.state === 'running' && (!repoId || job.repoId === repoId)) ?? null
}

function watchedJob() {
  if (!state.watchedJobId) return null
  return state.jobs.find((job) => job.id === state.watchedJobId) ?? null
}

function checkJob() {
  if (!state.checkJobId) return null
  return state.jobs.find((job) => job.id === state.checkJobId) ?? null
}

// ---------------------------------------------------------------------------
// data loading

async function loadHealth() {
  try {
    state.health = await api('/api/health')
  } catch (error) {
    state.health = { ok: false, error: { message: error.message } }
  }
}

async function refreshPasswordInfo() {
  state.passwordInfo.clear()
  for (const repo of state.repos) {
    state.passwordInfo.set(repo.id, await passwordSource(repo))
  }
}

async function loadRepos({ select = null } = {}) {
  const result = await api('/api/repos')
  state.repos = result.repos
  if (select) state.activeRepoId = select
  if (!state.repos.some((repo) => repo.id === state.activeRepoId)) {
    state.activeRepoId = state.repos[0]?.id ?? null
  }
  if (state.activeRepoId) localStorage.setItem('restic.activeRepo', state.activeRepoId)
  else localStorage.removeItem('restic.activeRepo')
  await refreshPasswordInfo()
  const repo = activeRepo()
  if (repo && passwordForRepo(repo)) state.passwordInfo.set(repo.id, await passwordSource(repo))
  renderSidebar()
}

async function loadJobs() {
  try {
    const result = await api('/api/jobs')
    state.jobs = result.jobs
  } catch {
    // the job list is not critical for the rest of the UI
  }
}

async function loadSnapshots({ force = false } = {}) {
  const repo = activeRepo()
  if (!repo) return
  if (!force && state.snapshotsLoaded && state.snapshotsRepoId === repo.id) return
  if (!repoPasswordKnown(repo)) {
    state.snapshots = []
    state.snapshotsError = null
    state.snapshotsLoaded = false
    state.snapshotsRepoId = repo.id
    return
  }
  const password = await passwordForRepo(repo)
  if (!password) return
  const requestId = ++state.snapshotsRequest
  state.snapshotsLoading = true
  state.snapshotsError = null
  renderMain()
  try {
    const result = await api(`/api/repos/${repo.id}/snapshots`, { method: 'POST', body: { password } })
    if (requestId !== state.snapshotsRequest) return
    state.snapshots = result.snapshots
    state.snapshotsLoaded = true
    state.snapshotsRepoId = repo.id
    const ids = new Set(state.snapshots.map((snapshot) => snapshot.id))
    if (state.compare.from && !ids.has(state.compare.from)) state.compare.from = ''
    if (state.compare.to && !ids.has(state.compare.to)) state.compare.to = ''
  } catch (error) {
    if (requestId !== state.snapshotsRequest) return
    state.snapshots = []
    state.snapshotsError = error.message
    state.snapshotsLoaded = true
    state.snapshotsRepoId = repo.id
  } finally {
    if (requestId === state.snapshotsRequest) {
      state.snapshotsLoading = false
      renderMain()
    }
  }
}

function resetRepoScopedState() {
  state.snapshots = []
  state.snapshotsLoaded = false
  state.snapshotsRepoId = null
  state.snapshotsError = null
  state.selectedSnapshot = null
  state.tree = null
  state.compare = { from: '', to: '', result: null, error: null, loading: false }
  state.retention = { daily: 7, weekly: 4, monthly: 6, preview: null, error: null, loading: false }
  state.check = { subset: '5%', error: null, loading: false }
  state.checkJobId = null
  state.backupSource = ''
  state.backupTags = ''
  state.scheduleDraft = null
  state.watchedJobId = runningJobFor(state.activeRepoId)?.id ?? null
}

async function selectRepo(repoId) {
  if (state.activeRepoId === repoId) return
  state.activeRepoId = repoId
  localStorage.setItem('restic.activeRepo', repoId)
  resetRepoScopedState()
  renderSidebar()
  renderMain()
  if (state.view === 'snapshots' || state.view === 'compare') loadSnapshots()
}

async function refreshAll(selectRepoId = null) {
  await loadRepos({ select: selectRepoId })
  await loadJobs()
  resetRepoScopedState()
  renderSidebar()
  renderMain()
  return state.repos
}

// ---------------------------------------------------------------------------
// job polling and panels

async function pollJobs() {
  if (state.jobPollBusy) return
  state.jobPollBusy = true
  try {
    const before = new Map(state.jobs.map((job) => [job.id, job.state]))
    const result = await api('/api/jobs')
    state.jobs = result.jobs
    let finished = false
    for (const job of state.jobs) {
      if (before.get(job.id) === 'running' && job.state !== 'running') finished = true
      if (!state.watchedJobId && job.state === 'running' && job.repoId === state.activeRepoId) {
        state.watchedJobId = job.id
      }
      if (!state.checkJobId && job.state === 'running' && job.kind === 'check' && job.repoId === state.activeRepoId) {
        state.checkJobId = job.id
      }
    }
    if (finished) {
      await loadRepos()
      if (state.view === 'snapshots' || state.view === 'compare') loadSnapshots({ force: true })
      if (state.view === 'schedule') renderMain()
      renderSidebar()
      renderMain()
    } else {
      updateJobPanels()
    }
  } catch {
    // polling failures are transient; the next tick tries again
  } finally {
    state.jobPollBusy = false
  }
}

function jobStateLabel(job) {
  if (job.state === 'running') return { text: '进行中', cls: 'warn' }
  if (job.state === 'succeeded') return { text: '成功', cls: 'ok' }
  return { text: '失败', cls: 'danger' }
}

function jobKindLabel(job) {
  return job.kind === 'check' ? '完整性检查' : '备份'
}

function jobPanelHtml(job, prefix, title) {
  const running = job.state === 'running'
  const progress = job.progress ?? {}
  const value = typeof progress.percentDone === 'number' ? Math.max(0, Math.min(1, progress.percentDone)) : 0
  const result = job.result ?? {}
  let resultText = ''
  if (job.state === 'succeeded') {
    if (job.kind === 'backup' && result.snapshotId) {
      resultText = `备份完成，快照 ID：${esc(String(result.snapshotId))}（${esc(String(result.totalFilesProcessed ?? '?'))} 个文件，${formatBytes(result.totalBytesProcessed)}）`
    } else if (job.kind === 'check') {
      resultText = '检查完成：未发现错误。'
    }
  } else if (job.state === 'failed') {
    resultText = job.error || '任务失败。'
  }
  return `
    <section class="panel" id="${prefix}-panel" aria-labelledby="${prefix}-title">
      <h3 id="${prefix}-title">${esc(title)}</h3>
      <div class="progress">
        <div class="progress-track" id="${prefix}-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(value * 100)}" aria-label="${esc(title)}进度"><div class="progress-fill" style="width:${Math.round(value * 100)}%"></div></div>
        <div class="progress-meta">
          <span id="${prefix}-percent">${running ? esc(percent(progress.percentDone)) : running ? '' : job.state === 'succeeded' ? '100%' : ''}</span>
          <span id="${prefix}-files">${progress.filesDone !== null && progress.filesDone !== undefined ? `${esc(String(progress.filesDone))} / ${esc(String(progress.totalFiles ?? '?'))} 个文件` : ''}</span>
          <span id="${prefix}-bytes">${progress.bytesDone !== null && progress.bytesDone !== undefined ? `${formatBytes(progress.bytesDone)} / ${formatBytes(progress.totalBytes)}` : ''}</span>
          <span id="${prefix}-time">${progress.secondsElapsed ? esc(formatDuration(progress.secondsElapsed)) : ''}</span>
        </div>
      </div>
      <p class="muted small mono" id="${prefix}-current">${esc(progress.currentFile ?? '')}</p>
      <p class="notice ${job.state === 'failed' ? 'danger' : job.state === 'succeeded' ? 'ok' : ''}" id="${prefix}-result" role="status">${esc(resultText)}</p>
      ${job.warning ? `<p class="notice warn">${esc(job.warning)}</p>` : ''}
      <details id="${prefix}-details">
        <summary class="small muted">任务日志（${job.logs?.length ?? 0} 行）</summary>
        <pre class="log" id="${prefix}-log" aria-label="任务日志">${esc((job.logs ?? []).join('\n'))}</pre>
      </details>
    </section>`
}

function updateJobPanels() {
  const job = watchedJob()
  const check = checkJob()
  for (const [prefix, current, title] of [
    ['backup-job', job, job ? (job.state === 'running' ? '备份进行中' : job.state === 'succeeded' ? '备份完成' : '备份失败') : ''],
    ['check-job', check, check ? (check.state === 'running' ? '正在检查仓库' : check.state === 'succeeded' ? '检查完成' : '检查失败') : ''],
  ]) {
    if (!current) continue
    const panel = document.getElementById(`${prefix}-panel`)
    if (!panel) continue
    const titleEl = document.getElementById(`${prefix}-title`)
    if (titleEl) titleEl.textContent = title
    const progress = current.progress ?? {}
    const bar = document.getElementById(`${prefix}-progress`)
    if (bar) {
      const value = typeof progress.percentDone === 'number' ? Math.max(0, Math.min(1, progress.percentDone)) : 0
      bar.setAttribute('aria-valuenow', String(Math.round(value * 100)))
      const fill = bar.querySelector('.progress-fill')
      if (fill) fill.style.width = `${Math.round(value * 100)}%`
    }
    const percentEl = document.getElementById(`${prefix}-percent`)
    if (percentEl) percentEl.textContent = current.state === 'running' ? percent(progress.percentDone) : current.state === 'succeeded' ? '100%' : ''
    const filesEl = document.getElementById(`${prefix}-files`)
    if (filesEl) {
      filesEl.textContent =
        progress.filesDone !== null && progress.filesDone !== undefined
          ? `${progress.filesDone} / ${progress.totalFiles ?? '?'} 个文件`
          : ''
    }
    const bytesEl = document.getElementById(`${prefix}-bytes`)
    if (bytesEl) {
      bytesEl.textContent =
        progress.bytesDone !== null && progress.bytesDone !== undefined
          ? `${formatBytes(progress.bytesDone)} / ${formatBytes(progress.totalBytes)}`
          : ''
    }
    const timeEl = document.getElementById(`${prefix}-time`)
    if (timeEl) timeEl.textContent = progress.secondsElapsed ? formatDuration(progress.secondsElapsed) : ''
    const currentEl = document.getElementById(`${prefix}-current`)
    if (currentEl) currentEl.textContent = progress.currentFile ?? ''
    const logEl = document.getElementById(`${prefix}-log`)
    if (logEl) {
      const text = (current.logs ?? []).join('\n')
      if (logEl.textContent !== text) {
        logEl.textContent = text
        const details = document.getElementById(`${prefix}-details`)
        if (details?.open) logEl.scrollTop = logEl.scrollHeight
      }
    }
    const resultEl = document.getElementById(`${prefix}-result`)
    if (resultEl && current.state !== 'running') {
      const result = current.result ?? {}
      let text = ''
      if (current.state === 'succeeded') {
        text =
          current.kind === 'backup' && result.snapshotId
            ? `备份完成，快照 ID：${result.snapshotId}（${result.totalFilesProcessed ?? '?'} 个文件，${formatBytes(result.totalBytesProcessed)}）`
            : current.kind === 'check'
              ? '检查完成：未发现错误。'
              : '任务完成。'
      } else {
        text = current.error || '任务失败。'
      }
      if (resultEl.textContent !== text) resultEl.textContent = text
      resultEl.className = `notice ${current.state === 'failed' ? 'danger' : 'ok'}`
    }
  }
}

// ---------------------------------------------------------------------------
// reminders and scheduling

function overdueRepos() {
  return state.repos.filter((repo) => {
    const remindDays = repo.schedule?.remindDays
    if (!remindDays) return false
    const days = daysSince(repo.lastBackupAt ?? repo.createdAt)
    return days !== null && days >= remindDays
  })
}

function reminderHtml() {
  const overdue = overdueRepos()
  if (!overdue.length) return ''
  const items = overdue
    .map((repo) => {
      const days = daysSince(repo.lastBackupAt ?? repo.createdAt)
      return `<li>仓库「${esc(repo.label)}」已 <strong>${days}</strong> 天未备份（提醒阈值 ${esc(String(repo.schedule.remindDays))} 天）。<button type="button" class="btn small" data-action="go-backup" data-repo="${esc(repo.id)}">去备份</button></li>`
    })
    .join('')
  return `<div class="notice warn" role="alert"><strong>备份提醒</strong><ul class="plain-list">${items}</ul></div>`
}

function dueForSchedule(repo) {
  const schedule = repo.schedule
  if (!schedule?.enabled || !schedule.source) return false
  const interval = schedule.frequency === 'weekly' ? 7 * 86_400_000 : 86_400_000
  const last = repo.lastBackupAt ? new Date(repo.lastBackupAt).getTime() : null
  if (last === null) return true
  if (Date.now() - last < interval) return false
  const [hours, minutes] = schedule.time.split(':').map(Number)
  const now = new Date()
  const scheduledToday = new Date(now)
  scheduledToday.setHours(hours, minutes, 0, 0)
  return now.getTime() >= scheduledToday.getTime()
}

async function startScheduledBackup(repo, { manual = false } = {}) {
  const password = await passwordForRepo(repo)
  if (!password) {
    state.scheduleIssue = `仓库「${repo.label}」没有可用密码，计划备份未执行。请先解锁并记住密码。`
    renderMain()
    return null
  }
  if (!repo.schedule?.source) {
    state.scheduleIssue = `仓库「${repo.label}」的计划缺少源目录。`
    renderMain()
    return null
  }
  if (runningJobFor(repo.id)) {
    state.scheduleIssue = `仓库「${repo.label}」已有任务在运行，跳过本次计划备份。`
    renderMain()
    return null
  }
  try {
    const result = await api(`/api/repos/${repo.id}/backup`, {
      method: 'POST',
      body: { source: repo.schedule.source, tags: ['scheduled'], password },
    })
    state.watchedJobId = result.jobId
    state.scheduleIssue = null
    setFlash('ok', `${manual ? '已手动启动' : '已按计划启动'}仓库「${repo.label}」的备份。`)
    await loadJobs()
    renderMain()
    return result.jobId
  } catch (error) {
    state.scheduleIssue = `计划备份启动失败：${error.message}`
    renderMain()
    return null
  }
}

async function runDueSchedules() {
  if (state.scheduleBusy) return
  state.scheduleBusy = true
  try {
    const due = state.repos.filter((repo) => dueForSchedule(repo))
    for (const repo of due) await startScheduledBackup(repo)
  } finally {
    state.scheduleBusy = false
  }
}

// ---------------------------------------------------------------------------
// sidebar

function renderSidebar() {
  $$('.nav-item').forEach((button) => {
    if (button.dataset.view === state.view) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  })
  const list = $('#repo-list')
  list.innerHTML = state.repos
    .map(
      (repo) => `
      <li>
        <button type="button" data-action="select-repo" data-repo="${esc(repo.id)}" aria-current="${repo.id === state.activeRepoId ? 'true' : 'false'}">
          <span class="repo-name">${esc(repo.label)}</span>
          <span class="repo-path mono">${esc(repo.path)}</span>
        </button>
      </li>`,
    )
    .join('')
  $('#repo-empty').hidden = state.repos.length > 0
  const health = state.health
  const statusEl = $('#engine-status')
  if (!health) statusEl.textContent = '正在检测 restic…'
  else if (health.ok) statusEl.textContent = `restic ${health.restic.version} · ${health.restic.platform}`
  else statusEl.textContent = health.error?.message ?? 'restic 不可用'
}

// ---------------------------------------------------------------------------
// shared view pieces

function unlockPanelHtml(repo, { compact = false } = {}) {
  return `
    <section class="panel" aria-labelledby="unlock-title">
      <h3 id="unlock-title">解锁仓库</h3>
      <p class="muted small">仓库「${esc(repo.label)}」还没有可用密码。输入密码后可执行备份、浏览与恢复；勾选“记住密码”会保存到应用私有存储。</p>
      <form id="form-unlock" data-repo="${esc(repo.id)}">
        <div class="field">
          <label for="unlock-password">仓库密码</label>
          <input id="unlock-password" class="input" type="password" required autocomplete="current-password" />
        </div>
        <label class="checkbox"><input type="checkbox" id="unlock-remember" checked /> 记住密码（保存在应用私有存储）</label>
        <p class="form-error" id="unlock-error" role="alert"></p>
        <div class="btn-row"><button type="submit" class="btn primary">解锁</button>${compact ? '' : '<span class="muted small">密码只通过环境变量传给 restic，不写入日志。</span>'}</div>
      </form>
    </section>`
}

function repoHeaderHtml(repo) {
  const last = repo.lastBackupAt
  const status = repo.lastBackupStatus
  const badge =
    status === 'success'
      ? '<span class="badge ok">上次备份成功</span>'
      : status === 'failed'
        ? '<span class="badge danger">上次备份失败</span>'
        : '<span class="badge">尚未备份</span>'
  return `
    <section class="panel" aria-labelledby="repo-status-title">
      <h3 id="repo-status-title">仓库状态</h3>
      <dl class="kv">
        <dt>仓库</dt><dd>${esc(repo.label)}</dd>
        <dt>路径</dt><dd class="mono">${esc(repo.path)}</dd>
        <dt>仓库 ID</dt><dd class="mono">${esc(repo.repoId || '—')}</dd>
        <dt>最近备份</dt><dd>${esc(formatTime(last))} ${badge}</dd>
        <dt>最近快照</dt><dd class="mono">${esc(repo.lastSnapshotId ? repo.lastSnapshotId.slice(0, 8) : '—')}</dd>
        <dt>密码</dt><dd>${repoPasswordKnown(repo) ? (state.passwordInfo.get(repo.id) === 'stored' ? '已保存到本机凭据' : '本次会话已解锁') : '未解锁'}</dd>
      </dl>
      ${repo.lastBackupError ? `<p class="notice danger">${esc(repo.lastBackupError)}</p>` : ''}
    </section>`
}

function jobHistoryHtml(repo) {
  const jobs = state.jobs.filter((job) => job.repoId === repo.id).slice(0, 8)
  if (!jobs.length) return '<p class="muted small">还没有任务记录。</p>'
  return `
    <div class="table-wrap">
      <table class="data" aria-label="最近任务">
        <thead><tr><th>类型</th><th>状态</th><th>开始时间</th><th>结果</th></tr></thead>
        <tbody>
          ${jobs
            .map((job) => {
              const label = jobStateLabel(job)
              const result =
                job.state === 'succeeded'
                  ? job.kind === 'backup'
                    ? `快照 ${esc(String(job.result?.shortId ?? '—'))}`
                    : '未发现错误'
                  : job.state === 'failed'
                    ? esc(job.error ?? '失败')
                    : `${esc(percent(job.progress?.percentDone))}`
              return `<tr><td>${esc(jobKindLabel(job))}</td><td><span class="badge ${label.cls}">${label.text}</span></td><td>${esc(formatTime(job.startedAt))}</td><td>${result}</td></tr>`
            })
            .join('')}
        </tbody>
      </table>
    </div>`
}

function snapshotsEmptyHtml(repo) {
  return `<p class="muted small">仓库「${esc(repo.label)}」还没有快照。先在“备份”页创建一个备份。</p>`
}

// ---------------------------------------------------------------------------
// views

function backupViewHtml(repo) {
  if (!repo) return noRepoHtml()
  const known = repoPasswordKnown(repo)
  const job = watchedJob()
  const running = Boolean(runningJobFor(repo.id))
  return `
    <div class="view">
      <header class="view-head">
        <div>
          <h2>备份</h2>
          <p class="muted">选择源目录，把文件备份到仓库「${esc(repo.label)}」。进度来自 restic 的 <span class="mono">--json</span> 输出。</p>
        </div>
        <div class="btn-row">
          <button type="button" class="btn" data-action="refresh-repo">刷新状态</button>
        </div>
      </header>
      ${repoHeaderHtml(repo)}
      ${known ? '' : unlockPanelHtml(repo)}
      ${known
        ? `
      <section class="panel" aria-labelledby="backup-form-title">
        <h3 id="backup-form-title">新建备份</h3>
        <form id="form-backup" data-repo="${esc(repo.id)}">
          <div class="field">
            <label for="backup-source">源目录</label>
            <div class="input-row">
              <input id="backup-source" class="input" required autocomplete="off" placeholder="/Users/me/Documents" value="${esc(state.backupSource || repo.lastSource || '')}" />
              <button type="button" class="btn" data-action="browse" data-target="backup-source">浏览…</button>
            </div>
            <p class="hint">要备份的本地目录；子目录会递归包含。</p>
          </div>
          <div class="field">
            <label for="backup-tags">标签（可选，逗号分隔）</label>
            <input id="backup-tags" class="input" autocomplete="off" placeholder="daily, work" value="${esc(state.backupTags)}" />
          </div>
          <p class="form-error" id="backup-error" role="alert"></p>
          <div class="btn-row">
            <button type="submit" class="btn primary" id="backup-submit" ${running ? 'disabled' : ''}>开始备份</button>
            <span class="muted small" id="backup-form-status" role="status">${running ? '已有任务在运行，完成后再开始新的备份。' : ''}</span>
          </div>
        </form>
      </section>
      ${job ? jobPanelHtml(job, 'backup-job', job.state === 'running' ? '备份进行中' : job.state === 'succeeded' ? '备份完成' : '备份失败') : ''}`
        : ''}
      <section class="panel" aria-labelledby="job-history-title">
        <h3 id="job-history-title">最近任务</h3>
        ${jobHistoryHtml(repo)}
      </section>
    </div>`
}

function snapshotsViewHtml(repo) {
  if (!repo) return noRepoHtml()
  if (!repoPasswordKnown(repo)) return `<div class="view"><header class="view-head"><div><h2>快照</h2><p class="muted">浏览仓库中的快照与文件树。</p></div></header>${unlockPanelHtml(repo)}</div>`
  let body = ''
  if (state.snapshotsLoading && !state.snapshotsLoaded) {
    body = '<p class="muted" role="status"><span class="spinner" aria-hidden="true"></span> 正在读取快照…</p>'
  } else if (state.snapshotsError) {
    body = `<div class="notice danger" role="alert">${esc(state.snapshotsError)} <button type="button" class="btn small" data-action="reload-snapshots">重试</button></div>`
  } else if (!state.snapshots.length) {
    body = snapshotsEmptyHtml(repo)
  } else {
    body = `
      <div class="table-wrap">
        <table class="data" aria-label="快照列表">
          <thead><tr><th>时间</th><th>主机</th><th>标签</th><th>文件数</th><th>大小</th><th>快照 ID</th><th>操作</th></tr></thead>
          <tbody>
            ${state.snapshots
              .map((snapshot) => {
                const tags = snapshot.tags?.length ? snapshot.tags.join(', ') : '—'
                const files = snapshot.summary?.totalFilesProcessed
                const bytes = snapshot.summary?.totalBytesProcessed
                return `<tr>
                  <td class="nowrap">${esc(formatTime(snapshot.time))}</td>
                  <td>${esc(snapshot.hostname || '—')}</td>
                  <td>${esc(tags)}</td>
                  <td class="num">${files === null || files === undefined ? '—' : esc(String(files))}</td>
                  <td class="num">${formatBytes(bytes)}</td>
                  <td class="mono">${esc(snapshot.shortId)}</td>
                  <td><button type="button" class="btn small" data-action="browse-snapshot" data-id="${esc(snapshot.id)}" aria-label="浏览快照 ${esc(snapshot.shortId)}">浏览</button></td>
                </tr>`
              })
              .join('')}
          </tbody>
        </table>
      </div>`
  }
  const tree = state.selectedSnapshot ? treeHtml() : ''
  return `
    <div class="view">
      <header class="view-head">
        <div><h2>快照</h2><p class="muted">共 ${state.snapshots.length} 个快照。点“浏览”用 <span class="mono">restic ls --json</span> 查看目录树并恢复单个文件。</p></div>
        <div class="btn-row"><button type="button" class="btn" data-action="reload-snapshots">刷新快照</button></div>
      </header>
      <section class="panel" aria-labelledby="snapshots-title">
        <h3 id="snapshots-title">快照列表</h3>
        ${body}
      </section>
      ${tree}
    </div>`
}

function treeHtml() {
  const snapshot = state.selectedSnapshot
  const tree = state.tree
  if (!snapshot) return ''
  const path = tree?.path || snapshot.paths?.[0] || '/'
  const crumbs = breadcrumbHtml(path)
  let body = ''
  if (!tree || tree.loading) body = '<p class="muted" role="status"><span class="spinner" aria-hidden="true"></span> 正在读取目录…</p>'
  else if (tree.error) body = `<div class="notice danger" role="alert">${esc(tree.error)} <button type="button" class="btn small" data-action="reload-tree">重试</button></div>`
  else if (!tree.entries.length) body = '<p class="muted small">这个目录是空的。</p>'
  else {
    body = `<ul class="file-list" aria-label="快照文件列表">${tree.entries
      .map((entry) => {
        if (entry.type === 'dir') {
          return `<li class="file-row"><button type="button" class="file-row-main" data-action="tree-enter" data-path="${esc(entry.path)}"><span class="kind" aria-hidden="true">▸</span><span class="file-name">${esc(entry.name)}</span><span class="size">目录</span></button></li>`
        }
        return `<li class="file-row"><span class="kind" aria-hidden="true">▤</span><span class="file-name">${esc(entry.name)}</span><span class="size">${formatBytes(entry.size)}</span><button type="button" class="btn small" data-action="restore-file" data-path="${esc(entry.path)}" aria-label="恢复 ${esc(entry.name)}">恢复</button></li>`
      })
      .join('')}</ul>`
  }
  return `
    <section class="panel" aria-labelledby="tree-title">
      <h3 id="tree-title">浏览快照 <span class="mono">${esc(snapshot.shortId)}</span></h3>
      <p class="muted small">快照时间 ${esc(formatTime(snapshot.time))} · 来源 ${esc((snapshot.paths ?? []).join(', ') || '—')}</p>
      <div class="crumbs" aria-label="目录路径">${crumbs}</div>
      ${body}
    </section>`
}

function breadcrumbHtml(path) {
  const segments = String(path || '/').split('/').filter(Boolean)
  const parts = [`<button type="button" data-action="tree-crumb" data-path="/">/</button>`]
  let current = ''
  for (const segment of segments) {
    current += `/${segment}`
    parts.push('<span aria-hidden="true">/</span>')
    parts.push(`<button type="button" data-action="tree-crumb" data-path="${esc(current)}">${esc(segment)}</button>`)
  }
  return parts.join('')
}

function compareViewHtml(repo) {
  if (!repo) return noRepoHtml()
  if (!repoPasswordKnown(repo)) return `<div class="view"><header class="view-head"><div><h2>快照对比</h2><p class="muted">比较两个快照之间的新增、删除和修改。</p></div></header>${unlockPanelHtml(repo)}</div>`
  const from = state.compare.from || state.snapshots[state.snapshots.length - 1]?.id || ''
  const to = state.compare.to || state.snapshots[0]?.id || ''
  const optionsFor = (selectedId) =>
    state.snapshots
      .map(
        (snapshot) =>
          `<option value="${esc(snapshot.id)}" ${snapshot.id === selectedId ? 'selected' : ''}>${esc(formatTime(snapshot.time))} · ${esc(snapshot.shortId)}</option>`,
      )
      .join('')
  let result = ''
  if (state.compare.error) result = `<div class="notice danger" role="alert">${esc(state.compare.error)}</div>`
  else if (state.compare.result) result = diffResultHtml(state.compare.result)
  const enough = state.snapshots.length >= 2
  return `
    <div class="view">
      <header class="view-head">
        <div><h2>快照对比</h2><p class="muted">用 <span class="mono">restic diff --json</span> 找出两个快照之间新增、删除、修改的文件。</p></div>
        <div class="btn-row"><button type="button" class="btn" data-action="reload-snapshots">刷新快照</button></div>
      </header>
      <section class="panel" aria-labelledby="compare-form-title">
        <h3 id="compare-form-title">选择两个快照</h3>
        ${state.snapshotsLoading ? '<p class="muted" role="status"><span class="spinner" aria-hidden="true"></span> 正在读取快照…</p>' : ''}
        ${state.snapshotsError ? `<div class="notice danger" role="alert">${esc(state.snapshotsError)}</div>` : ''}
        ${!enough ? `<p class="muted small">至少需要两个快照才能对比。当前仓库有 ${state.snapshots.length} 个快照。</p>` : ''}
        <div class="grid-2">
          <div class="field"><label for="compare-from">快照 A（较早）</label><select id="compare-from" class="select" ${enough ? '' : 'disabled'}>${optionsFor(from)}</select></div>
          <div class="field"><label for="compare-to">快照 B（较新）</label><select id="compare-to" class="select" ${enough ? '' : 'disabled'}>${optionsFor(to)}</select></div>
        </div>
        <div class="btn-row">
          <button type="button" class="btn primary" data-action="run-diff" ${enough ? '' : 'disabled'}>比较快照</button>
          <span class="muted small">A 是基准，B 是目标；结果显示从 A 到 B 的变化。</span>
        </div>
      </section>
      ${state.compare.loading ? '<p class="muted" role="status"><span class="spinner" aria-hidden="true"></span> 正在计算差异…</p>' : ''}
      <div id="compare-result">${result}</div>
    </div>`
}

function diffResultHtml(result) {
  const stats = result.statistics ?? {}
  const added = stats.added ?? {}
  const removed = stats.removed ?? {}
  const counts = result.counts ?? {}
  const rows = result.changes.slice(0, 500)
  const modifierLabel = { '+': '新增', '-': '删除', M: '修改', T: '类型变化', U: '未变' }
  const modifierClass = { '+': 'ok', '-': 'danger', M: 'warn', T: 'warn', U: '' }
  return `
    <section class="panel" aria-labelledby="diff-title">
      <h3 id="diff-title">对比结果</h3>
      <div class="stat-row">
        <div class="stat"><span class="value">${counts.added ?? 0}</span><span class="label">新增文件</span></div>
        <div class="stat"><span class="value">${counts.removed ?? 0}</span><span class="label">删除文件</span></div>
        <div class="stat"><span class="value">${counts.modified ?? 0}</span><span class="label">修改文件</span></div>
        <div class="stat"><span class="value">${formatBytes(added.bytes)}</span><span class="label">新增数据量</span></div>
        <div class="stat"><span class="value">${formatBytes(removed.bytes)}</span><span class="label">删除数据量</span></div>
      </div>
      ${result.changes.length === 0 ? '<p class="notice ok">两个快照内容相同，没有文件变化。</p>' : ''}
      ${rows.length
        ? `<div class="table-wrap"><table class="data" aria-label="快照差异列表">
            <thead><tr><th>变化</th><th>路径</th></tr></thead>
            <tbody>${rows
              .map(
                (change) => `<tr><td><span class="badge ${modifierClass[change.modifier] ?? ''}">${esc(modifierLabel[change.modifier] ?? change.modifier)}</span></td><td class="mono">${esc(change.path)}</td></tr>`,
              )
              .join('')}</tbody>
          </table></div>`
        : ''}
      ${result.changes.length > 500 ? `<p class="muted small">共 ${result.changes.length} 条变化，仅显示前 500 条。</p>` : ''}
    </section>`
}

function retentionViewHtml(repo) {
  if (!repo) return noRepoHtml()
  if (!repoPasswordKnown(repo)) return `<div class="view"><header class="view-head"><div><h2>保留策略</h2><p class="muted">先预演，再确认删除。</p></div></header>${unlockPanelHtml(repo)}</div>`
  const preview = state.retention.preview
  let previewHtml = ''
  if (state.retention.error) previewHtml = `<div class="notice danger" role="alert">${esc(state.retention.error)}</div>`
  if (preview) {
    const remove = preview.removeSnapshots ?? []
    previewHtml = `
      <section class="panel" aria-labelledby="retention-preview-title">
        <h3 id="retention-preview-title">预演结果</h3>
        <p class="notice ${remove.length ? 'warn' : 'ok'}">${remove.length ? `将删除 ${remove.length} 个快照，保留 ${preview.keepSnapshots?.length ?? 0} 个。` : '没有快照会被删除。'}</p>
        ${remove.length
          ? `<div class="table-wrap"><table class="data" aria-label="将被删除的快照">
              <thead><tr><th>时间</th><th>快照 ID</th><th>主机</th><th>原因</th></tr></thead>
              <tbody>${remove
                .map(
                  (snapshot) => `<tr><td>${esc(formatTime(snapshot.time))}</td><td class="mono">${esc(snapshot.shortId)}</td><td>${esc(snapshot.hostname || '—')}</td><td>${esc((snapshot.matches ?? []).join('、') || '—')}</td></tr>`,
                )
                .join('')}</tbody>
            </table></div>
            <div class="btn-row"><button type="button" class="btn danger" data-action="open-forget">执行删除（${remove.length} 个快照）</button></div>`
          : ''}
      </section>`
  }
  return `
    <div class="view">
      <header class="view-head">
        <div><h2>保留策略</h2><p class="muted">按每日/每周/每月保留数量运行 <span class="mono">restic forget --dry-run</span> 预演，确认后再真正删除。</p></div>
      </header>
      <section class="panel" aria-labelledby="retention-form-title">
        <h3 id="retention-form-title">策略参数</h3>
        <form id="form-retention" data-repo="${esc(repo.id)}">
          <div class="grid-3">
            <div class="field"><label for="keep-daily">保留每日快照数</label><input id="keep-daily" class="input" type="number" min="0" max="3650" value="${state.retention.daily}" /></div>
            <div class="field"><label for="keep-weekly">保留每周快照数</label><input id="keep-weekly" class="input" type="number" min="0" max="520" value="${state.retention.weekly}" /></div>
            <div class="field"><label for="keep-monthly">保留每月快照数</label><input id="keep-monthly" class="input" type="number" min="0" max="120" value="${state.retention.monthly}" /></div>
          </div>
          <p class="hint">至少把一项设为大于 0；restic 会保留每个周期内最新的快照。</p>
          <p class="form-error" id="retention-error" role="alert"></p>
          <div class="btn-row"><button type="submit" class="btn primary" id="retention-preview-btn">预演保留策略</button><span class="muted small" id="retention-status" role="status"></span></div>
        </form>
      </section>
      ${previewHtml}
    </div>`
}

function checkViewHtml(repo) {
  if (!repo) return noRepoHtml()
  if (!repoPasswordKnown(repo)) return `<div class="view"><header class="view-head"><div><h2>完整性检查</h2><p class="muted">读取一部分数据包，验证仓库完整性。</p></div></header>${unlockPanelHtml(repo)}</div>`
  const job = checkJob()
  return `
    <div class="view">
      <header class="view-head">
        <div><h2>完整性检查</h2><p class="muted">运行 <span class="mono">restic check --read-data-subset</span>，读取指定比例的数据包并验证校验和。</p></div>
      </header>
      <section class="panel" aria-labelledby="check-form-title">
        <h3 id="check-form-title">检查设置</h3>
        <div class="field">
          <label for="check-subset">读取数据包比例</label>
          <select id="check-subset" class="select">
            ${['5%', '10%', '25%'].map((value) => `<option value="${value}" ${state.check.subset === value ? 'selected' : ''}>${value}</option>`).join('')}
          </select>
          <p class="hint">比例越大越彻底，也越慢。日常检查 5% 即可。</p>
        </div>
        <p class="form-error" id="check-error" role="alert">${esc(state.check.error ?? '')}</p>
        <div class="btn-row"><button type="button" class="btn primary" data-action="run-check" ${job?.state === 'running' ? 'disabled' : ''}>开始检查</button><span class="muted small" id="check-status" role="status">${job?.state === 'running' ? '检查进行中…' : ''}</span></div>
      </section>
      ${job ? jobPanelHtml(job, 'check-job', job.state === 'running' ? '正在检查仓库' : job.state === 'succeeded' ? '检查完成' : '检查失败') : ''}
    </div>`
}

function scheduleViewHtml(repo) {
  if (!repo) return noRepoHtml()
  if (!repoPasswordKnown(repo)) return `<div class="view"><header class="view-head"><div><h2>备份计划</h2><p class="muted">设置定时备份与未备份提醒。</p></div></header>${unlockPanelHtml(repo)}</div>`
  const draft = state.scheduleDraft?.repoId === repo.id ? state.scheduleDraft : null
  const schedule = draft ?? repo.schedule ?? { enabled: false, frequency: 'daily', time: '09:00', source: repo.lastSource ?? '', remindDays: 7 }
  const days = daysSince(repo.lastBackupAt ?? repo.createdAt)
  const overdue = schedule.remindDays && days !== null && days >= schedule.remindDays
  const next =
    schedule.enabled && schedule.source
      ? `${schedule.frequency === 'weekly' ? '每周' : '每日'} ${esc(schedule.time)}（应用打开时检查）`
      : '未启用'
  return `
    <div class="view">
      <header class="view-head">
        <div><h2>备份计划</h2><p class="muted">为仓库设置每日或每周自动备份，并在超过设定天数未备份时于应用内提醒。计划由页面在应用打开时调度。</p></div>
      </header>
      <section class="panel" aria-labelledby="schedule-form-title">
        <h3 id="schedule-form-title">计划设置</h3>
        <form id="form-schedule" data-repo="${esc(repo.id)}">
          <label class="checkbox"><input type="checkbox" id="schedule-enabled" ${schedule.enabled ? 'checked' : ''} /> 启用定时备份</label>
          <div class="grid-2">
            <div class="field">
              <label for="schedule-frequency">频率</label>
              <select id="schedule-frequency" class="select">
                <option value="daily" ${schedule.frequency === 'daily' ? 'selected' : ''}>每日</option>
                <option value="weekly" ${schedule.frequency === 'weekly' ? 'selected' : ''}>每周</option>
              </select>
            </div>
            <div class="field"><label for="schedule-time">执行时间</label><input id="schedule-time" class="input" type="text" inputmode="numeric" autocomplete="off" placeholder="HH:MM，例如 09:00" value="${esc(schedule.time)}" /><p class="hint">24 小时制，格式 HH:MM。</p></div>
          </div>
          <div class="field">
            <label for="schedule-source">计划备份的源目录</label>
            <div class="input-row">
              <input id="schedule-source" class="input" autocomplete="off" placeholder="/Users/me/Documents" value="${esc(schedule.source ?? '')}" />
              <button type="button" class="btn" data-action="browse" data-target="schedule-source">浏览…</button>
            </div>
          </div>
          <div class="field">
            <label for="schedule-remind">超过多少天未备份时提醒</label>
            <input id="schedule-remind" class="input" type="number" min="1" max="365" value="${esc(String(schedule.remindDays ?? 7))}" />
          </div>
          <p class="form-error" id="schedule-error" role="alert"></p>
          <div class="btn-row"><button type="submit" class="btn primary" id="schedule-save">保存计划</button><button type="button" class="btn" data-action="run-schedule-now" data-repo="${esc(repo.id)}">立即执行计划备份</button></div>
        </form>
      </section>
      <section class="panel" aria-labelledby="schedule-status-title">
        <h3 id="schedule-status-title">计划状态</h3>
        <dl class="kv">
          <dt>最近备份</dt><dd>${esc(formatTime(repo.lastBackupAt))} ${repo.lastBackupStatus === 'success' ? '<span class="badge ok">成功</span>' : repo.lastBackupStatus === 'failed' ? '<span class="badge danger">失败</span>' : '<span class="badge">从未</span>'}</dd>
          <dt>距今天数</dt><dd>${days === null ? '—' : `${days} 天`}</dd>
          <dt>提醒阈值</dt><dd>${esc(String(schedule.remindDays ?? '—'))} 天 ${overdue ? '<span class="badge warn">已超过</span>' : '<span class="badge ok">正常</span>'}</dd>
          <dt>下次计划</dt><dd>${next}</dd>
        </dl>
        ${overdue ? '<p class="notice warn" role="alert">已超过提醒阈值，建议立即备份。</p>' : ''}
        ${state.scheduleIssue ? `<p class="notice warn" role="alert">${esc(state.scheduleIssue)}</p>` : ''}
        <p class="hint">计划只在应用窗口打开时执行；关闭应用后不会在后台运行。保存计划后若从未备份且已到执行条件，会自动启动首次备份。</p>
      </section>
    </div>`
}

function noRepoHtml() {
  return `
    <div class="view">
      <header class="view-head"><div><h2>还没有备份仓库</h2><p class="muted">先初始化一个本地 restic 仓库，才能备份、浏览快照和恢复文件。</p></div></header>
      <section class="panel">
        <div class="empty-state">
          <p>仓库是一个空目录，restic 会在其中保存去重、加密后的备份数据。</p>
          <button type="button" class="btn primary" data-action="open-init">初始化第一个仓库</button>
        </div>
      </section>
    </div>`
}

function healthErrorHtml() {
  return `
    <div class="view">
      <header class="view-head"><div><h2>restic 不可用</h2><p class="muted">应用后端没有找到可用的 restic 二进制。</p></div></header>
      <section class="panel"><p class="notice danger" role="alert">${esc(state.health?.error?.message ?? '未知错误')}</p>
      <p class="hint">在项目目录运行 <span class="mono">bun scripts/fetch-tools.mjs</span> 获取二进制，然后重新构建应用。</p></section>
    </div>`
}

function captureFormState() {
  const toInt = (value, fallback) => {
    const parsed = Number.parseInt(value, 10)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  const daily = document.getElementById('keep-daily')
  if (daily) {
    state.retention.daily = toInt(daily.value, state.retention.daily)
    state.retention.weekly = toInt(document.getElementById('keep-weekly')?.value, state.retention.weekly)
    state.retention.monthly = toInt(document.getElementById('keep-monthly')?.value, state.retention.monthly)
  }
  const backupSource = document.getElementById('backup-source')
  if (backupSource) {
    state.backupSource = backupSource.value
    state.backupTags = document.getElementById('backup-tags')?.value ?? ''
  }
  const scheduleEnabled = document.getElementById('schedule-enabled')
  if (scheduleEnabled) {
    state.scheduleDraft = {
      repoId: state.activeRepoId,
      enabled: scheduleEnabled.checked,
      frequency: document.getElementById('schedule-frequency')?.value === 'weekly' ? 'weekly' : 'daily',
      time: document.getElementById('schedule-time')?.value || '09:00',
      source: document.getElementById('schedule-source')?.value.trim() ?? '',
      remindDays: toInt(document.getElementById('schedule-remind')?.value, 7),
    }
  }
  const compareFrom = document.getElementById('compare-from')
  if (compareFrom) {
    state.compare.from = compareFrom.value
    state.compare.to = document.getElementById('compare-to')?.value ?? state.compare.to
  }
  const subset = document.getElementById('check-subset')
  if (subset) state.check.subset = subset.value
}

function renderMain() {
  captureFormState()
  const main = $('#main')
  if (!state.health) {
    main.innerHTML = '<p class="muted">正在检测 restic…</p>'
    return
  }
  if (!state.health.ok) {
    main.innerHTML = healthErrorHtml()
    return
  }
  const repo = activeRepo()
  let view
  switch (state.view) {
    case 'snapshots':
      view = snapshotsViewHtml(repo)
      break
    case 'compare':
      view = compareViewHtml(repo)
      break
    case 'retention':
      view = retentionViewHtml(repo)
      break
    case 'check':
      view = checkViewHtml(repo)
      break
    case 'schedule':
      view = scheduleViewHtml(repo)
      break
    default:
      view = backupViewHtml(repo)
  }
  const flash = state.flash
    ? `<div class="notice ${esc(state.flash.kind)}" role="status"><div class="btn-row"><span>${esc(state.flash.text)}</span><button type="button" class="btn ghost small" data-action="dismiss-flash">知道了</button></div></div>`
    : ''
  main.innerHTML = flash + reminderHtml() + view
}

// ---------------------------------------------------------------------------
// dialogs

function openDialog(id) {
  const dialog = document.getElementById(id)
  if (!dialog) return null
  if (!dialog.open) dialog.showModal()
  return dialog
}

function closeDialog(id) {
  const dialog = document.getElementById(id)
  if (dialog?.open) dialog.close()
}

async function openInitDialog() {
  $('#form-init').reset()
  $('#init-remember').checked = true
  $('#init-error').textContent = ''
  const repo = activeRepo()
  if (repo) $('#init-path').value = ''
  openDialog('dialog-init')
  $('#init-path').focus()
}

async function submitInit(event) {
  event.preventDefault()
  const path = $('#init-path').value.trim()
  const label = $('#init-label').value.trim()
  const password = $('#init-password').value
  const confirm = $('#init-password2').value
  const remember = $('#init-remember').checked
  const errorEl = $('#init-error')
  errorEl.textContent = ''
  if (!path) {
    errorEl.textContent = '请填写仓库目录。'
    return
  }
  if (password.length < 6) {
    errorEl.textContent = '仓库密码至少 6 个字符。'
    return
  }
  if (password !== confirm) {
    errorEl.textContent = '两次输入的密码不一致。'
    return
  }
  const button = $('#init-submit')
  button.disabled = true
  button.textContent = '正在初始化…'
  try {
    const result = await api('/api/repos/init', {
      method: 'POST',
      body: { path, password, label, credentialRef: null },
    })
    if (remember) {
      try {
        await saveCredential(result.repo.path, password, label || result.repo.path)
        await api(`/api/repos/${result.repo.id}`, { method: 'PATCH', body: { credentialRef: result.repo.path } })
        result.repo.credentialRef = result.repo.path
      } catch (error) {
        setFlash('warn', `仓库已初始化，但保存密码失败：${error.message}。请在“凭据管理”中重新保存。`)
      }
    }
    setSessionPassword(result.repo.id, password)
    closeDialog('dialog-init')
    state.view = 'backup'
    await loadRepos({ select: result.repo.id })
    await loadJobs()
    resetRepoScopedState()
    setFlash('ok', `仓库「${result.repo.label}」初始化成功，仓库 ID：${result.repoId}`)
    renderSidebar()
    renderMain()
  } catch (error) {
    errorEl.textContent = error.message
  } finally {
    button.disabled = false
    button.textContent = '初始化仓库'
  }
}

async function submitUnlock(event) {
  event.preventDefault()
  const form = event.target
  const repo = state.repos.find((entry) => entry.id === form.dataset.repo)
  if (!repo) return
  const password = $('#unlock-password').value
  const remember = $('#unlock-remember').checked
  const errorEl = $('#unlock-error')
  errorEl.textContent = ''
  if (!password) {
    errorEl.textContent = '请输入仓库密码。'
    return
  }
  setSessionPassword(repo.id, password)
  if (remember) {
    const ref = repo.credentialRef || repo.path
    try {
      await saveCredential(ref, password, repo.label)
      await api(`/api/repos/${repo.id}`, { method: 'PATCH', body: { credentialRef: ref } })
      repo.credentialRef = ref
    } catch (error) {
      errorEl.textContent = `密码已在本次会话生效，但保存凭据失败：${error.message}`
      state.passwordInfo.set(repo.id, 'session')
      renderMain()
      return
    }
  }
  state.passwordInfo.set(repo.id, remember ? 'stored' : 'session')
  setFlash('ok', `仓库「${repo.label}」已解锁。`)
  renderMain()
  if (state.view === 'snapshots' || state.view === 'compare') loadSnapshots({ force: true })
}

async function refreshActiveRepo() {
  await loadRepos()
  await loadJobs()
  renderMain()
}

// credentials dialog -------------------------------------------------------

async function openCredentialsDialog() {
  $('#form-credential').reset()
  $('#credential-error').textContent = ''
  $('#credential-status').textContent = ''
  await renderCredentialList()
  openDialog('dialog-credentials')
}

async function renderCredentialList() {
  const list = $('#credential-list')
  const empty = $('#credential-empty')
  try {
    const entries = await listCredentials()
    empty.hidden = entries.length > 0
    list.innerHTML = entries
      .map(
        (entry) => `<li class="file-row credential-row"><span class="kind" aria-hidden="true">▤</span><span class="credential-main"><span class="file-name mono">${esc(entry.ref)}</span><span class="credential-label">${esc(entry.label || '')}</span></span><button type="button" class="btn small" data-action="delete-credential" data-ref="${esc(entry.ref)}" aria-label="删除凭据 ${esc(entry.ref)}">删除</button></li>`,
      )
      .join('')
  } catch (error) {
    empty.hidden = false
    empty.textContent = `读取凭据失败：${error.message}`
  }
}

async function submitCredential(event) {
  event.preventDefault()
  const ref = $('#credential-ref').value.trim()
  const label = $('#credential-label').value.trim()
  const password = $('#credential-password').value
  const errorEl = $('#credential-error')
  errorEl.textContent = ''
  try {
    await saveCredential(ref, password, label)
    $('#form-credential').reset()
    await renderCredentialList()
    $('#credential-status').textContent = `凭据「${ref}」已保存到应用私有存储。`
    setFlash('ok', `凭据「${ref}」已保存到应用私有存储。`)
    renderMain()
    const repo = state.repos.find((entry) => entry.path === ref || entry.credentialRef === ref)
    if (repo) {
      await api(`/api/repos/${repo.id}`, { method: 'PATCH', body: { credentialRef: ref } })
      repo.credentialRef = ref
      state.passwordInfo.set(repo.id, 'stored')
      renderMain()
    }
  } catch (error) {
    errorEl.textContent = error.message
  }
}

async function removeCredential(ref) {
  try {
    await deleteCredential(ref)
    await renderCredentialList()
    $('#credential-status').textContent = `凭据「${ref}」已删除。`
    setFlash('ok', `凭据「${ref}」已删除。`)
    renderMain()
  } catch (error) {
    $('#credential-error').textContent = error.message
  }
}

// directory picker ---------------------------------------------------------

async function openPicker(targetId) {
  state.picker = { targetId, data: null, error: null, loading: true }
  $('#picker-error').textContent = ''
  $('#picker-status').textContent = '正在读取目录…'
  $('#picker-list').innerHTML = ''
  openDialog('dialog-picker')
  let start = ''
  const target = document.getElementById(targetId)
  if (target?.value?.trim()) start = target.value.trim()
  else if (state.health?.home) start = state.health.home
  await loadPicker(start)
}

async function loadPicker(path) {
  state.picker.loading = true
  state.picker.error = null
  renderPicker()
  try {
    const data = await api('/api/browse', { method: 'POST', body: { path } })
    state.picker.data = data
    state.picker.loading = false
    renderPicker()
  } catch (error) {
    state.picker.loading = false
    state.picker.error = error.message
    renderPicker()
  }
}

function renderPicker() {
  const picker = state.picker
  const data = picker.data
  const pathInput = $('#picker-path')
  if (data && document.activeElement !== pathInput) pathInput.value = data.path
  const crumbs = $('#picker-crumbs')
  const list = $('#picker-list')
  const status = $('#picker-status')
  const errorEl = $('#picker-error')
  errorEl.textContent = picker.error ?? ''
  if (picker.loading) {
    status.textContent = '正在读取目录…'
    crumbs.innerHTML = ''
    list.innerHTML = ''
    return
  }
  if (!data) {
    status.textContent = ''
    crumbs.innerHTML = ''
    list.innerHTML = ''
    return
  }
  status.textContent = `${data.dirs.length} 个子目录${data.writable ? '' : ' · 当前目录只读'}`
  const segments = data.path.split('/').filter(Boolean)
  const parts = [`<button type="button" data-action="picker-crumb" data-path="/">/</button>`]
  let current = ''
  for (const segment of segments) {
    current += `/${segment}`
    parts.push('<span aria-hidden="true">/</span>')
    parts.push(`<button type="button" data-action="picker-crumb" data-path="${esc(current)}">${esc(segment)}</button>`)
  }
  crumbs.innerHTML = parts.join('')
  list.innerHTML = data.dirs.length
    ? data.dirs
        .map(
          (dir) => `<li class="file-row"><button type="button" class="file-row-main" data-action="picker-enter" data-path="${esc(dir.path)}"><span class="kind" aria-hidden="true">▸</span><span class="file-name">${esc(dir.name)}</span></button></li>`,
        )
        .join('')
    : '<li class="muted small" style="padding: 8px">没有可进入的子目录。</li>'
}

function choosePickerPath() {
  const picker = state.picker
  const target = picker.targetId ? document.getElementById(picker.targetId) : null
  if (target) {
    target.value = picker.data?.path ?? $('#picker-path').value.trim()
    target.focus()
  }
  closeDialog('dialog-picker')
  state.picker = { targetId: null, data: null, error: null, loading: false }
}

// restore dialog -----------------------------------------------------------

function openRestoreDialog(filePath) {
  state.restore.file = filePath
  state.restore.target = state.lastRestoreTarget || (state.health?.home ? `${state.health.home}/restic-restore` : '')
  $('#restore-file').value = filePath
  $('#restore-target').value = state.restore.target
  $('#restore-error').textContent = ''
  $('#restore-result').innerHTML = ''
  $('#restore-submit').disabled = false
  $('#restore-submit').textContent = '开始恢复'
  openDialog('dialog-restore')
}

async function submitRestore(event) {
  event.preventDefault()
  const repo = activeRepo()
  const snapshot = state.selectedSnapshot
  const errorEl = $('#restore-error')
  errorEl.textContent = ''
  if (!repo || !snapshot) {
    errorEl.textContent = '请先从快照列表选择一个快照。'
    return
  }
  const file = state.restore.file
  const target = $('#restore-target').value.trim()
  if (!target) {
    errorEl.textContent = '请选择恢复目标目录。'
    return
  }
  const password = await passwordForRepo(repo)
  if (!password) {
    errorEl.textContent = '仓库密码不可用，请先解锁仓库。'
    return
  }
  const button = $('#restore-submit')
  button.disabled = true
  button.textContent = '正在恢复…'
  try {
    const result = await api(`/api/repos/${repo.id}/restore`, {
      method: 'POST',
      body: { snapshot: snapshot.id, file, target, password },
    })
    state.lastRestoreTarget = target
    $('#restore-result').innerHTML = `<div class="notice ok" role="status"><p>恢复完成。</p><dl class="kv"><dt>恢复路径</dt><dd class="mono">${esc(result.restoredPath)}</dd><dt>文件大小</dt><dd>${formatBytes(result.bytes)}（${esc(String(result.bytes))} 字节）</dd></dl></div>`
    setFlash('ok', `已恢复文件到 ${result.restoredPath}`)
  } catch (error) {
    errorEl.textContent = error.message
  } finally {
    button.disabled = false
    button.textContent = '开始恢复'
  }
}

// retention dialog ---------------------------------------------------------

function openForgetDialog() {
  const preview = state.retention.preview
  if (!preview) return
  const remove = preview.removeSnapshots ?? []
  $('#forget-summary').innerHTML = `<p>将删除 <strong>${remove.length}</strong> 个快照：</p><ul class="plain-list">${remove
    .map((snapshot) => `<li>${esc(formatTime(snapshot.time))} · <span class="mono">${esc(snapshot.shortId)}</span> · ${esc(snapshot.hostname || '')}</li>`)
    .join('')}</ul>`
  $('#forget-error').textContent = ''
  $('#forget-confirm').disabled = false
  openDialog('dialog-forget')
}

async function confirmForget() {
  const repo = activeRepo()
  const preview = state.retention.preview
  if (!repo || !preview) return
  const password = await passwordForRepo(repo)
  if (!password) {
    $('#forget-error').textContent = '仓库密码不可用，请先解锁仓库。'
    return
  }
  const button = $('#forget-confirm')
  button.disabled = true
  button.textContent = '正在删除…'
  try {
    const result = await api(`/api/repos/${repo.id}/forget`, {
      method: 'POST',
      body: {
        keepDaily: preview.keep.daily,
        keepWeekly: preview.keep.weekly,
        keepMonthly: preview.keep.monthly,
        confirm: true,
        password,
      },
    })
    closeDialog('dialog-forget')
    state.retention.preview = null
    setFlash('ok', `保留策略已执行，删除 ${result.removedSnapshots?.length ?? 0} 个快照。`)
    await loadRepos()
    await loadSnapshots({ force: true })
    renderMain()
  } catch (error) {
    $('#forget-error').textContent = error.message
  } finally {
    button.disabled = false
    button.textContent = '确认删除'
  }
}

// ---------------------------------------------------------------------------
// view interactions

async function submitBackup(event) {
  event.preventDefault()
  const repo = activeRepo()
  if (!repo) return
  const source = $('#backup-source').value.trim()
  const tags = $('#backup-tags').value.split(',').map((tag) => tag.trim()).filter(Boolean)
  const errorEl = $('#backup-error')
  errorEl.textContent = ''
  if (!source) {
    errorEl.textContent = '请选择要备份的源目录。'
    return
  }
  const password = await passwordForRepo(repo)
  if (!password) {
    errorEl.textContent = '仓库密码不可用，请先解锁仓库。'
    return
  }
  const button = $('#backup-submit')
  button.disabled = true
  button.textContent = '正在启动…'
  state.backupSource = source
  state.backupTags = tags.join(', ')
  try {
    const result = await api(`/api/repos/${repo.id}/backup`, {
      method: 'POST',
      body: { source, tags, password },
    })
    state.watchedJobId = result.jobId
    await loadJobs()
    renderMain()
  } catch (error) {
    errorEl.textContent = error.message
    button.disabled = false
    button.textContent = '开始备份'
  }
}

async function submitRetention(event) {
  event.preventDefault()
  const repo = activeRepo()
  if (!repo) return
  const daily = Number.parseInt($('#keep-daily').value, 10)
  const weekly = Number.parseInt($('#keep-weekly').value, 10)
  const monthly = Number.parseInt($('#keep-monthly').value, 10)
  const errorEl = $('#retention-error')
  errorEl.textContent = ''
  if ([daily, weekly, monthly].some((value) => !Number.isFinite(value) || value < 0)) {
    errorEl.textContent = '保留数量必须是非负整数。'
    return
  }
  if (daily === 0 && weekly === 0 && monthly === 0) {
    errorEl.textContent = '至少保留一类快照（每日/每周/每月不能同时为 0）。'
    return
  }
  const password = await passwordForRepo(repo)
  if (!password) {
    errorEl.textContent = '仓库密码不可用，请先解锁仓库。'
    return
  }
  state.retention = { ...state.retention, daily, weekly, monthly, loading: true, error: null, preview: null }
  $('#retention-status').textContent = '正在预演…'
  renderMain()
  try {
    const result = await api(`/api/repos/${repo.id}/forget-preview`, {
      method: 'POST',
      body: { keepDaily: daily, keepWeekly: weekly, keepMonthly: monthly, password },
    })
    state.retention = { ...state.retention, loading: false, preview: result }
    renderMain()
  } catch (error) {
    state.retention = { ...state.retention, loading: false, error: error.message }
    renderMain()
  }
}

async function runDiff() {
  const repo = activeRepo()
  if (!repo) return
  const from = $('#compare-from').value
  const to = $('#compare-to').value
  if (!from || !to) return
  if (from === to) {
    state.compare = { ...state.compare, error: '请选择两个不同的快照。', result: null, from, to }
    renderMain()
    return
  }
  const password = await passwordForRepo(repo)
  if (!password) {
    state.compare = { ...state.compare, error: '仓库密码不可用，请先解锁仓库。', result: null, from, to }
    renderMain()
    return
  }
  state.compare = { ...state.compare, from, to, loading: true, error: null, result: null }
  renderMain()
  try {
    const result = await api(`/api/repos/${repo.id}/diff`, { method: 'POST', body: { from, to, password } })
    state.compare = { ...state.compare, loading: false, result }
    renderMain()
  } catch (error) {
    state.compare = { ...state.compare, loading: false, error: error.message }
    renderMain()
  }
}

async function runCheck() {
  const repo = activeRepo()
  if (!repo) return
  const subset = $('#check-subset').value
  const password = await passwordForRepo(repo)
  state.check.error = ''
  if (!password) {
    state.check.error = '仓库密码不可用，请先解锁仓库。'
    renderMain()
    return
  }
  state.check.subset = subset
  state.check.loading = true
  renderMain()
  try {
    const result = await api(`/api/repos/${repo.id}/check`, { method: 'POST', body: { subset, password } })
    state.checkJobId = result.jobId
    state.check.loading = false
    await loadJobs()
    renderMain()
  } catch (error) {
    state.check = { ...state.check, loading: false, error: error.message }
    renderMain()
  }
}

async function submitSchedule(event) {
  event.preventDefault()
  const repo = activeRepo()
  if (!repo) return
  const enabled = $('#schedule-enabled').checked
  const frequency = $('#schedule-frequency').value === 'weekly' ? 'weekly' : 'daily'
  const time = $('#schedule-time').value.trim() || '09:00'
  const source = $('#schedule-source').value.trim()
  const remindDays = Number.parseInt($('#schedule-remind').value, 10)
  const errorEl = $('#schedule-error')
  errorEl.textContent = ''
  if (enabled && !source) {
    errorEl.textContent = '启用计划时需要填写源目录。'
    return
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    errorEl.textContent = '执行时间格式应为 HH:MM（24 小时制），例如 09:00。'
    return
  }
  if (!Number.isFinite(remindDays) || remindDays < 1) {
    errorEl.textContent = '提醒天数必须是大于 0 的整数。'
    return
  }
  try {
    await api(`/api/repos/${repo.id}`, {
      method: 'PATCH',
      body: { schedule: { enabled, frequency, time, source, remindDays } },
    })
    await loadRepos()
    state.scheduleIssue = null
    setFlash('ok', `备份计划已保存：${enabled ? `${frequency === 'weekly' ? '每周' : '每日'} ${time}` : '已停用'}。`)
    renderMain()
    if (enabled && dueForSchedule(activeRepo())) startScheduledBackup(activeRepo())
  } catch (error) {
    errorEl.textContent = error.message
  }
}

async function browseSnapshot(snapshotId) {
  const snapshot = state.snapshots.find((entry) => entry.id === snapshotId)
  if (!snapshot) return
  state.selectedSnapshot = snapshot
  if (state.view !== 'snapshots') state.view = 'snapshots'
  renderSidebar()
  renderMain()
  await loadTree(snapshot.paths?.[0] || '/')
}

async function loadTree(path) {
  const repo = activeRepo()
  const snapshot = state.selectedSnapshot
  if (!repo || !snapshot) return
  const password = await passwordForRepo(repo)
  if (!password) {
    state.tree = { path, entries: [], loading: false, error: '仓库密码不可用，请先解锁仓库。' }
    renderMain()
    return
  }
  const requestId = ++state.treeRequest
  state.tree = { path, entries: [], loading: true, error: null }
  renderMain()
  try {
    const result = await api(`/api/repos/${repo.id}/ls`, { method: 'POST', body: { snapshot: snapshot.id, path, password } })
    if (requestId !== state.treeRequest) return
    state.tree = { path: result.path ?? path, entries: result.entries, loading: false, error: null }
  } catch (error) {
    if (requestId !== state.treeRequest) return
    state.tree = { path, entries: [], loading: false, error: error.message }
  }
  renderMain()
}

// ---------------------------------------------------------------------------
// global event wiring

function switchView(view) {
  state.view = view
  state.flash = null
  renderSidebar()
  renderMain()
  if (view === 'snapshots' || view === 'compare') loadSnapshots()
}

document.addEventListener('click', async (event) => {
  const nav = event.target.closest('.nav-item')
  if (nav?.dataset.view) {
    switchView(nav.dataset.view)
    return
  }
  const trigger = event.target.closest('[data-action]')
  if (!trigger) return
  const action = trigger.dataset.action
  const repo = activeRepo()
  switch (action) {
    case 'open-init':
      openInitDialog()
      break
    case 'close-dialog':
      closeDialog(trigger.dataset.dialog)
      break
    case 'select-repo':
      selectRepo(trigger.dataset.repo)
      break
    case 'go-backup': {
      const target = state.repos.find((entry) => entry.id === trigger.dataset.repo)
      if (target) await selectRepo(target.id)
      switchView('backup')
      break
    }
    case 'refresh-repo':
      await refreshActiveRepo()
      setFlash('ok', '仓库状态已刷新。')
      renderMain()
      break
    case 'reload-snapshots':
      await loadSnapshots({ force: true })
      break
    case 'reload-tree':
      if (state.tree) await loadTree(state.tree.path)
      break
    case 'browse':
      openPicker(trigger.dataset.target)
      break
    case 'picker-go': {
      const path = $('#picker-path').value.trim()
      if (path) loadPicker(path)
      break
    }
    case 'picker-up':
      if (state.picker.data?.parent) loadPicker(state.picker.data.parent)
      break
    case 'picker-enter':
      loadPicker(trigger.dataset.path)
      break
    case 'picker-crumb':
      loadPicker(trigger.dataset.path)
      break
    case 'picker-choose':
      choosePickerPath()
      break
    case 'browse-snapshot':
      await browseSnapshot(trigger.dataset.id)
      break
    case 'tree-enter':
      await loadTree(trigger.dataset.path)
      break
    case 'tree-crumb':
      await loadTree(trigger.dataset.path)
      break
    case 'restore-file':
      openRestoreDialog(trigger.dataset.path)
      break
    case 'run-diff':
      await runDiff()
      break
    case 'run-check':
      await runCheck()
      break
    case 'open-forget':
      openForgetDialog()
      break
    case 'confirm-forget':
      await confirmForget()
      break
    case 'run-schedule-now': {
      const target = state.repos.find((entry) => entry.id === trigger.dataset.repo)
      if (target) {
        await startScheduledBackup(target, { manual: true })
        if (state.watchedJobId) switchView('backup')
      }
      break
    }
    case 'delete-credential':
      await removeCredential(trigger.dataset.ref)
      break
    case 'dismiss-flash':
      state.flash = null
      renderMain()
      break
    default:
      break
  }
})

document.addEventListener('submit', (event) => {
  const form = event.target
  switch (form.id) {
    case 'form-init':
      submitInit(event)
      break
    case 'form-unlock':
      submitUnlock(event)
      break
    case 'form-credential':
      submitCredential(event)
      break
    case 'form-backup':
      submitBackup(event)
      break
    case 'form-restore':
      submitRestore(event)
      break
    case 'form-retention':
      submitRetention(event)
      break
    case 'form-schedule':
      submitSchedule(event)
      break
    default:
      break
  }
})

document.addEventListener('change', (event) => {
  const target = event.target
  if (target.id === 'compare-from') state.compare.from = target.value
  if (target.id === 'compare-to') state.compare.to = target.value
  if (target.id === 'check-subset') state.check.subset = target.value
})

$('#open-init').addEventListener('click', openInitDialog)
$('#open-credentials').addEventListener('click', openCredentialsDialog)

// ---------------------------------------------------------------------------
// boot

async function boot() {
  await loadHealth()
  renderSidebar()
  if (state.health?.ok) {
    try {
      await loadRepos()
      await loadJobs()
      resetRepoScopedState()
      renderSidebar()
      renderMain()
      if (state.view === 'snapshots' || state.view === 'compare') loadSnapshots()
    } catch (error) {
      $('#main').innerHTML = `<div class="view"><div class="notice danger" role="alert">加载仓库失败：${esc(error.message)}</div></div>`
    }
  } else {
    renderMain()
  }
  registerActions({
    getRepos: () => state.repos,
    refreshAll: async (repoId) => {
      await loadRepos({ select: repoId ?? state.activeRepoId })
      await loadJobs()
      resetRepoScopedState()
      renderSidebar()
      renderMain()
      return state.repos
    },
    jobStarted: async (job) => {
      if (job?.id) state.watchedJobId = job.id
      await loadJobs()
      if (state.view !== 'backup') state.view = 'backup'
      renderSidebar()
      renderMain()
    },
    credentialPassword: getCredential,
  })
  setInterval(pollJobs, 1200)
  setInterval(runDueSchedules, 30_000)
  setTimeout(runDueSchedules, 3000)
}

boot()

// Expose nothing sensitive; the debug hook only reports read-only UI state for automated checks.
window.__resticApp = {
  state: () => ({
    view: state.view,
    repoId: state.activeRepoId,
    repos: state.repos.length,
    snapshots: state.snapshots.length,
    jobs: state.jobs.map((job) => ({ id: job.id, kind: job.kind, state: job.state })),
  }),
}
