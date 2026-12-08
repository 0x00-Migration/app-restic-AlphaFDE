// Backend for Restic 备份. Runs the bundled restic binary; no TCP port (acdev gives the app a unix socket).
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const appData = process.env.ACDE_APP_DATA ?? join(process.env.TMPDIR ?? '/tmp', 'restic-backup-data')
const binaryName = process.platform === 'darwin' ? `darwin-${process.arch === 'arm64' ? 'arm64' : 'amd64'}` : `linux-${process.arch === 'arm64' ? 'arm64' : 'amd64'}`

function resticPath(): string {
  return join(import.meta.dir, 'vendor', 'restic', binaryName, 'restic')
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

function error(message: string, status = 400): Response {
  return json({ ok: false, error: { message } }, status)
}

async function ensureData(): Promise<void> {
  await mkdir(appData, { recursive: true })
}

async function runRestic(args: string[], password?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    const child = spawn(resticPath(), args, {
      env: { ...process.env, ...(password ? { RESTIC_PASSWORD: password } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: String(err) }))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

async function registry(): Promise<{ repos: unknown[] }> {
  await ensureData()
  const file = join(appData, 'repos.json')
  if (!existsSync(file)) return { repos: [] }
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return { repos: [] }
  }
}

async function saveRegistry(data: { repos: unknown[] }): Promise<void> {
  await ensureData()
  await writeFile(join(appData, 'repos.json'), JSON.stringify(data, null, 2))
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/api/health') {
      if (!existsSync(resticPath())) {
        return json({ ok: false, error: { message: `找不到随包 restic（${binaryName}）。运行 bun scripts/fetch-tools.mjs 获取。` } })
      }
      const result = await runRestic(['version', '--json'])
      if (result.code !== 0) return json({ ok: false, error: { message: result.stderr.trim() || 'restic 启动失败' } })
      const version = JSON.parse(result.stdout)
      return json({ ok: true, restic: { version: version.version, platform: binaryName, path: resticPath() } })
    }
    if (url.pathname === '/api/repos' && request.method === 'GET') {
      return json(await registry())
    }
    return error('not found', 404)
  },
}
