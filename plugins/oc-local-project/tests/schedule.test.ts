import { describe, expect, test } from "bun:test"
import { nextCronAfter, nextDueFromTrigger, nextSlotAfter, normalizeTrigger, parseCron, parseDurationMs } from "../schedule"

describe("duration parsing", () => {
  test("parses common durations", () => {
    expect(parseDurationMs("15 minutes")).toBe(15 * 60000)
    expect(parseDurationMs("every 2 hours")).toBe(2 * 3600000)
    expect(parseDurationMs("30s")).toBe(30000)
    expect(parseDurationMs("1 day")).toBe(86400000)
    expect(parseDurationMs(5000)).toBe(5000)
    expect(parseDurationMs("0 minutes")).toBeNull()
    expect(parseDurationMs("soon")).toBeNull()
  })
})

describe("cron", () => {
  test("parses fields and finds weekday mornings in a time zone", () => {
    const spec = parseCron("0 9 * * 1-5")
    expect([...spec.minutes]).toEqual([0])
    expect([...spec.hours]).toEqual([9])
    // 2026-01-02 is a Friday. 08:30 UTC -> 09:00 UTC same day.
    const fri = Date.UTC(2026, 0, 2, 8, 30)
    const next = nextCronAfter("0 9 * * 1-5", "UTC", fri)
    expect(next).toBe(Date.UTC(2026, 0, 2, 9, 0))
    // 09:00 on Friday -> next is Monday 09:00.
    const after = nextCronAfter("0 9 * * 1-5", "UTC", Date.UTC(2026, 0, 2, 9, 0))
    expect(after).toBe(Date.UTC(2026, 0, 5, 9, 0))
  })

  test("supports steps, lists, and Sunday as 7", () => {
    const spec = parseCron("*/15 8,20 * * 7")
    expect([...spec.minutes]).toEqual([0, 15, 30, 45])
    expect([...spec.hours]).toEqual([8, 20])
    expect([...spec.dows]).toEqual([0])
    const next = nextCronAfter("*/15 8,20 * * 7", "UTC", Date.UTC(2026, 0, 1, 0, 0))
    expect(next).toBe(Date.UTC(2026, 0, 4, 8, 0))
  })

  test("treats star-prefixed day fields as wildcards for Vixie combination", () => {
    // 2026-01-02 is Friday; with `*/1` in day-of-month the weekday restriction must still apply.
    const next = nextCronAfter("0 9 */1 * 1-5", "UTC", Date.UTC(2026, 0, 2, 10, 0))
    expect(next).toBe(Date.UTC(2026, 0, 5, 9, 0))
    // Both day fields restricted: either may match (OR).
    const either = nextCronAfter("0 9 15 * 1", "UTC", Date.UTC(2026, 0, 2, 10, 0))
    expect(either).toBe(Date.UTC(2026, 0, 5, 9, 0))
  })

  test("finds a leap-day schedule years ahead and rejects impossible dates", () => {
    const next = nextCronAfter("0 0 29 2 *", "UTC", Date.UTC(2026, 11, 26, 0, 0))
    expect(next).toBe(Date.UTC(2028, 1, 29, 0, 0))
    expect(nextCronAfter("0 0 31 2 *", "UTC", Date.UTC(2026, 0, 1, 0, 0))).toBeNull()
    expect(() => parseCron("*/2/3 * * * *")).toThrow()
    expect(() => parseCron("*/1e1 * * * *")).toThrow()
  })
})

describe("trigger scheduling", () => {
  test("normalizes every, cron, at, and string triggers", () => {
    const now = Date.UTC(2026, 0, 1, 0, 0)
    const every = normalizeTrigger({ type: "every", every: "15 minutes" }, now, { minEveryMs: 60000 })
    expect(every.ok).toBe(true)
    if (every.ok) {
      expect(every.nextDueAt).toBe(now + 15 * 60000)
      expect(every.trigger.type).toBe("every")
    }
    const tooFast = normalizeTrigger({ type: "every", every: "10 seconds" }, now, { minEveryMs: 60000 })
    expect(tooFast.ok).toBe(false)
    const at = normalizeTrigger({ type: "at", at: "in 20 minutes" }, now, { requireFutureAt: true })
    expect(at.ok).toBe(true)
    if (at.ok) expect(at.nextDueAt).toBe(now + 20 * 60000)
    const past = normalizeTrigger({ type: "at", at: now - 1000 }, now, { requireFutureAt: true })
    expect(past.ok).toBe(false)
    const str = normalizeTrigger("every 2 hours", now)
    expect(str.ok).toBe(true)
    if (str.ok) expect(str.nextDueAt).toBe(now + 2 * 3600000)
    const cron = normalizeTrigger({ type: "cron", cron: "0 9 * * 1-5", tz: "UTC" }, now)
    expect(cron.ok).toBe(true)
    if (cron.ok) expect(cron.nextDueAt).toBe(Date.UTC(2026, 0, 1, 9, 0))
  })

  test("advances missed recurring slots and resumes at the next slot", () => {
    const trigger = { type: "every" as const, every: "15 minutes", intervalMs: 15 * 60000 }
    const due = Date.UTC(2026, 0, 1, 0, 0)
    // Fired 50 minutes late: one late run, next slot aligned to the original grid after now.
    const later = due + 50 * 60000
    expect(nextDueFromTrigger(trigger, due, later)).toBe(due + 60 * 60000)
    // Resume after pause with an old due in the past: next slot strictly after now.
    expect(nextSlotAfter(trigger, due, later)).toBe(due + 60 * 60000)
    // If the stored due is still in the future, resume keeps it.
    expect(nextSlotAfter(trigger, due + 5 * 60000, due)).toBe(due + 5 * 60000)
    const at = { type: "at" as const, atMs: due, at: "x" }
    expect(nextSlotAfter(at, due, later)).toBe(later)
    expect(nextDueFromTrigger(at, due, later)).toBe(due)
  })
})
