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
  domStar: boolean
  dowStar: boolean
}

function parseCronField(field: string, min: number, max: number, map?: (n: number) => number): Set<number> {
  const out = new Set<number>()
  for (const part of field.split(",")) {
    const item = part.trim()
    if (!item) throw new Error(`empty cron field part in '${field}'`)
    if (!/^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/.test(item)) throw new Error(`invalid cron field item '${item}'`)
    const slash = item.indexOf("/")
    const base = slash >= 0 ? item.slice(0, slash) : item
    const step = slash >= 0 ? Number(item.slice(slash + 1)) : 1
    if (!Number.isInteger(step) || step <= 0) throw new Error(`invalid cron step '${item}'`)
    let start = min
    let end = max
    if (base !== "*") {
      const m = /^(\d+)(?:-(\d+))?$/.exec(base)
      if (!m) throw new Error(`invalid cron value '${item}'`)
      start = Number(m[1])
      end = m[2] !== undefined ? Number(m[2]) : slash >= 0 ? max : start
      if (start > end) throw new Error(`invalid cron range '${item}'`)
    }
    for (let n = start; n <= end; n += step) {
      if (n < min || n > max) {
        if (map && n === 7) {
          // day-of-week 7 is Sunday, mapped to 0 below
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
    domStar: dom.startsWith("*"),
    dowStar: dow.startsWith("*"),
  }
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
let formatterCache = new Map<string, Intl.DateTimeFormat>()

function partsFor(
  t: number,
  tz?: string,
): { year: number; minute: number; hour: number; day: number; month: number; dow: number } {
  if (tz && (tz.toUpperCase() === "UTC" || tz === "Etc/UTC")) {
    const d = new Date(t)
    return {
      year: d.getUTCFullYear(),
      minute: d.getUTCMinutes(),
      hour: d.getUTCHours(),
      day: d.getUTCDate(),
      month: d.getUTCMonth() + 1,
      dow: d.getUTCDay(),
    }
  }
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
      year: Number(get("year")),
      minute: Number(get("minute")),
      hour,
      day: Number(get("day")),
      month: Number(get("month")),
      dow: WEEKDAY_INDEX[get("weekday")] ?? 0,
    }
  }
  const d = new Date(t)
  return { year: d.getFullYear(), minute: d.getMinutes(), hour: d.getHours(), day: d.getDate(), month: d.getMonth() + 1, dow: d.getDay() }
}

// Resolve a local wall-clock time in the target timezone to a UTC timestamp, handling DST offsets.
// For ambiguous fall-back times, returns the earliest matching instant; for nonexistent spring-forward times,
// returns the first valid instant whose local wall time is at/after the requested one.
function wallToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tz?: string,
): number {
  if (!tz) return new Date(year, month - 1, day, hour, minute, 0).getTime()
  if (tz.toUpperCase() === "UTC" || tz === "Etc/UTC") return Date.UTC(year, month - 1, day, hour, minute, 0)
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0)
  const offsetAt = (t: number): number => {
    const p = partsFor(t, tz)
    const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0)
    return wall - Math.floor(t / 60000) * 60000
  }
  const offsets = new Set<number>()
  for (const probe of [guess - 2 * 86400000, guess - 86400000, guess, guess + 86400000, guess + 2 * 86400000]) {
    offsets.add(offsetAt(probe))
  }
  let best: number | null = null
  for (const off of offsets) {
    const cand = guess - off
    const p = partsFor(cand, tz)
    if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) {
      if (best === null || cand < best) best = cand
    }
  }
  if (best !== null) return best
  const cmp = (t: number): number => {
    const p = partsFor(t, tz)
    return (
      (p.year - year) * 525600 + (p.month - month) * 43200 + (p.day - day) * 1440 + (p.hour - hour) * 60 + (p.minute - minute)
    )
  }
  let t = Math.floor((guess - offsetAt(guess)) / 60000) * 60000
  let guard = 0
  while (guard++ < 3200 && cmp(t) < 0) t += 60000
  while (cmp(t - 60000) >= 0) t -= 60000
  return t
}

