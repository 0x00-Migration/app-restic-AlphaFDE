// Restic 备份 — Dopame OS app.
// The full UI is built in src/main.js; this checkpoint wires the backend health probe.
const statusEl = document.getElementById('engine-status')
const mainEl = document.getElementById('main')

async function boot() {
  try {
    const res = await fetch('/api/health')
    const health = await res.json()
    if (health.ok) {
      statusEl.textContent = `restic ${health.restic.version} · ${health.restic.platform}`
    } else {
      statusEl.textContent = health.error?.message ?? 'restic 不可用'
    }
  } catch (error) {
    statusEl.textContent = `后端未连接：${error.message}`
  }
  mainEl.innerHTML = '<section class="panel"><h2>正在搭建</h2><p class="muted">界面与功能正在实现中。</p></section>'
}

boot()
