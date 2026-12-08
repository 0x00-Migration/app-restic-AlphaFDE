// Responsive check: the same flows at a phone width, then a desktop width.
// Every interactive element is found by role and accessible name.
import { test, expect, type AppWindow } from 'acdev/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PASSWORD = 'responsive-password-123'
// Not under the project: a dev session reloads when project files change, which
// would reset the page mid-test.
const SHOTS = join(tmpdir(), 'restic-responsive-shots')

async function metrics(app: AppWindow): Promise<{ innerWidth: number; scrollWidth: number }> {
  return await app.evaluate<{ innerWidth: number; scrollWidth: number }>(
    '({ innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth })',
  )
}

test('移动端 390×844 与桌面 1440×900 均无横向溢出', { timeout: 180000 }, async ({ app, home, acde }) => {
  const window = app!
  await mkdir(SHOTS, { recursive: true })
  await window.resize(390, 844)

  const source = join(home, 'source')
  await mkdir(join(source, 'notes'), { recursive: true })
  await writeFile(join(source, 'README.md'), '# 移动端演示\n')
  await writeFile(join(source, 'notes', '待办.md'), '- 备份\n- 恢复\n')

  await window.getByRole('button', { name: /初始化第一个仓库|^新建$/ }).first().click()
  await window.getByRole('textbox', { name: '仓库目录' }).fill(join(home, 'repo'))
  await window.getByRole('textbox', { name: '仓库名称（可选）' }).fill('移动端仓库')
  await window.getByRole('textbox', { name: '仓库密码' }).fill(PASSWORD)
  await window.getByRole('textbox', { name: '确认密码' }).fill(PASSWORD)
  await window.getByRole('button', { name: '初始化仓库' }).click()
  await expect(window.getByText(/初始化成功/)).toBeVisible({ timeout: 30000 })
  const afterInit = await metrics(window)
  expect(afterInit.scrollWidth).toBeLessThanOrEqual(afterInit.innerWidth)

  await window.getByRole('textbox', { name: '源目录' }).fill(source)
  await window.getByRole('textbox', { name: /标签/ }).fill('移动端')
  await window.getByRole('button', { name: '开始备份' }).click()
  await expect(window.getByRole('heading', { name: '备份完成' })).toBeVisible({ timeout: 60000 })
  const afterBackup = await metrics(window)
  expect(afterBackup.scrollWidth).toBeLessThanOrEqual(afterBackup.innerWidth)
  const overflowing = await window.evaluate<number>(
    '[...document.querySelectorAll("body *")].filter((el) => el.getBoundingClientRect().right > innerWidth + 1).length',
  )
  expect(overflowing).toBe(0)
  await window.evaluate('window.scrollTo(0, 0)')
  await window.screenshot({ path: join(SHOTS, '11-mobile-backup-390.png') })
  await window.evaluate('document.querySelector("#backup-job-panel")?.scrollIntoView({ block: "center" })')
  await window.screenshot({ path: join(SHOTS, '12-mobile-backup-result-390.png') })

  await window.getByRole('button', { name: /^快照$/ }).click()
  await expect(window.getByRole('table', { name: '快照列表' })).toBeVisible({ timeout: 30000 })
  const onSnapshots = await metrics(window)
  expect(onSnapshots.scrollWidth).toBeLessThanOrEqual(onSnapshots.innerWidth)
  await window.evaluate('window.scrollTo(0, 0)')
  await window.screenshot({ path: join(SHOTS, '13-mobile-snapshots-390.png') })

  await window.resize(1440, 900)
  await expect(window.getByRole('table', { name: '快照列表' })).toBeVisible()
  const desktop = await metrics(window)
  expect(desktop.innerWidth).toBe(1440)
  expect(desktop.scrollWidth).toBeLessThanOrEqual(desktop.innerWidth)
  await window.screenshot({ path: join(SHOTS, '14-desktop-snapshots-1440.png') })

  await acde.emulate({ colorScheme: 'dark' })
  expect(await window.evaluate<boolean>("matchMedia('(prefers-color-scheme: dark)').matches")).toBe(true)
  await expect(window.getByRole('table', { name: '快照列表' })).toBeVisible()
})
