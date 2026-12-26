import { formatDuration } from "./util"

export type NormalizedTrigger =
  | { type: "every"; every: string; intervalMs: number }
  | { type: "cron"; cron: string; tz?: string }
  | { type: "at"; atMs: number; at: string }

export function parseDurationMs(input: string | number): number | null {
  if (typeof input === "number") return Number.isFinite(input) && input > 0 ? Math.floor(input) : null
  let text = String(input ?? "").trim().toLowerCase()
  if (!text) return null
  text = text.replace(/^every\s+/, "")
  const m = /^(\d+(?:\.\d+)?)\s*([a-z]+)?$/.exec(text)
  if (!m) return null
  const value = Number(m[1])
  let unit = m[2] || "ms"
  if (unit !== "ms" && unit.length > 1 && unit.endsWith("s")) unit = unit.slice(0, -1)
  const table: Record<string, number> = {
    ms: 1,
    millisecond: 1,
    s: 1000,
    sec: 1000,
    second: 1000,
    m: 60000,
    min: 60000,
    minute: 60000,
    h: 3600000,
    hr: 3600000,
    hour: 3600000,
    d: 86400000,
    day: 86400000,
    w: 604800000,
    week: 604800000,
  }
  if (unit === "mo" || unit === "month") return null
  const mult = table[unit]
  if (!mult) return null
  const ms = Math.round(value * mult)
  return ms > 0 ? ms : null
}

type CronSpec = {
  minutes: Set<number>
  hours: Set<number>
  doms: Set<number>
  months: Set<number>
  dows: Set<number>
  domRestricted: boolean
  dowRestricted: boolean
}

function parseCronField(field: string, min: number, max: number, map?: (n: number) => number): Set<number> {
  const out = new Set<number>()
  for (const part of field.split(",")) {
    const item = part.trim()
    if (!item) throw new Error(`empty cron field part in '${field}'`)
    const [rangePart, stepPart] = item.split("/")
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step <= 0) throw new Error(`invalid cron step '${item}'`)
    let start = min
    let end = max
    if (rangePart !== "*") {
      const m = /^(\d+)(?:-(\d+))?$/.exec(rangePart)
      if (!m) throw new Error(`invalid cron value '${item}'`)
      start = Number(m[1])
      end = m[2] !== undefined ? Number(m[2]) : m[2] === undefined && item.includes("/") ? max : start
      if (rangePart.includes("-")) end = Number(m[2])
      if (start > end) throw new Error(`invalid cron range '${item}'`)
    }
    for (let n = start; n <= end; n += step) {
      if (n < min || n > max) {
        if (map && (n === 7 || n === 0)) {
          // allow 7 as Sunday for day-of-week
        } else throw new Error(`cron value ${n} is out of range ${min}-${max}`)
      }
      out.add(map ? map(n) : n)
    }
  }
  if (out.size === 0) throw new Error(`cron field '${field}' matched nothing`)
  return out
}

export function parseCron(expr: string): CronSpec {
  const fields = String(expr ?? "").trim().split(/\s+/)
  if (fields.length !== 5) throw new Error("cron expression must have five fields: minute hour day-of-month month day-of-week")
  const [minute, hour, dom, month, dow] = fields
  return {
    minutes: parseCronField(minute, 0, 59),
    hours: parseCronField(hour, 0, 23),
    doms: parseCronField(dom, 1, 31),
    months: parseCronField(month, 1, 12),
    dows: parseCronField(dow, 0, 7, (n) => (n === 7 ? 0 : n)),
    domRestricted: dom !== "*",
    dowRestricted: dow !== "*",
  }
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
let formatterCache = new Map<string, Intl.DateTimeFormat>()

function partsFor(t: number, tz?: string): { minute: number; hour: number; day: number; month: number; dow: number } {
  if (tz) {
    let fmt = formatterCache.get(tz)
    if (!fmt) {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        weekday: "short",
      })
      formatterCache.set(tz, fmt)
    }
    const parts = fmt.formatToParts(new Date(t))
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ""
    const hour = Number(get("hour")) % 24
    return {
      minute: Number(get("minute")),
      hour,
      day: Number(get("day")),
      month: Number(get("month")),
      dow: WEEKDAY_INDEX[get("weekday")] ?? 0,
    }
  }
  const d = new Date(t)
  return { minute: d.getMinutes(), hour: d.getHours(), day: d.getDate(), month: d.getMonth() + 1, dow: d.getDay() }
}

function cronMatches(spec: CronSpec, p: { minute: number; hour: number; day: number; month: number; dow: number }): boolean {
  if (!spec.minutes.has(p.minute) || !spec.hours.has(p.hour) || !spec.months.has(p.month)) return false
  const domOk = spec.doms.has(p.day)
  const dowOk = spec.dows.has(p.dow)
  if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk
  if (spec.domRestricted) return domOk
  if (spec.dowRestricted) return dowOk
  return true
}