function addLocalDays(p: { year: number; month: number; day: number }, delta: number): { year: number; month: number; day: number } {
  const dt = new Date(Date.UTC(p.year, p.month - 1, p.day + delta))
  return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() }
}

function nextLocalMidnight(t: number, tz: string | undefined): number {
  const p = partsFor(t, tz)
  const d = addLocalDays(p, 1)
  const target = tz ? wallToUtc(d.year, d.month, d.day, 0, 0, tz) : new Date(d.year, d.month - 1, d.day, 0, 0, 0).getTime()
  return target > t ? target : t + 60000
}

function cronDayMatches(spec: CronSpec, p: { day: number; dow: number }): boolean {
  const domOk = spec.doms.has(p.day)
  const dowOk = spec.dows.has(p.dow)
  // Vixie-style: when both day fields are restricted, either may match; if either starts with `*`, both must match.
  if (!spec.domStar && !spec.dowStar) return domOk || dowOk
  return domOk && dowOk
}

function cronMatches(spec: CronSpec, p: { minute: number; hour: number; day: number; month: number; dow: number }): boolean {
  if (!spec.minutes.has(p.minute) || !spec.hours.has(p.hour) || !spec.months.has(p.month)) return false
  return cronDayMatches(spec, p)
}

function domCanMatch(spec: CronSpec): boolean {
  const maxDays = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  for (const m of spec.months) {
    for (const d of spec.doms) {
      if (d <= maxDays[m - 1]) return true
    }
  }
  return false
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
  // If day-of-week is a wildcard and the restricted day-of-month/month combination is impossible, stop early.
  if (spec.dowStar && !domCanMatch(spec)) return null
  const minutes = [...spec.minutes].sort((a, b) => a - b)
  const hours = [...spec.hours].sort((a, b) => a - b)
  let t = Math.floor(afterTs / 60000) * 60000 + 60000
  const end = afterTs + (366 * 8 + 3) * 86400000
  let guard = 0
  while (t <= end && guard++ < 3_000_000) {
    const p = partsFor(t, tz)
    const intoDay = (p.hour * 60 + p.minute) * 60000 + (t % 60000)
    if (!spec.months.has(p.month) || !cronDayMatches(spec, p)) {
      // Jump to the start of the next local calendar day (not a fixed 24h, which DST would misalign).
      t = nextLocalMidnight(t, tz)
      continue
    }
    if (!spec.hours.has(p.hour)) {
      const nextHour = hours.find((h) => h > p.hour)
      if (nextHour === undefined) {
        t = nextLocalMidnight(t, tz)
      } else {
        const target = tz
          ? wallToUtc(p.year, p.month, p.day, nextHour, 0, tz)
          : new Date(p.year, p.month - 1, p.day, nextHour, 0, 0).getTime()
        if (target > t) t = target
        else t += Math.max(60000, (nextHour - p.hour) * 3600000 - p.minute * 60000 - (t % 60000))
      }
      continue
    }
    const nextMin = minutes.find((m) => m >= p.minute)
    if (nextMin === undefined) {
      t += Math.max(60000, (60 - p.minute) * 60000 - (t % 60000))
      continue
    }
    if (nextMin === p.minute) {
      if (t > afterTs && cronMatches(spec, p)) return t
      t += 60000
      continue
    }
    {
      const target = tz
        ? wallToUtc(p.year, p.month, p.day, p.hour, nextMin, tz)
        : new Date(p.year, p.month - 1, p.day, p.hour, nextMin, 0).getTime()
      if (target > t) t = target
      else t += (nextMin - p.minute) * 60000
    }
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
      if (!next) return { ok: false, error: "cron expression has no occurrence in the next eight years" }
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
