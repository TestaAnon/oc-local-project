import { describe, expect, test, afterAll } from "bun:test"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { withFileLock } from "../util"

const ROOT = path.join(os.tmpdir(), `oc-lp-util-test-${Date.now()}`)

afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {})
})

describe("file lock", () => {
  test("serializes callers and removes its own lock", async () => {
    await fsp.mkdir(ROOT, { recursive: true })
    const lock = path.join(ROOT, "serial.lock")
    const order: string[] = []
    const first = withFileLock(lock, async () => {
      order.push("first-start")
      await new Promise((r) => setTimeout(r, 80))
      order.push("first-end")
    })
    await new Promise((r) => setTimeout(r, 15))
    const second = withFileLock(lock, async () => {
      order.push("second-start")
    })
    await Promise.all([first, second])
    expect(order).toEqual(["first-start", "first-end", "second-start"])
    expect(await fsp.stat(lock).then(() => true).catch(() => false)).toBe(false)
  })

  test("reclaims a stale lock with an expired heartbeat", async () => {
    await fsp.mkdir(ROOT, { recursive: true })
    const lock = path.join(ROOT, "stale.lock")
    const old = new Date(Date.now() - 60000)
    await fsp.writeFile(lock, JSON.stringify({ token: "dead-owner", pid: 999999, at: old.getTime() }), "utf8")
    await fsp.utimes(lock, old, old)
    let ran = false
    await withFileLock(
      lock,
      async () => {
        ran = true
      },
      { timeoutMs: 5000, staleMs: 1000 },
    )
    expect(ran).toBe(true)
    expect(await fsp.stat(lock).then(() => true).catch(() => false)).toBe(false)
  })
})
