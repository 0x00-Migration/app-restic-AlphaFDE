// Fetch the restic release binaries used by this app into vendor/restic/<platform>/restic.
// Usage: bun scripts/fetch-tools.mjs [--version 0.20.0]
// Verifies every download against the release's SHA256SUMS file.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

const VERSION = (() => {
  const i = process.argv.indexOf('--version')
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : '0.20.0'
})()

const TARGETS = [
  { asset: `restic_${VERSION}_darwin_arm64.bz2`, dir: 'darwin-arm64' },
  { asset: `restic_${VERSION}_darwin_amd64.bz2`, dir: 'darwin-amd64' },
  { asset: `restic_${VERSION}_linux_amd64.bz2`, dir: 'linux-amd64' },
  { asset: `restic_${VERSION}_linux_arm64.bz2`, dir: 'linux-arm64' },
]

const base = `https://github.com/restic/restic/releases/download/v${VERSION}`
const root = dirname(dirname(new URL(import.meta.url).pathname))

async function download(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function bunzip(bytes) {
  const result = spawnSync('bzip2', ['-dc'], { input: bytes, maxBuffer: 256 * 1024 * 1024 })
  if (result.status !== 0) {
    throw new Error(`bzip2 failed: ${result.stderr?.toString() || result.error?.message}; install bzip2 or decompress the .bz2 manually`)
  }
  return result.stdout
}

const sumsText = new TextDecoder().decode(await download(`${base}/SHA256SUMS`))
const sums = new Map(
  sumsText.split('\n').filter(Boolean).map((line) => {
    const [hash, name] = line.trim().split(/\s+/)
    return [name, hash]
  }),
)
const tmp = await mkdtemp(join(tmpdir(), 'restic-fetch-'))
try {
  for (const target of TARGETS) {
    const expected = sums.get(target.asset)
    if (!expected) throw new Error(`${target.asset} is not listed in SHA256SUMS`)
    console.log(`fetch ${target.asset}`)
    const bytes = await download(`${base}/${target.asset}`)
    const actual = sha256(bytes)
    if (actual !== expected) throw new Error(`${target.asset}: sha256 mismatch (expected ${expected}, got ${actual})`)
    const binary = bunzip(bytes)
    const outDir = join(root, 'vendor', 'restic', target.dir)
    await mkdir(outDir, { recursive: true })
    const out = join(outDir, 'restic')
    await writeFile(out, binary)
    await chmod(out, 0o755)
    console.log(`  ✓ vendor/restic/${target.dir}/restic (sha256 ${actual})`)
  }
  await writeFile(
    join(root, 'vendor', 'restic', 'VERSION'),
    `restic ${VERSION}\nsource: ${base}\nlicense: BSD-2-Clause\nfetched-with: scripts/fetch-tools.mjs\n`,
  )
  console.log(`done: restic ${VERSION}`)
} finally {
  await rm(tmp, { recursive: true, force: true })
}
