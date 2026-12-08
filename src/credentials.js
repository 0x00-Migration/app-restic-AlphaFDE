// Credential store. On Dopame OS this is the app's private folder via acde:fs
// ($XDG_DATA_HOME/acde/files/<app id>/credentials.json); a plain browser preview
// falls back to localStorage so the same page still runs there.
const FILE = 'credentials.json'
const FALLBACK_KEY = 'restic-backup.credentials'

let fsModule
let cache = null

async function getFs() {
  if (fsModule !== undefined) return fsModule
  try {
    fsModule = (await import('acde:fs')).fs
  } catch {
    fsModule = null
  }
  return fsModule
}

function emptyStore() {
  return { version: 1, entries: {} }
}

function normalize(value) {
  if (!value || typeof value !== 'object' || !value.entries || typeof value.entries !== 'object') return emptyStore()
  const entries = {}
  for (const [ref, entry] of Object.entries(value.entries)) {
    if (entry && typeof entry.password === 'string') {
      entries[ref] = {
        password: entry.password,
        label: typeof entry.label === 'string' ? entry.label : '',
        createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
      }
    }
  }
  return { version: 1, entries }
}

async function readStore() {
  if (cache) return cache
  const fs = await getFs()
  if (fs) {
    try {
      const { text } = await fs.readText('private', FILE)
      cache = normalize(JSON.parse(text))
      return cache
    } catch {
      cache = emptyStore()
      return cache
    }
  }
  try {
    cache = normalize(JSON.parse(localStorage.getItem(FALLBACK_KEY) ?? 'null'))
  } catch {
    cache = emptyStore()
  }
  return cache
}

async function writeStore(store) {
  cache = store
  const fs = await getFs()
  if (fs) {
    await fs.writeFile('private', FILE, JSON.stringify(store, null, 2), { mkdirs: true })
    return
  }
  localStorage.setItem(FALLBACK_KEY, JSON.stringify(store))
}

export async function listCredentials() {
  const store = await readStore()
  return Object.entries(store.entries)
    .map(([ref, entry]) => ({ ref, label: entry.label, createdAt: entry.createdAt, updatedAt: entry.updatedAt }))
    .sort((a, b) => a.ref.localeCompare(b.ref))
}

export async function saveCredential(ref, password, label = '') {
  const cleanRef = String(ref ?? '').trim()
  if (!cleanRef) throw new Error('引用名称不能为空。')
  if (!password) throw new Error('密码不能为空。')
  const store = await readStore()
  const existing = store.entries[cleanRef]
  store.entries[cleanRef] = {
    password,
    label: String(label ?? '').trim(),
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: existing ? new Date().toISOString() : null,
  }
  await writeStore(store)
}

export async function getCredential(ref) {
  const cleanRef = String(ref ?? '').trim()
  if (!cleanRef) return null
  const store = await readStore()
  return store.entries[cleanRef]?.password ?? null
}

export async function deleteCredential(ref) {
  const store = await readStore()
  if (!store.entries[ref]) return
  delete store.entries[ref]
  await writeStore(store)
}

export async function credentialExists(ref) {
  return (await getCredential(ref)) !== null
}

// Session-only passwords (the user did not ask to remember them).
const session = new Map()

export function setSessionPassword(repoId, password) {
  if (password) session.set(repoId, password)
  else session.delete(repoId)
}

export function getSessionPassword(repoId) {
  return session.get(repoId) ?? null
}

export async function passwordForRepo(repo) {
  if (!repo) return null
  const fromSession = session.get(repo.id)
  if (fromSession) return fromSession
  return await getCredential(repo.credentialRef || repo.path)
}

export async function passwordSource(repo) {
  if (!repo) return null
  if (await getCredential(repo.credentialRef || repo.path)) return 'stored'
  if (session.has(repo.id)) return 'session'
  return null
}
