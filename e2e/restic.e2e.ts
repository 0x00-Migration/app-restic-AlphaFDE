// End-to-end tests for Restic 备份. Elements are found by role and accessible name,
// the same way the Dopame OS supervisor operates the app.
import { test, expect, type AppWindow } from 'acdev/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const PASSWORD = 'e2e-password-123'

async function makeSource(home: string): Promise<string> {
  const src = join(home, 'source')
  await mkdir(join(src, 'sub'), { recursive: true })
  await writeFile(join(src, 'a.txt'), 'alpha\n')
  await writeFile(join(src, 'sub', 'b.txt'), 'beta\n')
  return src
}

async function initRepo(app: AppWindow, home: string, name = 'repo', label = '测试仓库'): Promise<string> {
  const repoPath = join(home, name)
  await mkdir(repoPath, { recursive: true })
  await app.getByRole('button', { name: /初始化第一个仓库|^新建$/ }).first().click()
  await app.getByRole('textbox', { name: '仓库目录' }).fill(repoPath)
  await app.getByRole('textbox', { name: '仓库名称（可选）' }).fill(label)
  await app.getByRole('textbox', { name: '仓库密码' }).fill(PASSWORD)
  await app.getByRole('textbox', { name: '确认密码' }).fill(PASSWORD)
  await app.getByRole('button', { name: '初始化仓库' }).click()
  await expect(app.getByText(/初始化成功/)).toBeVisible({ timeout: 30000 })
  return repoPath
}

async function runBackup(app: AppWindow, source: string, tags = ''): Promise<void> {
  await app.getByRole('textbox', { name: '源目录' }).fill(source)
  if (tags) await app.getByRole('textbox', { name: /标签/ }).fill(tags)
  await app.getByRole('button', { name: '开始备份' }).click()
  await expect(app.getByRole('heading', { name: /备份完成|备份失败/ })).toBeVisible({ timeout: 60000 })
  await expect(app.getByRole('heading', { name: '备份完成' })).toBeVisible()
  await expect(app.getByText(/备份完成，快照 ID：/)).toBeVisible()
}

async function openSnapshots(app: AppWindow): Promise<void> {
  await app.getByRole('button', { name: /^快照$/ }).click()
  await expect(app.getByRole('table', { name: '快照列表' })).toBeVisible({ timeout: 30000 })
  await expect(app.getByRole('button', { name: /浏览快照/ }).first()).toBeVisible()
}

async function repoId(app: AppWindow): Promise<string> {
  return await app.evaluate<string>('fetch("/api/repos").then(r=>r.json()).then(d=>d.repos[0].id)')
}

