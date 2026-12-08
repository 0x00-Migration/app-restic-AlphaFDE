// Actions the system agent can call (declared in acde.config.jsonc).
// Every handler validates its arguments and answers { ok: true, output } or
// { ok: false, error: { code, message } }.
import { actions } from 'acde:actions'
import { api, ApiError } from './api.js'
import { passwordForRepo } from './credentials.js'

class ActionError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ActionError('invalid_args', `参数 ${name} 必填，且必须是非空字符串。`)
  }
  return value.trim()
}

function optionalStrings(value, name) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new ActionError('invalid_args', `参数 ${name} 必须是字符串数组。`)
  }
  return value.map((item) => item.trim()).filter(Boolean)
}

function resolveRepo(repos, key) {
  const repo = repos.find((entry) => entry.id === key || entry.path === key)
  if (!repo) {
    throw new ActionError(
      'not_found',
      `找不到仓库 "${key}"。请先在应用内初始化或注册该仓库；list_snapshots 的 repo 参数可以填应用中的仓库 ID 或仓库路径。`,
    )
  }
  return repo
}

async function requirePassword(repo) {
  const password = await passwordForRepo(repo)
  if (!password) {
    throw new ActionError(
      'password_required',
      `仓库 "${repo.label}" 没有可用的密码。请先在应用内解锁，或在「凭据管理」中保存密码（引用名称 ${repo.credentialRef || repo.path}）。`,
    )
  }
  return password
}

function wrap(handler) {
  return async (args, call) => {
    try {
      const input = args && typeof args === 'object' ? args : {}
      const output = await handler(input, call)
      return { ok: true, output }
    } catch (error) {
      if (error instanceof ActionError) return { ok: false, error: { code: error.code, message: error.message } }
      if (error instanceof ApiError) return { ok: false, error: { code: error.code, message: error.message } }
      return { ok: false, error: { code: 'internal_error', message: String(error?.message ?? error) } }
    }
  }
}

export function registerActions(context) {
  const { getRepos, refreshAll, jobStarted, credentialPassword } = context

  actions.handle(
    'init_repo',
    wrap(async (args) => {
      const path = requireString(args.path, 'path')
      const passwordRef = requireString(args.passwordRef, 'passwordRef')
      const password = await credentialPassword(passwordRef)
      if (!password) {
        throw new ActionError(
          'missing_credential',
          `凭据库中没有引用 "${passwordRef}" 的密码。请先在应用「凭据管理」中保存该仓库的密码，再调用 init_repo。`,
        )
      }
      const result = await api('/api/repos/init', {
        method: 'POST',
        body: { path, password, credentialRef: passwordRef, label: typeof args.label === 'string' ? args.label : '' },
      })
      await refreshAll(result.repo.id)
      return { repoId: result.repoId, appRepoId: result.repo.id, path: result.repo.path, label: result.repo.label }
    }),
  )

  actions.handle(
    'backup_directory',
    wrap(async (args) => {
      const repoKey = requireString(args.repo, 'repo')
      const source = requireString(args.source, 'source')
      const tags = optionalStrings(args.tags, 'tags')
      let repos = getRepos()
      let repo
      try {
        repo = resolveRepo(repos, repoKey)
      } catch (error) {
        repos = await refreshAll()
        repo = resolveRepo(repos, repoKey)
      }
      const password = await requirePassword(repo)
      const result = await api(`/api/repos/${repo.id}/backup`, {
        method: 'POST',
        body: { source, tags, password },
      })
      if (jobStarted) jobStarted(result.job)
      return { jobId: result.jobId, repoId: repo.id, state: result.job?.state ?? 'running', source }
    }),
  )

  actions.handle(
    'list_snapshots',
    wrap(async (args) => {
      const repoKey = requireString(args.repo, 'repo')
      let repos = getRepos()
      let repo
      try {
        repo = resolveRepo(repos, repoKey)
      } catch (error) {
        repos = await refreshAll()
        repo = resolveRepo(repos, repoKey)
      }
      const password = await requirePassword(repo)
      const result = await api(`/api/repos/${repo.id}/snapshots`, { method: 'POST', body: { password } })
      return result.snapshots.map((snapshot) => ({
        id: snapshot.id,
        shortId: snapshot.shortId,
        time: snapshot.time,
        host: snapshot.hostname,
        tags: snapshot.tags,
        paths: snapshot.paths,
        summary: snapshot.summary,
      }))
    }),
  )

  actions.handle(
    'restore_file',
    wrap(async (args) => {
      const repoKey = requireString(args.repo, 'repo')
      const snapshot = requireString(args.snapshot, 'snapshot')
      const file = requireString(args.file, 'file')
      const target = requireString(args.target, 'target')
      let repos = getRepos()
      let repo
      try {
        repo = resolveRepo(repos, repoKey)
      } catch (error) {
        repos = await refreshAll()
        repo = resolveRepo(repos, repoKey)
      }
      const password = await requirePassword(repo)
      const result = await api(`/api/repos/${repo.id}/restore`, {
        method: 'POST',
        body: { snapshot, file, target, password },
      })
      return { restoredPath: result.restoredPath, bytes: result.bytes, snapshot, file, target }
    }),
  )
}