export function nextCronAfter(expr: string, tz: string | undefined, afterTs: number): number | null {
  const spec = parseCron(expr)
  if (tz) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date(afterTs))
    } catch {
      throw new Error(`unknown time zone '${tz}'`)
    }
  }
  let t = Math.floor(afterTs / 60000) * 60000 + 60000
  const limit = 370 * 24 * 60
  for (let i = 0; i < limit; i++, t += 60000) {
    const p = partsFor(t, tz)
    if (cronMatches(spec, p)) return t
  }
  return null
}

export function normalizeTrigger(
  trigger: unknown,
  now = Date.now(),
  options: { minEveryMs?: number; requireFutureAt?: boolean } = {},
): { ok: true; trigger: NormalizedTrigger; nextDueAt: number } | { ok: false; error: string } {
  let raw: any = trigger
  if (typeof raw === "string") {
    const s = raw.trim()
    if (/^every\s+/i.test(s)) raw = { type: "every", every: s.replace(/^every\s+/i, "") }
    else if (/^in\s+/i.test(s)) raw = { type: "at", at: s }
    else if (s.split(/\s+/).length === 5) raw = { type: "cron", cron: s }
    else raw = { type: "at", at: s }
  }
  if (!raw || typeof raw !== "object") return { ok: false, error: "trigger must be an object or a string" }
  const type = String(raw.type ?? "")
  if (type === "every") {
    const everyRaw = raw.every ?? raw.interval ?? raw.everyMs
    let ms: number | null = null
    if (typeof everyRaw === "number") ms = everyRaw
    else ms = parseDurationMs(String(everyRaw ?? ""))
    if (!ms) return { ok: false, error: "every trigger needs a duration such as '15 minutes' or milliseconds" }
    if (options.minEveryMs && ms < options.minEveryMs) {
      return { ok: false, error: `the shortest supported interval is ${formatDuration(options.minEveryMs)}` }
    }
    return {
      ok: true,
      trigger: { type: "every", every: formatDuration(ms), intervalMs: ms },
      nextDueAt: now + ms,
    }
  }
  if (type === "cron") {
    const cron = String(raw.cron ?? raw.expression ?? "").trim()
    if (!cron) return { ok: false, error: "cron trigger needs a cron expression" }
    const tz = raw.tz ? String(raw.tz) : undefined
    try {
      const next = nextCronAfter(cron, tz, now)
      if (!next) return { ok: false, error: "cron expression has no occurrence in the next year" }
      return { ok: true, trigger: { type: "cron", cron, ...(tz ? { tz } : {}) }, nextDueAt: next }
    } catch (err: any) {
      return { ok: false, error: `invalid cron trigger: ${err?.message ?? String(err)}` }
    }
  }
  if (type === "at") {
    let ms: number | null = null
    const rawAt = raw.at ?? raw.time ?? raw.when
    if (typeof rawAt === "number" && Number.isFinite(rawAt)) ms = rawAt
    else if (typeof rawAt === "string") {
      const s = rawAt.trim()
      if (/^in\s+/i.test(s)) {
        const d = parseDurationMs(s.replace(/^in\s+/i, ""))
        if (d) ms = now + d
      } else {
        const parsed = Date.parse(s)
        if (Number.isFinite(parsed)) ms = parsed
      }
    }
    if (!ms) return { ok: false, error: "at trigger needs a time such as 'in 20 minutes' or an ISO timestamp" }
    if (options.requireFutureAt && ms <= now) return { ok: false, error: "the requested time is already in the past" }
    return {
      ok: true,
      trigger: { type: "at", atMs: ms, at: new Date(ms).toISOString() },
      nextDueAt: ms,
    }
  }
  return { ok: false, error: "trigger type must be every, cron, or at" }
}

export function nextDueFromTrigger(trigger: NormalizedTrigger, previousDue: number | null, now: number): number | null {
  if (trigger.type === "at") return trigger.atMs
  if (trigger.type === "cron") return nextCronAfter(trigger.cron, trigger.tz, now)
  const interval = trigger.intervalMs
  let d = previousDue ?? now + interval
  if (d > now) return d
  const steps = Math.floor((now - d) / interval) + 1
  return d + steps * interval
}

export function nextSlotAfter(trigger: NormalizedTrigger, previousDue: number | null, now: number): number | null {
  if (trigger.type === "at") return trigger.atMs > now ? trigger.atMs : now
  if (trigger.type === "cron") return nextCronAfter(trigger.cron, trigger.tz, now)
  const interval = trigger.intervalMs
  if (previousDue && previousDue > now) return previousDue
  let d = previousDue ?? now
  if (d <= now) {
    const steps = Math.floor((now - d) / interval) + 1
    d = d + steps * interval
  }
  return d
}

export function triggerText(trigger: NormalizedTrigger): string {
  if (trigger.type === "every") return `every ${trigger.every}`
  if (trigger.type === "cron") return `cron ${trigger.cron}${trigger.tz ? ` (${trigger.tz})` : ""}`
  return `at ${trigger.at}`
}
