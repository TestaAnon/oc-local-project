import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/")
}

export function absPath(p: string): string {
  return toPosix(path.resolve(p))
}

export function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

export function defaultDataDir(): string {
  if (process.env.OPENCODE_DATA_DIR) return absPath(process.env.OPENCODE_DATA_DIR)
  if (process.platform === "win32") return toPosix(path.join(os.homedir(), ".local", "share", "opencode"))
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return toPosix(path.join(base, "opencode"))
}

export function projectsRoot(dataDir: string): string {
  return path.join(dataDir, "local-projects")
}

export function storeDirFor(dataDir: string, slug: string): string {
  return path.join(projectsRoot(dataDir), slug)
}

export function dateString(ts = Date.now()): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p)
    return true
  } catch {
    return false
  }
}

export async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory()
  } catch {
    return false
  }
}

export async function ensureDir(p: string): Promise<void> {
  await fsp.mkdir(p, { recursive: true })
}

export async function atomicWrite(file: string, content: string): Promise<void> {
  await ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  await fsp.writeFile(tmp, content, "utf8")
  try {
    await fsp.rename(tmp, file)
  } catch {
    await fsp.writeFile(file, content, "utf8")
    await fsp.rm(tmp, { force: true }).catch(() => {})
  }
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await fsp.readFile(file, "utf8")
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export async function readText(file: string): Promise<string | null> {
  try {
    return await fsp.readFile(file, "utf8")
  } catch {
    return null
  }
}

interface LockInfo {
  exists: boolean
  token?: string
  at?: number
  mtimeMs?: number
}

async function readLockInfo(lockPath: string): Promise<LockInfo> {
  try {
    const st = await fsp.stat(lockPath)
    let token: string | undefined
    let at: number | undefined
    try {
      const parsed = JSON.parse(await fsp.readFile(lockPath, "utf8"))
      if (typeof parsed?.token === "string") token = parsed.token
      if (typeof parsed?.at === "number") at = parsed.at
    } catch {}
    return { exists: true, token, at, mtimeMs: st.mtimeMs }
  } catch {
    return { exists: false }
  }
}

function lockIsStale(info: LockInfo, staleMs: number, now: number): boolean {
  if (!info.exists) return false
  const mtimeOld = typeof info.mtimeMs === "number" && now - info.mtimeMs > staleMs
  const atOld = !info.at || now - info.at > staleMs
  return mtimeOld && atOld
}

async function tryReclaimLock(lockPath: string, staleMs: number): Promise<void> {
  const reclaimPath = `${lockPath}.reclaim`
  let reclaim: fsp.FileHandle | null = null
  try {
    reclaim = await fsp.open(reclaimPath, "wx")
    await reclaim.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8")
  } catch (err: any) {
    if (err?.code === "EEXIST") {
      try {
        const st = await fsp.stat(reclaimPath)
        if (Date.now() - st.mtimeMs > 30000) await fsp.rm(reclaimPath, { force: true }).catch(() => {})
      } catch {}
    }
    return
  }
  try {
    const info = await readLockInfo(lockPath)
    if (info.exists && lockIsStale(info, staleMs, Date.now())) {
      await fsp.rm(lockPath, { force: true }).catch(() => {})
    }
  } finally {
    try {
      await reclaim.close()
    } catch {}
    await fsp.rm(reclaimPath, { force: true }).catch(() => {})
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 60000
  const staleMs = options.staleMs ?? 180000
  await ensureDir(path.dirname(lockPath))
  const token = crypto.randomBytes(12).toString("hex")
  const start = Date.now()
  let handle: fsp.FileHandle | null = null
  while (!handle) {
    try {
      handle = await fsp.open(lockPath, "wx")
      await handle.writeFile(JSON.stringify({ token, pid: process.pid, at: Date.now() }), "utf8")
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err
      const info = await readLockInfo(lockPath)
      if (info.exists && lockIsStale(info, staleMs, Date.now())) await tryReclaimLock(lockPath, staleMs)
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for lock ${lockPath}`)
      await sleep(25 + Math.floor(Math.random() * 25))
    }
  }
  const heartbeatMs = Math.max(1000, Math.min(15000, Math.floor(staleMs / 4)))
  const heartbeat = setInterval(async () => {
    try {
      const raw = await fsp.readFile(lockPath, "utf8")
      const parsed = JSON.parse(raw)
      if (parsed?.token === token) {
        const now = new Date()
        await fsp.utimes(lockPath, now, now).catch(() => {})
      }
    } catch {}
  }, heartbeatMs)
  ;(heartbeat as any).unref?.()
  try {
    return await fn()
  } finally {
    clearInterval(heartbeat as any)
    try {
      await handle.close()
    } catch {}
    try {
      const parsed = JSON.parse(await fsp.readFile(lockPath, "utf8"))
      if (parsed?.token === token) await fsp.rm(lockPath, { force: true }).catch(() => {})
    } catch {}
  }
}

const RESERVED_SLUGS = new Set(["list", "new", "archive", "unarchive"])
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function normalizeSlug(input: string): string {
  return String(input ?? "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
}

export function validateSlug(input: string): { ok: true; slug: string } | { ok: false; error: string } {
  const slug = normalizeSlug(input)
  if (!slug) return { ok: false, error: "The project name has no letters or digits after normalization." }
  if (RESERVED_SLUGS.has(slug)) return { ok: false, error: `The project name '${slug}' is reserved.` }
  if (WINDOWS_RESERVED.test(slug)) return { ok: false, error: `The project name '${slug}' is a reserved device name.` }
  return { ok: true, slug }
}

export function slugFromPath(input: string): string {
  const normalized = normalizeSlug(input)
  return normalized || "project"
}

export function randomToken(prefix: string, bytes = 5): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString("hex")}`
}

export function truncate(s: string, max: number): string {
  if (!s) return ""
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)) + "…"
}

export function formatDuration(ms: number): string {
  if (ms % 86400000 === 0) return `${ms / 86400000} day${ms / 86400000 === 1 ? "" : "s"}`
  if (ms % 3600000 === 0) return `${ms / 3600000} hour${ms / 3600000 === 1 ? "" : "s"}`
  if (ms % 60000 === 0) return `${ms / 60000} minute${ms / 60000 === 1 ? "" : "s"}`
  if (ms % 1000 === 0) return `${ms / 1000} second${ms / 1000 === 1 ? "" : "s"}`
  return `${Math.round(ms / 1000)} seconds`
}

export function timestampText(ts: number | null | undefined): string {
  if (!ts) return ""
  const d = new Date(ts)
  return d.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC")
}