test('初始仓库、备份、浏览快照并恢复一个文件', { timeout: 150000 }, async ({ app, home }) => {
  const window = app!
  const source = await makeSource(home)
  await initRepo(window, home)

  await expect(window.getByText(/仓库 ID：/)).toBeVisible()
  await runBackup(window, source, 'daily, e2e')

  await openSnapshots(window)
  await window.getByRole('button', { name: /浏览快照/ }).first().click()
  await expect(window.getByRole('heading', { name: /浏览快照/ })).toBeVisible()
  await window.getByRole('button', { name: /sub/ }).click()
  await expect(window.getByRole('button', { name: '恢复 b.txt' })).toBeVisible()
  await window.getByRole('button', { name: '恢复 b.txt' }).click()

  const restoreDir = join(home, 'restore')
  await window.getByRole('textbox', { name: '目标目录' }).fill(restoreDir)
  await window.getByRole('button', { name: '开始恢复' }).click()
  await expect(window.getByText('恢复完成。')).toBeVisible({ timeout: 30000 })
  await expect(window.getByText(/home\/restore\//)).toBeVisible()
  expect(await readFile(`${restoreDir}${source}/sub/b.txt`, 'utf8')).toBe('beta\n')
})

test('四个 actions 都能真正完成对应操作', { timeout: 150000 }, async ({ app, acde, home }) => {
  const window = app!
  const source = await makeSource(home)
  await initRepo(window, home, 'repo-actions')
  await runBackup(window, source)
  const id = await repoId(window)

  const list = await acde.action('restic-backup', 'list_snapshots', { repo: id })
  expect(list.ok).toBe(true)
  const snapshots = list.output as { id: string; shortId: string; tags: string[] }[]
  expect(Array.isArray(snapshots)).toBe(true)
  expect(snapshots.length).toBe(1)

  const backup = await acde.action('restic-backup', 'backup_directory', { repo: id, source, tags: ['action'] })
  expect(backup.ok).toBe(true)
  const backupOut = backup.output as { jobId: string }
  expect(backupOut.jobId).toMatch(/^job-/)
  await expect
    .poll(
      async () => {
        const answer = await acde.action('restic-backup', 'list_snapshots', { repo: id })
        return Array.isArray(answer.output) ? (answer.output as unknown[]).length : 0
      },
      { timeout: 60000 },
    )
    .toBe(2)

  const target = join(home, 'restore-action')
  const restore = await acde.action('restic-backup', 'restore_file', {
    repo: id,
    snapshot: snapshots[0].id,
    file: `${source}/a.txt`,
    target,
  })
  expect(restore.ok).toBe(true)
  const restored = restore.output as { restoredPath: string; bytes: number }
  expect(restored.bytes).toBe(6)
  expect(await readFile(`${target}${source}/a.txt`, 'utf8')).toBe('alpha\n')

  // Save a credential through the UI, then let the init_repo action use it.
  const ref = join(home, 'repo-from-action')
  await window.getByRole('button', { name: '凭据管理' }).click()
  await window.getByRole('textbox', { name: '引用名称' }).fill(ref)
  await window.getByRole('textbox', { name: '密码' }).fill('action-password-456')
  await window.getByRole('button', { name: '保存凭据' }).click()
  const credentialsDialog = window.getByRole('dialog', { name: '凭据管理' })
  await expect(credentialsDialog.getByText(/凭据「.*」已保存到应用私有存储/)).toBeVisible()
  await window.getByRole('button', { name: '关闭' }).click()

  const init = await acde.action('restic-backup', 'init_repo', { path: ref, passwordRef: ref })
  expect(init.ok).toBe(true)
  const initOut = init.output as { repoId: string; appRepoId: string }
  expect(initOut.repoId).toMatch(/^[0-9a-f]{64}$/)
  expect(initOut.appRepoId).toMatch(/^repo-/)
})

test('快照对比、保留策略、完整性检查、备份计划与提醒', { timeout: 180000 }, async ({ app, home }) => {
  const window = app!
  const source = await makeSource(home)
  await initRepo(window, home, 'repo-tools')
  await runBackup(window, source, 'first')

  await writeFile(join(source, 'a.txt'), 'alpha changed\n')
  await writeFile(join(source, 'c.txt'), 'gamma\n')
  await runBackup(window, source, 'second')

  // diff
  await window.getByRole('button', { name: /^快照对比$/ }).click()
  await expect(window.getByRole('button', { name: '比较快照' })).toBeEnabled({ timeout: 30000 })
  await window.getByRole('button', { name: '比较快照' }).click()
  await expect(window.getByRole('table', { name: '快照差异列表' })).toBeVisible({ timeout: 30000 })
  await expect(window.getByRole('cell', { name: '新增' })).toBeVisible()
  await expect(window.getByRole('cell', { name: '修改' })).toBeVisible()
  await expect(window.getByText(`${source}/c.txt`)).toBeVisible()

  // retention preview, then confirm
  await window.getByRole('button', { name: /^保留策略$/ }).click()
  await window.getByRole('spinbutton', { name: '保留每日快照数' }).fill('1')
  await window.getByRole('spinbutton', { name: '保留每周快照数' }).fill('0')
  await window.getByRole('spinbutton', { name: '保留每月快照数' }).fill('0')
  await window.getByRole('button', { name: '预演保留策略' }).click()
  await expect(window.getByText(/将删除 1 个快照/)).toBeVisible({ timeout: 30000 })
  await window.getByRole('button', { name: /执行删除（1 个快照）/ }).click()
  await expect(window.getByRole('dialog', { name: '确认删除快照' })).toBeVisible()
  await window.getByRole('button', { name: '确认删除' }).click()
  await expect(window.getByText(/保留策略已执行，删除 1 个快照/)).toBeVisible({ timeout: 30000 })

  // integrity check
  await window.getByRole('button', { name: /^完整性检查$/ }).click()
  await window.getByRole('button', { name: '开始检查' }).click()
  await expect(window.getByRole('heading', { name: /检查完成|检查失败/ })).toBeVisible({ timeout: 90000 })
  await expect(window.getByRole('heading', { name: '检查完成' })).toBeVisible()
  await expect(window.getByText('检查完成：未发现错误。')).toBeVisible()

  // schedule: save, run once, then move the page clock forward to see the reminder
  await window.getByRole('button', { name: /^备份计划$/ }).click()
  await window.getByRole('checkbox', { name: '启用定时备份' }).check()
  await window.getByRole('spinbutton', { name: /超过多少天未备份/ }).fill('1')
  await window.getByRole('button', { name: '保存计划' }).click()
  await expect(window.getByText('每日 09:00（应用打开时检查）')).toBeVisible({ timeout: 30000 })
  await window.getByRole('button', { name: '立即执行计划备份' }).click()
  await expect(window.getByRole('heading', { name: /备份完成|备份失败/ })).toBeVisible({ timeout: 60000 })
  await expect(window.getByRole('heading', { name: '备份完成' })).toBeVisible()

  await window.clock.install({ time: '2030-01-01T00:00:00Z' })
  await window.getByRole('button', { name: /^备份$/ }).click()
  await expect(window.getByText(/天未备份/)).toBeVisible()
  await expect(window.getByText('备份提醒')).toBeVisible()
})
