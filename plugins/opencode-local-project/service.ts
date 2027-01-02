import fsp from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import {
  absPath,
  atomicWrite,
  dateString,
  defaultDataDir,
  ensureDir,
  exists,
  formatDuration,
  isDirectory,
  normalizeSlug,
  projectsRoot,
  randomToken,
  readJson,
  readText,
  samePath,
  sleep,
  storeDirFor,
  timestampText,
  toPosix,
  truncate,
  validateSlug,
  withFileLock,
} from "./util"
import {
  type NormalizedTrigger,
  nextDueFromTrigger,
  nextSlotAfter,
  normalizeTrigger,
  parseDurationMs,
  triggerText,
} from "./schedule"
import {
  approveInitialCommit,
  currentBranch,
  deleteBranch,
  ensureExclude,
  ensureGitIdentity,
  fetchRef,
  fetchResolvedCommit,
  fileSize,
  gh,
  git,
  gitInit,
  gitToplevel,
  headSha,
  isAncestor,
  isCoordBranch,
  isGitCheckout,
  isHoldBranch,
  localBranchExists,
  prepareWorktree,
  removeWorktree,
  repoNameWithOwner,
  resolveCommit,
  resolveRemoteForOwner,
  run,
  statusPorcelain,
  switchBranch,
  worktreeList,
  writeFileEnsured,
} from "./gitops"
import {
  type PauseReason,
  type PrRef,
  type PrWatch,
  type ProjectState,
  type ReportWatch,
  type StorePaths,
  type SubscriptionWatch,
  type TaskRecord,
  type TaskStatus,
  type WatchRecord,
  type WorkerRecord,
  type WorkerRoute,
  type WorkerRuntime,
  bindingNamesStore,
  bindingPath,
  emptyState,
  listProjectSlugs,
  loadAllStates,
  loadState,
  projectBrief,
  projectSummary,
  readBindingAt,
  removeBindings,
  renderBinding,
  saveState,
  storePaths,
  taskBranchName,
  taskBrief,
  taskDisplay,
  taskIsActive,
  taskStatusBlocksWorker,
  workerDisplay,
  writeAllBindings,
  writeBinding,
} from "./state"
import { buildKickoff, buildSteerPrompt, loadTemplate } from "./kickoff"
import { legacySummary, parseLegacyStore } from "./legacy"
import { startGrokSession, type GrokClientLike, type GrokTurnResult } from "./grok"

export interface Caller {
  sessionID: string
  location: string
}

export interface GrokRuntimeConfig {
  command?: string
  commandArgs?: string[]
  env?: Record<string, string | undefined>
  requestTimeoutMs?: number
}

export interface ServiceConfig {
  dataDir: string
  templatesDir: string
  ghRunner?: (repo: string, args: string[], options?: { timeoutMs?: number }) => Promise<any>
  grok?: GrokRuntimeConfig
}

type ToolResult = Record<string, any>

const BINDING_EXCLUDE_LINES = [".opencode/opencode-local-project.md", ".opencode/worktrees/", ".opencode/local-project-done/"]

function firstLine(text: string | null | undefined): string | null {
  if (!text) return null
  const cleaned = text.replace(/^\uFEFF/, "")
  const line = cleaned.split(/\r?\n/, 1)[0]?.trim() ?? ""
  return line.length > 0 ? line : null
}

function textField(value: any): string {
  if (typeof value === "string") return value
  if (value === undefined || value === null) return ""
  return String(value)
}

function normalizePr(input: any): PrRef | null {
  if (input === null || input === undefined || input === "") return null
  if (typeof input === "number") {
    return Number.isFinite(input) && input > 0 ? { number: Math.trunc(input) } : null
  }
  if (typeof input === "string") {
    const s = input.trim()
    if (!s || /^none$/i.test(s)) return null
    if (/^\d+$/.test(s) && Number(s) > 0) return { number: Number(s) }
    const m = /\/pull\/(\d+)/.exec(s)
    if (m) return { number: Number(m[1]), url: s }
    return null
  }
  if (typeof input === "object") {
    const out: PrRef = {}
    if (input.number !== undefined && input.number !== null && input.number !== "") {
      const n = Number(input.number)
      if (!Number.isInteger(n) || n <= 0) return null
      out.number = n
    }
    if (typeof input.url === "string" && input.url.trim()) {
      out.url = input.url.trim()
      if (!out.number) {
        const m = /\/pull\/(\d+)/.exec(out.url)
        if (m) out.number = Number(m[1])
      }
    }
    if (typeof input.repo === "string" && input.repo.trim()) out.repo = absPath(input.repo)
    if (typeof input.baseRef === "string" && input.baseRef.trim()) out.baseRef = input.baseRef.trim()
    if (input.mergedAt !== undefined) out.mergedAt = input.mergedAt
    return Object.keys(out).length > 0 ? out : null
  }
  return null
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ;(timer as any).unref?.()
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

function pathInList(list: string[], p: string): boolean {
  return list.some((x) => samePath(x, p))
}

function pathWithin(child: string, parent: string): boolean {
  if (samePath(child, parent)) return true
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel)
}

function pendingInitialKey(repo: string): string {
  const p = absPath(repo)
  return process.platform === "win32" ? p.toLowerCase() : p
}

function getPendingInitialCommit(state: ProjectState, repo: string) {
  const map = state.pendingInitialCommits ?? {}
  const hit = map[pendingInitialKey(repo)]
  if (hit) return hit
  const legacy = state.pendingInitialCommit
  return legacy && samePath(legacy.repo, repo) ? legacy : null
}

function allPendingInitialCommits(state: ProjectState) {
  const out = new Map<string, { repo: string; files: string[]; secrets?: string[]; createdGitignore: boolean }>()
  for (const entry of Object.values(state.pendingInitialCommits ?? {})) out.set(pendingInitialKey(entry.repo), entry)
  if (state.pendingInitialCommit) out.set(pendingInitialKey(state.pendingInitialCommit.repo), state.pendingInitialCommit)
  return [...out.values()]
}

function setPendingInitialCommit(
  state: ProjectState,
  repo: string,
  entry: { repo: string; files: string[]; secrets?: string[]; createdGitignore: boolean } | null,
) {
  const key = pendingInitialKey(repo)
  state.pendingInitialCommits = state.pendingInitialCommits ?? {}
  if (entry) {
    state.pendingInitialCommits[key] = entry
  } else {
    delete state.pendingInitialCommits[key]
  }
  const remaining = allPendingInitialCommits({ ...state, pendingInitialCommit: null } as ProjectState)
  state.pendingInitialCommit = remaining.length > 0 ? remaining[remaining.length - 1] : null
}

function clearPendingInitialCommitsUnder(state: ProjectState, root: string): boolean {
  let changed = false
  for (const [key, entry] of Object.entries(state.pendingInitialCommits ?? {})) {
    if (entry && pathWithin(entry.repo, root)) {
      delete state.pendingInitialCommits![key]
      changed = true
    }
  }
  if (state.pendingInitialCommit && pathWithin(state.pendingInitialCommit.repo, root)) {
    state.pendingInitialCommit = null
    changed = true
  }
  const remaining = allPendingInitialCommits({ ...state, pendingInitialCommit: state.pendingInitialCommit } as ProjectState)
  state.pendingInitialCommit = remaining.length > 0 ? remaining[remaining.length - 1] : null
  return changed
}

function lastAssistantText(messages: any[]): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || typeof m !== "object") continue
    const roleOrType = String(m.type ?? m.role ?? "")
    if (roleOrType !== "assistant") continue
    const parts: string[] = []
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p && (p.type === "text" || p.type === "output_text") && typeof p.text === "string") parts.push(p.text)
      }
    }
    if (parts.length === 0 && Array.isArray(m.parts)) {
      for (const p of m.parts) {
        if (p && p.type === "text" && typeof p.text === "string") parts.push(p.text)
      }
    }
    if (parts.length === 0 && typeof m.text === "string") parts.push(m.text)
    const text = parts.join("\n").trim()
    if (text) return text
  }
  return ""
}

function formatSessionError(err: any): string {
  if (!err) return ""
  if (typeof err === "string") return err.trim()
  const type = err.type ? String(err.type) : ""
  const message = err.message ? String(err.message) : ""
  const body = err.response?.body ? String(err.response.body).trim() : ""
  const main = [type, message].filter(Boolean).join(": ")
  const text = body && !message.includes(body) ? `${main} (${body.slice(0, 240)})` : main
  return text.trim()
}

function lastSessionError(messages: any[]): string {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || typeof m !== "object") continue
    if (m.type === "idle" || m.type === "assistant") {
      const text = formatSessionError(m.error)
      if (text) return text
    }
  }
  return ""
}

function runningBackgroundFromMessages(messages: any[]): string[] {
  const out: string[] = []
  if (!Array.isArray(messages)) return out
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    if (m.type === "shell" && String(m.status ?? "").toLowerCase() === "running") {
      const cmd = String(m.command ?? "").trim()
      out.push(`shell ${cmd ? `"${cmd.slice(0, 120)}"` : String(m.shellID ?? "running")}`)
    }
    if (m.type === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content) {
        if (!p || p.type !== "tool") continue
        const state = p.state ?? {}
        const meta = state.metadata ?? {}
        const stateRunning = String(state.status ?? "").toLowerCase() === "running"
        const metaRunning = String(meta.status ?? "").toLowerCase() === "running"
        if (!stateRunning && !metaRunning) continue
        const pid = Number(meta.pid)
        // A backgrounded tool can report status "completed" while its metadata still says running
        // and carries the live shell PID (OpenCode shell tool with background: true).
        if (!stateRunning && Number.isFinite(pid) && pid > 0 && !isProcessAlive(pid)) continue
        const detail = meta.shellID || (Number.isFinite(pid) && pid > 0) ? ` (${meta.shellID ?? "background"}${Number.isFinite(pid) && pid > 0 ? ` pid ${pid}` : ""})` : ""
        out.push(`tool ${String(p.name ?? p.id ?? "running")}${detail}`)
      }
    }
  }
  return [...new Set(out)]
}

function workerIsActive(worker: WorkerRecord | null | undefined): boolean {
  return !!worker && (worker.status === "starting" || worker.status === "running" || worker.status === "finishing")
}

function workerRuntimeOf(worker: WorkerRecord | null | undefined): WorkerRuntime {
  return worker?.runtime === "grok-build-cli" ? "grok-build-cli" : "opencode"
}

function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === "EPERM"
  }
}

function isTransientSessionError(text: string): boolean {
  const value = String(text ?? "").trim()
  if (!value) return false
  if (/model unavailable|no route|unauthorized|forbidden|invalid.?request|quota|rate.?limit|upstream boom/i.test(value)) return false
  return /step interrupted|aborted|econnreset|connection (?:reset|closed)|fetch failed|timed out|temporarily unavailable|overloaded|try again/i.test(value)
}

function isQuotaError(text: string): boolean {
  const value = String(text ?? "").trim()
  if (!value) return false
  return /freelimit|rate.?limit|quota|too many requests|\b429\b|usage limit|limit reached|credits? (?:exhausted|exceeded)|resource_exhausted|out of credits/i.test(value)
}

const ROUTE_DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

function routeDayIndex(token: string): number | null {
  const t = String(token ?? "").trim().toLowerCase().slice(0, 3)
  const i = ROUTE_DAY_NAMES.indexOf(t)
  return i >= 0 ? i : null
}

export function parseWorkerRouteDays(raw?: string | string[] | null): Set<number> | null {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return new Set([0, 1, 2, 3, 4, 5, 6])
  const tokens = (Array.isArray(raw) ? raw : [raw]).flatMap((x) => String(x).split(","))
  const out = new Set<number>()
  for (const rawToken of tokens) {
    const token = String(rawToken).trim().toLowerCase()
    if (!token) continue
    if (["daily", "*", "all", "every"].includes(token)) {
      for (let i = 0; i < 7; i++) out.add(i)
      continue
    }
    const range = token.split(/\s*-\s*/)
    if (range.length === 2) {
      const a = routeDayIndex(range[0])
      const b = routeDayIndex(range[1])
      if (a === null || b === null) return null
      let i = a
      for (let guard = 0; guard < 7; guard++) {
        out.add(i)
        if (i === b) break
        i = (i + 1) % 7
      }
      continue
    }
    const one = routeDayIndex(token)
    if (one === null) return null
    out.add(one)
  }
  return out.size ? out : null
}

export function parseRouteClock(raw: any): number | null {
  if (typeof raw !== "string") return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return h * 60 + min
}

export function isValidRouteTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

async function runShellCommand(command: string, cwd: string, timeoutMs = 600_000) {
  if (process.platform === "win32") {
    return run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], { cwd, timeoutMs })
  }
  return run("/bin/sh", ["-c", command], { cwd, timeoutMs })
}

function verifyFailureLines(output: string): string[] {
  return String(output ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false
      if (/^\s*==/.test(l)) return false
      if (/^\s*(?:tests?|test suites?|total|summary)\s*:?\s*\d+/i.test(l)) return false
      if (/^\s*\d+\s+(?:passed|failed|tests?|failures?)\b/i.test(l)) return false
      if (/\b\d+\s+passed\b/i.test(l) && /\b\d+\s+failed\b/i.test(l)) return false
      return /\bFAIL\b|\bFAILED\b|AssertionError|\bERROR\b|\bFATAL\b|✗|(?:\b[1-9]\d*\s+failed\b)/i.test(l)
    })
}

function verifyEvidenceLines(output: string, max = 12): string[] {
  const lines = String(output ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const key = lines.filter((l) => /\bFAIL\b|\bFAILED\b|AssertionError|\bERROR\b|\bFATAL\b|✗|passed|failed|\bOK\b|\d+\s*\/\s*\d+|exit|done|success/i.test(l))
  const picked = [...new Set(key)].slice(-max)
  if (picked.length) return picked.map((l) => l.slice(0, 240))
  return lines.slice(-6).map((l) => l.slice(0, 240))
}

export function workerRouteMatches(route: WorkerRoute, now = Date.now()): boolean {
  if (!route || !Array.isArray(route.chain) || route.chain.length === 0) return false
  const days = parseWorkerRouteDays(route.days)
  if (!days) return false
  let weekday = 0
  let minutes = 0
  if (route.tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: route.tz,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date(now))
      const map: Record<string, string> = {}
      for (const p of parts) map[p.type] = p.value
      const d = routeDayIndex(map.weekday ?? "")
      if (d === null) return false
      weekday = d
      minutes = Number(map.hour) * 60 + Number(map.minute)
    } catch {
      return false
    }
  } else {
    const dt = new Date(now)
    weekday = dt.getDay()
    minutes = dt.getHours() * 60 + dt.getMinutes()
  }
  const hasStart = route.start !== undefined && route.start !== null && String(route.start).trim() !== ""
  const hasEnd = route.end !== undefined && route.end !== null && String(route.end).trim() !== ""
  if (!hasStart && !hasEnd) return days.has(weekday)
  if (!hasStart || !hasEnd) return false
  const start = parseRouteClock(route.start)
  const end = parseRouteClock(route.end)
  if (start === null || end === null) return false
  if (start === end) return days.has(weekday)
  if (start < end) return days.has(weekday) && minutes >= start && minutes < end
  if (minutes >= start) return days.has(weekday)
  if (minutes < end) return days.has((weekday + 6) % 7)
  return false
}

interface AutoResumePlan {
  taskId: string
  token: number
  runtime: WorkerRuntime
  checkout: string
  prompt: string
  reason: "background" | "transient"
  model: { providerID: string; id: string; variant?: string } | null
}

interface RouteFallbackPlan {
  taskId: string
  attempt: number
  nextIndex: number
  nextModel: string
  routeChain: string[]
  reason: string
  ownerSessionID: string | null
  coordinatorSessionID: string | null
  location: string
}

interface VerifyResult {
  ok: boolean
  status: "pass" | "fail" | "pass-with-known-flake"
  exitCode: number | null
  seconds: number
  timedOut?: boolean
  lines: string[]
  flakes?: string[]
  error?: string
}

function truncateTail(text: string, max: number): string {
  const value = String(text ?? "").trim()
  if (value.length <= max) return value
  return `...${value.slice(-(max - 3))}`
}

function isCommitHashLine(line: string | null | undefined): boolean {
  return Boolean(line && /^[0-9a-f]{7,40}$/i.test(line.trim()))
}

function mergeCheckText(check: NonNullable<TaskRecord["mergeCheck"]>): string {
  if (check.conflict) {
    const files = check.conflictFiles?.length ? ` (${check.conflictFiles.slice(0, 8).join(", ")})` : ""
    return `Merge check: CONFLICT against ${check.baseBranch}${files}${check.behind ? `; base is ${check.behind} commit(s) ahead` : ""}. Steer the worker to merge ${check.baseBranch} and resolve before For Review.`
  }
  if (check.behind > 0) return `Merge check: clean, but ${check.baseBranch} is ${check.behind} commit(s) ahead; steer the worker to merge ${check.baseBranch} before For Review.`
  return `Merge check: clean against ${check.baseBranch}.`
}

function nextActionHint(task: TaskRecord): string {
  const w = task.worker
  if (task.awaitingOwner) return "Answer the owner question (oc_lp_task answer or steer kind answer)."
  if (task.status === "Done") return "Archive or clean up when ready."
  if (task.status === "Canceled") return "Nothing to do."
  if (task.status === "For Review") {
    if (task.untrackedFiles?.length) return "Commit or remove untracked files before merge."
    return "Verify checks and merge or set Done."
  }
  if (task.status === "Queued") return "Spawn a worker with oc_lp_worker spawn."
  if (w?.status === "paused") return "Resume with oc_lp_worker steer kind resume or replace."
  if (w?.pending) return "Verify the result and move For Review or steer."
  if (w?.status === "stopped") return "Steer to fix the stop or replace the worker."
  if (w && (w.status === "running" || w.status === "starting" || w.status === "finishing")) return "Wait for the worker wake or steer/pause it."
  return "Continue the task."
}

function taskDigest(task: TaskRecord, reportText: string | null): any {
  const w = task.worker
  const out: any = { id: task.id, title: task.title, status: task.status }
  if (task.form !== "worktree") out.form = task.form
  if (task.goalId) out.goalId = task.goalId
  if (task.parentId) out.parentId = task.parentId
  if (task.joins?.length) out.joins = task.joins
  if (task.tag) out.tag = task.tag
  if (task.runtime && task.runtime !== "opencode") out.runtime = task.runtime
  if (task.branch) out.branch = task.branch
  if (task.checkout) out.checkout = task.checkout
  if (task.pr) out.pr = task.pr
  if (task.checkoutBlocker?.length) out.checkoutBlocker = task.checkoutBlocker
  out.holdBranch = task.holdBranch ?? null
  if (task.awaitingOwner) out.awaitingOwner = true
  if (task.ownerQuestion) out.ownerQuestion = task.ownerQuestion
  if (task.untrackedFiles?.length) out.untrackedFiles = task.untrackedFiles.slice(0, 20)
  if (task.mergeCheck) out.mergeCheck = task.mergeCheck
  if (task.autoStart) out.autoStart = true
  if (w) {
    out.worker = {
      name: w.name,
      sessionID: w.sessionID,
      ...(w.ownerSessionID ? { ownerSessionID: w.ownerSessionID } : {}),
      ...(w.runtime && w.runtime !== "opencode" ? { runtime: w.runtime } : {}),
      ...(w.model ? { model: w.model } : {}),
      attempt: w.attempt,
      redirects: w.redirects,
      status: w.status,
      doneFile: w.doneFile,
      handledLine: w.handledLine ?? null,
      ...(w.supersededLine ? { supersededLine: w.supersededLine } : {}),
      ...(w.stoppedReason ? { stoppedReason: w.stoppedReason } : {}),
      pending: w.pending ? { line: w.pending.line, ...(w.pending.reason ? { reason: w.pending.reason } : {}) } : null,
    }
  } else {
    out.worker = null
  }
  out.doneLine = w?.pending?.line || w?.handledLine || null
  const report = reportText ?? w?.pending?.report ?? w?.report ?? ""
  if (report) out.reportPreview = wakeReportPreview(report, 500)
  out.reportPath = `internal/${task.id}.md`
  out.nextAction = nextActionHint(task)
  return out
}

function taskLight(task: TaskRecord): any {
  const out: any = { id: task.id, title: task.title, status: task.status }
  if (task.form !== "worktree") out.form = task.form
  if (task.tag) out.tag = task.tag
  if (task.goalId) out.goalId = task.goalId
  if (task.parentId) out.parentId = task.parentId
  if (task.joins?.length) out.joins = task.joins
  if (task.runtime && task.runtime !== "opencode") out.runtime = task.runtime
  if (task.branch) out.branch = task.branch
  if (task.mergeCheck) out.mergeCheck = task.mergeCheck
  if (task.untrackedFiles?.length) out.untrackedFiles = task.untrackedFiles.slice(0, 20)
  if (task.autoStart) out.autoStart = true
  if (task.mergedAt) {
    out.mergedAt = task.mergedAt
    out.mergeCommit = task.mergeCommit ?? null
  }
  if (task.awaitingOwner) out.awaitingOwner = true
  if (task.ownerQuestion) out.ownerQuestion = task.ownerQuestion
  const w = task.worker
  out.worker = w
    ? {
        name: w.name,
        ...(w.runtime && w.runtime !== "opencode" ? { runtime: w.runtime } : {}),
        model: w.model ?? null,
        attempt: w.attempt,
        redirects: w.redirects,
        status: w.status,
        ...(w.stoppedReason ? { stoppedReason: w.stoppedReason } : {}),
      }
    : null
  return out
}

const GROK_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"])

function recordWorkerCompletion(task: TaskRecord, worker: WorkerRecord, doneLine: string | null, sessionError: string, now: number): void {
  if (doneLine) task.noDoneStops = 0
  else {
    const reportText = String(worker.report ?? "").trim()
    const realReport = reportText.length > 0 && !looksLikeStubReport(reportText)
    task.noDoneStops = realReport ? 0 : (task.noDoneStops ?? 0) + 1
  }
  worker.completedAt = now
  worker.expectedCancel = false
  worker.finishingSince = undefined
  worker.handledLine = doneLine
  if (!doneLine) {
    worker.status = "stopped"
    worker.stoppedReason = sessionError ? `no done line (session error: ${sessionError})` : "no done line"
    task.awaitingOwner = false
    task.ownerQuestion = null
  } else {
    const ownerMatch = /^stopped:\s*owner:\s*(.*)$/i.exec(doneLine)
    if (ownerMatch) {
      const question = ownerMatch[1]?.trim() || "the worker needs an owner decision"
      task.awaitingOwner = true
      task.ownerQuestion = question
      worker.status = "stopped"
      worker.stoppedReason = doneLine
    } else if (/^stopped(?::|\s|$)/i.test(doneLine)) {
      worker.status = "stopped"
      worker.stoppedReason = doneLine
      task.awaitingOwner = false
      task.ownerQuestion = null
      if (/^stopped:.*\bowner stop\b/i.test(doneLine)) task.stoppedByOwner = true
    } else {
      worker.status = "finished"
      worker.stoppedReason = undefined
      task.awaitingOwner = false
      task.ownerQuestion = null
    }
  }
  worker.pending = { line: doneLine ?? "", report: worker.report, receivedAt: now, ...(worker.stoppedReason ? { reason: worker.stoppedReason } : {}) }
}

function looksLikeStubReport(text: string | null | undefined): boolean {
  const t = (text ?? "").trim()
  return !t || t.length < 500 || !t.includes("\n")
}

function wakeReportPreview(text: string | null | undefined, max: number): string {
  const raw = String(text ?? "").trim()
  if (!raw) return "(no report text)"
  const lines = raw.split(/\r?\n/).map((l) => l.trim())
  const isBoilerplate = (line: string): boolean =>
    /^done:\s/i.test(line) || /^(?:checkout(?:\s+edited)?|worktree|branch|task id|done file|report)\s*[:=]/i.test(line)
  const summaryIdx = lines.findIndex((l) => /^(?:#{1,6}\s*)?(?:coordinator\s+)?summary\s*[:\-]/i.test(l))
  if (summaryIdx >= 0) {
    const collected = [lines[summaryIdx]]
    for (let i = summaryIdx + 1; i < lines.length; i++) {
      if (!lines[i]) break
      collected.push(lines[i])
    }
    return truncate(collected.join(" ").replace(/\s+/g, " ").trim(), max)
  }
  const paragraphs = raw.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean)
  for (const p of paragraphs) {
    const kept = p.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !isBoilerplate(l))
    if (kept.length) return truncate(kept.join(" ").replace(/\s+/g, " "), max)
  }
  const fallback = lines.filter((l) => l && !isBoilerplate(l)).join(" ").replace(/\s+/g, " ")
  return truncate(fallback || raw.replace(/\s+/g, " "), max)
}

function workerWakeText(state: ProjectState, task: TaskRecord, worker: WorkerRecord, doneLine: string | null, triage = ""): string {
  const reportPath = `internal/${task.id}.md`
  const wake = "oc_lp_project attach wake:true"
  const previewMax = Math.max(50, Math.min(1000, Number(state.wakePreviewChars) || 250))
  const preview = wakeReportPreview(worker.report, previewMax)
  if (worker.status === "finished") {
    return (
      `opencode-local-project wake: worker ${worker.name} on task ${task.id} finished.\n` +
      `Done line: ${doneLine}\n` +
      (task.mergeCheck ? `${mergeCheckText(task.mergeCheck)}\n` : "") +
      `Report (preview; full: ${reportPath}):\n${preview}\n\n` +
      `Call ${wake} and follow the skill. Verify checks before For Review; if short, steer with the details.`
    )
  }
  if (task.awaitingOwner) {
    return (
      `opencode-local-project wake: worker ${worker.name} on task ${task.id} stopped with an owner question.\n` +
      `Done line: ${doneLine}\n` +
      `Question: ${task.ownerQuestion}\n` +
      `Report (preview; full: ${reportPath}):\n${preview}\n\n` +
      `Call ${wake} and ask the owner; don't steer or replace until the owner answers.`
    )
  }
  const stub = !doneLine && looksLikeStubReport(worker.report)
  const reportHeader = stub
    ? "Report (last message — no report written):"
    : `Report (preview; full: ${reportPath}):`
  const repeated = !doneLine && (task.noDoneStops ?? 0) >= 2
  return (
    `opencode-local-project wake: worker ${worker.name} on task ${task.id} stopped.\n` +
    `Done line: ${doneLine ?? "(missing or empty done file)"}\n` +
    `Reason: ${worker.stoppedReason ?? "stopped"}\n` +
    (triage ? `${triage}\n` : "") +
    `${reportHeader}\n${preview}\n\n` +
    (repeated ? `A repeated no-done-line stop suggests oc_lp_worker action "replace" with a fresh concise session.\n` : "") +
    (task.stoppedByOwner
      ? `Call ${wake}, then oc_lp_project action "stop" to pause cleanly; tell the owner it is stopped and send no steer until the owner says continue.`
      : `Call ${wake} and follow the skill to fix or report this stop.`)
  )
}

function taskWorkerSummary(task: TaskRecord): any {
  return workerDisplay(task.worker)
}

function steerTaskSummary(task: TaskRecord): any {
  return {
    id: task.id,
    status: task.status,
    awaitingOwner: Boolean(task.awaitingOwner),
    ...(task.ownerQuestion ? { ownerQuestion: task.ownerQuestion } : {}),
    worker: workerDisplay(task.worker),
  }
}

function isPrWatch(w: WatchRecord): w is PrWatch {
  return w.kind === "pr"
}
function isSubWatch(w: WatchRecord): w is SubscriptionWatch {
  return w.kind === "subscription"
}
function isReportWatch(w: WatchRecord): w is ReportWatch {
  return w.kind === "report"
}

function watchIsPaused(w: WatchRecord): boolean {
  return Boolean((w as any).paused)
}
function watchIsEnded(w: WatchRecord): boolean {
  return Boolean((w as any).ended)
}

interface SharedGrokClientEntry {
  client: GrokClientLike
  owner: string
}

interface SharedGrokTurnEntry {
  attempt: number
  owner: string
  turnId?: string
}

interface SharedGrokRegistry {
  clients: Map<string, SharedGrokClientEntry>
  pendingTurns: Map<string, SharedGrokTurnEntry>
}

const SHARED_GROK_KEY = Symbol.for("opencode-local-project.grok-registry.v1")

function sharedGrokRegistry(): SharedGrokRegistry {
  const g = globalThis as any
  if (!g[SHARED_GROK_KEY]) {
    g[SHARED_GROK_KEY] = { clients: new Map(), pendingTurns: new Map() } as SharedGrokRegistry
  }
  return g[SHARED_GROK_KEY] as SharedGrokRegistry
}

export class ProjectService {
  public readonly dataDir: string
  public readonly templatesDir: string
  private readonly ghRunner?: ServiceConfig["ghRunner"]
  private readonly grokConfig?: GrokRuntimeConfig
  private readonly lastExecutionError = new Map<string, string>()
  private readonly instanceId = crypto.randomBytes(6).toString("hex")
  private disposed = false

  constructor(
    public readonly ctx: any,
    config?: Partial<ServiceConfig>,
  ) {
    this.dataDir = absPath(config?.dataDir ?? defaultDataDir())
    this.templatesDir = absPath(config?.templatesDir ?? path.join(import.meta.dir, "templates"))
    this.ghRunner = config?.ghRunner
    this.grokConfig = config?.grok
  }

  private sharedGrok(): SharedGrokRegistry {
    return sharedGrokRegistry()
  }

  private grokKey(sessionID: string): string {
    const base = process.platform === "win32" ? this.dataDir.toLowerCase() : this.dataDir
    return `${base}\0${sessionID}`
  }

  private getGrokClient(sessionID: string): GrokClientLike | null {
    return this.sharedGrok().clients.get(this.grokKey(sessionID))?.client ?? null
  }

  private removeGrokClient(sessionID: string, expected?: GrokClientLike): SharedGrokClientEntry | null {
    const shared = this.sharedGrok()
    const key = this.grokKey(sessionID)
    const entry = shared.clients.get(key)
    if (!entry) return null
    if (expected && entry.client !== expected) return null
    shared.clients.delete(key)
    shared.pendingTurns.delete(key)
    return entry
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const shared = this.sharedGrok()
    const toClose: GrokClientLike[] = []
    for (const [key, entry] of [...shared.clients.entries()]) {
      if (entry.owner !== this.instanceId) continue
      shared.clients.delete(key)
      const pending = shared.pendingTurns.get(key)
      if (pending?.owner === this.instanceId) shared.pendingTurns.delete(key)
      toClose.push(entry.client)
    }
    for (const [key, pending] of [...shared.pendingTurns.entries()]) {
      if (pending.owner === this.instanceId) shared.pendingTurns.delete(key)
    }
    await Promise.allSettled(toClose.map((c) => c.close()))
  }

  private parseWorkerRuntime(input: any): { ok: true; runtime: WorkerRuntime | null } | { ok: false; error: string } {
    if (input === undefined || input === null || String(input).trim() === "") return { ok: true, runtime: null }
    const raw = String(input).trim().toLowerCase()
    if (raw === "opencode" || raw === "open-code" || raw === "open_code") return { ok: true, runtime: "opencode" }
    if (
      raw === "grok-build-cli" ||
      raw === "grok_build_cli" ||
      raw === "grok-cli" ||
      raw === "grok_cli" ||
      raw === "grok-build" ||
      raw === "grok_build" ||
      raw === "grokcli" ||
      raw === "grok"
    ) {
      return { ok: true, runtime: "grok-build-cli" }
    }
    return { ok: false, error: `Unsupported runtime '${input}'. Use 'opencode' (default) or 'grok-build-cli'.` }
  }

  private isGrokCompatibleModel(model: { providerID: string; id: string; variant?: string } | null | undefined): boolean {
    if (!model) return false
    if (!/^grok[-.]?/i.test(String(model.id ?? "").trim())) return false
    if (model.variant && !GROK_EFFORTS.has(String(model.variant).toLowerCase())) return false
    return true
  }

  private parseGrokModel(input: any): { providerID: string; id: string; variant?: string } | null {
    if (!input) return null
    let parsed = this.parseModel(input)
    if (!parsed) {
      if (typeof input === "string" && input.trim()) {
        const raw = input.trim()
        const hash = raw.lastIndexOf("#")
        const id = (hash > 0 ? raw.slice(0, hash) : raw).trim()
        const variant = hash > 0 ? raw.slice(hash + 1).trim() : ""
        if (id) parsed = { providerID: "grok", id, ...(variant ? { variant } : {}) }
      } else if (typeof input === "object" && input.id) {
        let id = String(input.id).trim()
        let variant = input.variant ? String(input.variant).trim() : ""
        const hash = id.lastIndexOf("#")
        if (hash > 0) {
          if (!variant) variant = id.slice(hash + 1).trim()
          id = id.slice(0, hash).trim()
        }
        if (id) parsed = { providerID: input.providerID ? String(input.providerID).trim() : "grok", id, ...(variant ? { variant } : {}) }
      }
    }
    return this.isGrokCompatibleModel(parsed) ? parsed : null
  }

  private parseModelAny(input: any): { providerID: string; id: string; variant?: string } | null {
    return this.parseModel(input) ?? this.parseGrokModel(input)
  }

  private invalidModelError(input: any): string {
    return `Invalid model '${typeof input === "string" ? input : JSON.stringify(input)}'. Use 'provider/model#variant', a provider model reference object, or a Grok model id such as 'grok/grok-4.7#high' or 'xai/grok-4.7#high'.`
  }

  private invalidGrokModelError(input: any): string {
    return `Invalid Grok model '${typeof input === "string" ? input : JSON.stringify(input)}'. Use a Grok model id such as 'grok/grok-4.7#high' (efforts: none, minimal, low, medium, high, xhigh, max) or a provider reference such as 'xai/grok-4.7#high'.`
  }

  private runtimeForModel(model: { providerID: string; id: string; variant?: string } | null | undefined): WorkerRuntime | null {
    if (!model) return null
    return this.isGrokCompatibleModel(model) ? "grok-build-cli" : "opencode"
  }

  private async resolveOpenCodeFallbackModel(agent: string, caller: Caller): Promise<{ providerID: string; id: string; variant?: string } | null> {
    try {
      const agentList: any = await this.ctx.agent?.list?.()
      const list = Array.isArray(agentList) ? agentList : agentList?.data
      const info = Array.isArray(list) ? list.find((a: any) => a && (a.id === agent || a.name === agent)) : null
      if (info?.model) {
        const parsed = this.parseModel(info.model)
        if (parsed) return parsed
      }
    } catch {}
    try {
      const callerInfo = await this.ctx.session.get({ sessionID: caller.sessionID })
      if (callerInfo?.model) {
        const parsed = this.parseModel(callerInfo.model)
        if (parsed) return parsed
      }
    } catch {}
    return null
  }

  private grokModelForWorker(worker: WorkerRecord): { providerID: string; id: string; variant?: string } | null {
    return this.isGrokCompatibleModel(worker.model) ? worker.model ?? null : null
  }

  private async startGrokClient(opts: {
    cwd: string
    sessionID?: string | null
    model?: { providerID: string; id: string; variant?: string } | null
  }): Promise<GrokClientLike> {
    if (this.disposed) throw new Error("service is disposed")
    const shared = this.sharedGrok()
    if (opts.sessionID) {
      const key = this.grokKey(opts.sessionID)
      const existing = shared.clients.get(key)
      if (existing?.client.alive) {
        existing.owner = this.instanceId
        return existing.client
      }
      if (existing) {
        shared.clients.delete(key)
        shared.pendingTurns.delete(key)
        await existing.client.close().catch(() => {})
      }
    }
    const client = await startGrokSession({
      cwd: opts.cwd,
      modelID: opts.model?.id ?? null,
      effort: opts.model?.variant ?? null,
      resumeSessionID: opts.sessionID ?? null,
      command: this.grokConfig?.command,
      commandArgs: this.grokConfig?.commandArgs,
      env: this.grokConfig?.env,
      requestTimeoutMs: this.grokConfig?.requestTimeoutMs ?? 60_000,
    })
    shared.clients.set(this.grokKey(client.sessionID), { client, owner: this.instanceId })
    return client
  }

  private startGrokPrompt(slug: string, taskId: string, sessionID: string, attempt: number, prompt: string, client: GrokClientLike): void {
    const turn = client.prompt(prompt)
    const shared = this.sharedGrok()
    const key = this.grokKey(sessionID)
    const entry = shared.clients.get(key)
    if (entry) entry.owner = this.instanceId
    const turnId = crypto.randomUUID()
    shared.pendingTurns.set(key, { attempt, owner: this.instanceId, turnId })
    void turn.then(
      (res: GrokTurnResult) => {
        void this.finishGrokTurn(sessionID, attempt, { reply: res?.text ?? "" }, turnId)
      },
      (err: any) => {
        void this.finishGrokTurn(sessionID, attempt, { sessionError: String(err?.message ?? err) }, turnId)
      },
    )
  }

  private async finishGrokTurn(sessionID: string, attempt: number, input: { reply?: string; sessionError?: string }, turnId?: string): Promise<void> {
    try {
      if (this.disposed) return
      await this.finalizeGrokTurn(sessionID, attempt, input)
    } catch (err) {
      console.error("[opencode-local-project] Grok turn finalization error:", err)
    } finally {
      const shared = this.sharedGrok()
      const key = this.grokKey(sessionID)
      const pending = shared.pendingTurns.get(key)
      if (pending && pending.attempt === attempt && (!turnId || !pending.turnId || pending.turnId === turnId)) shared.pendingTurns.delete(key)
    }
  }

  private async closeGrokClient(sessionID: string, waitMs = 2_000): Promise<{ ok: boolean; error?: string }> {
    const removed = this.removeGrokClient(sessionID)
    if (!removed) return { ok: true }
    try {
      await removed.client.interrupt(waitMs)
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: String(err?.message ?? err) }
    }
  }

  private planAutoResume(
    task: TaskRecord,
    worker: WorkerRecord,
    state: ProjectState,
    reason: "background" | "transient",
    detail = "",
  ): AutoResumePlan {
    const now = Date.now()
    if (reason === "background") worker.backgroundResumes = (worker.backgroundResumes ?? 0) + 1
    else worker.transientResumes = (worker.transientResumes ?? 0) + 1
    worker.status = "running"
    worker.finishingSince = undefined
    worker.runningSince = now
    worker.completedAt = undefined
    worker.stoppedReason = undefined
    worker.expectedCancel = false
    worker.pending = null
    const checkout = task.checkout || task.repo
    const doneFile = worker.doneFile || this.doneFilePath(state.workspace, task.id)
    const message =
      reason === "background"
        ? "Background processes from your session are still running. Wait for them in the foreground (poll or wait) until they finish; do not end your turn while a background command is running. Then run the done-bar checks and continue the task."
        : `Your previous turn ended before the done file was written because of a transient session error (${detail || "interrupted"}). Continue the same task now: finish the remaining work, run the done-bar checks, and write the done file.`
    const prompt = buildSteerPrompt({ task, workerName: worker.name, token: worker.attempt, checkout, doneFile, message })
    task.updatedAt = now
    return {
      taskId: task.id,
      token: worker.attempt,
      runtime: workerRuntimeOf(worker),
      checkout,
      prompt,
      reason,
      model: workerRuntimeOf(worker) === "grok-build-cli" ? this.grokModelForWorker(worker) : null,
    }
  }

  private planRouteFallback(
    task: TaskRecord,
    worker: WorkerRecord,
    state: ProjectState,
    doneLine: string | null,
    errorText: string,
  ): RouteFallbackPlan | null {
    if (doneLine || !errorText || !isQuotaError(errorText)) return null
    const chain = worker.routeChain
    if (!Array.isArray(chain) || chain.length < 2) return null
    const nextIndex = (worker.routeIndex ?? 0) + 1
    if (nextIndex >= chain.length) return null
    return {
      taskId: task.id,
      attempt: worker.attempt,
      nextIndex,
      nextModel: chain[nextIndex],
      routeChain: chain,
      reason: errorText.slice(0, 180),
      ownerSessionID: worker.ownerSessionID ?? null,
      coordinatorSessionID: state.coordinatorSessionID ?? null,
      location: state.workspace,
    }
  }

  private async executeRouteFallback(slug: string, plan: RouteFallbackPlan): Promise<ToolResult> {
    const caller: Caller = { sessionID: plan.ownerSessionID || plan.coordinatorSessionID || "", location: plan.location }
    const message = `The previous worker route stopped with a quota/rate-limit error (${plan.reason}). Continue the same task on the next fallback route (${plan.nextModel}).`
    let res: ToolResult
    try {
      res = await this.steerWorkerInner(caller, slug, {
        slug,
        taskId: plan.taskId,
        kind: "corrective",
        replace: true,
        model: plan.nextModel,
        message,
        routeChain: plan.routeChain,
        routeIndex: plan.nextIndex,
      })
    } catch (err: any) {
      res = { ok: false, error: String(err?.message ?? err) }
    }
    if (res.ok) return { ...res, autoFallback: true, routeIndex: plan.nextIndex }
    await this.withProject(slug, async (state, store) => {
      const task = this.taskById(state, plan.taskId)
      const worker = task?.worker
      if (task && worker && worker.status === "stopped") {
        worker.notifyPending = { attempts: 0, nextAt: Date.now() }
        task.updatedAt = Date.now()
        await this.writeProjectDocs(store, state)
      }
    }).catch(() => {})
    await this.retryPendingNotifications().catch(() => {})
    return { ok: false, handled: true, error: `route fallback failed: ${String(res.error ?? "unknown error")}`, autoFallback: false }
  }

  private async worktreeTriage(task: TaskRecord): Promise<string> {
    if (task.form !== "worktree") return ""
    const checkout = task.checkout || task.repo
    const head = (await headSha(checkout).catch(() => null))?.slice(0, 12)
    if (!head) return ""
    const st = await statusPorcelain(checkout).catch(() => ({ ok: false, paths: [] as string[] } as any))
    const dirty = st.ok ? st.paths.length : 0
    const branch = task.branch || taskBranchName(task.id)
    const base = task.sharedBranch || (await currentBranch(task.repo).catch(() => null))
    let ahead = 0
    if (base && branch) {
      const r = await git(task.repo, ["rev-list", "--count", `${base}..${branch}`], { timeoutMs: 15_000 })
      if (r.ok) ahead = Number(r.stdout.trim()) || 0
    }
    return `Checkout: HEAD ${head}; dirty files ${dirty}; ${ahead} commit(s) ahead of ${base ?? "base"}.`
  }

  private async buildReplacementHandoff(task: TaskRecord, worker: WorkerRecord, checkout: string): Promise<string> {
    const head = (await headSha(checkout).catch(() => null))?.slice(0, 12) ?? "unknown"
    const st = await statusPorcelain(checkout).catch(() => ({ ok: false, paths: [] as string[] } as any))
    const dirty = st.ok ? st.paths.length : 0
    const sample = st.ok ? st.paths.slice(0, 5).join(", ") : ""
    const reason = worker.stoppedReason ? ` (${worker.stoppedReason.slice(0, 120)})` : ""
    return `Handoff: checkout HEAD ${head}; dirty files ${dirty}${sample ? ` (${sample})` : ""}; previous attempt ${worker.attempt} ended ${worker.status}${reason}.`
  }

  private async failAutoResume(slug: string, taskId: string, sessionID: string, attempt: number, error: string): Promise<void> {
    const changed = await this.withProject(slug, async (state, store) => {
      const task = this.taskById(state, taskId)
      const worker = task?.worker
      if (!task || !worker || worker.sessionID !== sessionID || worker.attempt !== attempt) return false
      if (worker.status !== "running" && worker.status !== "finishing" && worker.status !== "starting") return false
      const now = Date.now()
      const reason = `auto-resume failed: ${error}`
      if (!worker.report) worker.report = `Session error: ${reason}`
      recordWorkerCompletion(task, worker, null, reason, now)
      worker.notifyPending = { attempts: 0, nextAt: now }
      task.updatedAt = now
      await this.writeProjectDocs(store, state)
      return true
    })
    if (changed) await this.retryPendingNotifications().catch(() => {})
  }

  private async executeAutoResume(slug: string, sessionID: string, plan: AutoResumePlan): Promise<ToolResult> {
    try {
      this.lastExecutionError.delete(sessionID)
      if (plan.runtime === "grok-build-cli") {
        let client = this.getGrokClient(sessionID)
        if (!client?.alive) client = await this.startGrokClient({ cwd: plan.checkout, model: plan.model, sessionID })
        if (client.busy) await client.cancelTurn(15_000)
        this.startGrokPrompt(slug, plan.taskId, sessionID, plan.token, plan.prompt, client)
      } else {
        await this.ctx.session.prompt({ sessionID, text: plan.prompt, delivery: "steer" })
      }
      return { ok: true, handled: false, autoResumed: true, taskId: plan.taskId, reason: plan.reason }
    } catch (err: any) {
      const error = String(err?.message ?? err)
      await this.failAutoResume(slug, plan.taskId, sessionID, plan.token, error).catch(() => {})
      return { ok: false, handled: true, autoResumed: false, taskId: plan.taskId, error: `auto-resume failed: ${error}` }
    }
  }

  private async interruptBackendWorker(worker: WorkerRecord, waitMs = 2_000): Promise<{ ok: boolean; error?: string }> {
    if (workerRuntimeOf(worker) === "grok-build-cli") return this.closeGrokClient(worker.sessionID, waitMs)
    try {
      await this.ctx.session.interrupt({ sessionID: worker.sessionID })
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: String(err?.message ?? err) }
    }
  }

  private async interruptSessionTarget(target: { sessionID: string; runtime?: WorkerRuntime }): Promise<{ sessionID: string; ok: boolean; error?: string }> {
    if (target.runtime === "grok-build-cli") {
      const r = await this.closeGrokClient(target.sessionID)
      return { sessionID: target.sessionID, ...r }
    }
    try {
      await this.ctx.session.interrupt({ sessionID: target.sessionID })
      return { sessionID: target.sessionID, ok: true }
    } catch (err: any) {
      return { sessionID: target.sessionID, ok: false, error: String(err?.message ?? err) }
    }
  }

  private async cleanupBackendSession(runtime: WorkerRuntime, sessionID: string): Promise<void> {
    if (runtime === "grok-build-cli") {
      await this.closeGrokClient(sessionID, 0).catch(() => {})
      return
    }
    try {
      await this.ctx.session.remove?.({ sessionID })
    } catch {}
  }

  recordExecutionEvent(event: any): void {
    const type = String(event?.type ?? "")
    const sessionID = String(event?.data?.sessionID ?? "")
    if (!sessionID) return
    if (type === "session.execution.failed") {
      const text = formatSessionError(event?.data?.error)
      if (text) {
        this.lastExecutionError.set(sessionID, text)
        if (this.lastExecutionError.size > 500) {
          const oldest = this.lastExecutionError.keys().next().value
          if (oldest) this.lastExecutionError.delete(oldest)
        }
      }
    } else if (type === "session.execution.succeeded" || type === "session.execution.interrupted") {
      this.lastExecutionError.delete(sessionID)
    }
  }

  private async runGh(repo: string, args: string[], options: { timeoutMs?: number } = {}) {
    if (this.ghRunner) return this.ghRunner(repo, args, options)
    return gh(repo, args, options)
  }

  private async repoSlug(repo: string): Promise<string | null> {
    if (!this.ghRunner) return repoNameWithOwner(repo)
    const r = await this.ghRunner(repo, ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])
    if (!r?.ok) return null
    const s = String(r.stdout ?? "").trim()
    return s || null
  }

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------

  async resolveCaller(sessionID: string, fallbackLocation?: string): Promise<Caller> {
    let loc = fallbackLocation ? absPath(fallbackLocation) : absPath(process.cwd())
    try {
      const s = await this.ctx.session.get({ sessionID })
      if (s?.location?.directory) loc = absPath(s.location.directory)
    } catch {}
    return { sessionID, location: loc }
  }

  async notifySession(sessionID: string | null | undefined, text: string, description: string): Promise<{ ok: boolean; error?: string }> {
    if (!sessionID) return { ok: false, error: "no coordinator session is recorded" }
    try {
      const info = await withTimeout(this.ctx.session.get({ sessionID }), 10_000, "session lookup")
      if (!info) return { ok: false, error: `coordinator session ${sessionID} was not found` }
      if ((info as any).archived === true || info?.time?.archived) return { ok: false, error: `coordinator session ${sessionID} is archived` }
    } catch (err: any) {
      return { ok: false, error: `coordinator session ${sessionID} is unavailable: ${String(err?.message ?? err)}` }
    }
    try {
      // One call with the default delivery. Retrying with a different delivery after an ambiguous failure could duplicate the wake.
      await withTimeout(this.ctx.session.synthetic({ sessionID, text, description }), 20_000, "synthetic wake")
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: String(err?.message ?? err) }
    }
  }

  async notifyCoordinator(
    state: ProjectState,
    task: TaskRecord | null,
    text: string,
    description: string,
    fallbackSessionID?: string | null,
  ): Promise<{ ok: boolean; error?: string }> {
    const candidates: string[] = []
    if (state.coordinatorSessionID) candidates.push(state.coordinatorSessionID)
    if (fallbackSessionID && !candidates.includes(fallbackSessionID)) candidates.push(fallbackSessionID)
    if (task?.worker?.ownerSessionID && !candidates.includes(task.worker.ownerSessionID)) candidates.push(task.worker.ownerSessionID)
    if (candidates.length === 0) return { ok: false, error: "no coordinator session is recorded" }
    let lastError: string | undefined
    for (const sid of candidates) {
      const r = await this.notifySession(sid, text, description)
      if (r.ok) return r
      lastError = r.error
    }
    return { ok: false, error: lastError }
  }

  private globalLockPath(): string {
    return path.join(projectsRoot(this.dataDir), ".global.lock")
  }

  private async withProject<T>(slug: string, fn: (state: ProjectState, store: StorePaths) => Promise<T>): Promise<T> {
    const store = storePaths(this.dataDir, slug)
    return withFileLock(store.lock, async () => {
      const state = await loadState(store.dir)
      if (!state) throw new Error(`Project '${slug}' was not found in ${store.dir}.`)
      return fn(state, store)
    })
  }

  async resolveProjectRef(explicitSlug: string | undefined, caller: Caller): Promise<{ slug: string; store: StorePaths; state: ProjectState }> {
    if (explicitSlug && String(explicitSlug).trim()) {
      const raw = String(explicitSlug).trim()
      const normalized = normalizeSlug(raw)
      const all = await loadAllStates(this.dataDir)
      const rawLower = raw.toLowerCase()
      const matches = all.filter((x) => x.slug === rawLower || x.slug === normalized || (x.state.name ?? "").toLowerCase() === rawLower)
      if (matches.length === 0) {
        const existing = all.map((x) => x.slug).sort()
        throw new Error(`No local project matches '${raw}'. Existing projects: ${existing.length ? existing.join(", ") : "(none)"}.`)
      }
      if (matches.length > 1) {
        throw new Error(`Several local projects match '${raw}': ${matches.map((m) => m.slug).sort().join(", ")}. Use the exact slug (or a distinctive name) to choose one.`)
      }
      const match = matches[0]
      const store = storePaths(this.dataDir, match.slug)
      const state = await loadState(store.dir)
      if (!state) throw new Error(`Project '${match.slug}' has no readable state.json.`)
      return { slug: match.slug, store, state }
    }
    const binding = await readBindingAt(caller.location)
    if (!binding) {
      if (caller.sessionID) {
        const all = await loadAllStates(this.dataDir)
        const mine = all.filter((x) => x.state.coordinatorSessionID === caller.sessionID)
        if (mine.length === 1) {
          const found = mine[0]
          return { slug: found.slug, store: storePaths(this.dataDir, found.slug), state: found.state }
        }
        if (mine.length > 1) {
          throw new Error(
            `No local project is bound to ${caller.location}, and several projects record this session as coordinator: ${mine.map((m) => m.slug).sort().join(", ")}. Pass the project slug explicitly.`,
          )
        }
      }
      throw new Error(`No local project is bound to ${caller.location}. Pass the project slug explicitly.`)
    }
    if (binding.slug) {
      const normalized = normalizeSlug(binding.slug)
      const store = storePaths(this.dataDir, binding.slug)
      const state = await loadState(store.dir)
      if (state) return { slug: binding.slug, store, state }
      const store2 = storePaths(this.dataDir, normalized)
      const state2 = await loadState(store2.dir)
      if (state2) return { slug: state2.slug, store: store2, state: state2 }
    }
    if (binding.store) {
      const state = await loadState(binding.store)
      if (state) {
        const store = storePaths(this.dataDir, state.slug)
        return { slug: state.slug, store, state }
      }
    }
    throw new Error(`The binding in ${caller.location} does not name a readable project store.`)
  }

  private async currentState(slug: string): Promise<{ state: ProjectState; store: StorePaths }> {
    const store = storePaths(this.dataDir, slug)
    // Reads are safe without the project lock because state.json is replaced atomically and never modified in place.
    const state = await loadState(store.dir)
    if (!state) throw new Error(`Project '${slug}' was not found in ${store.dir}.`)
    return { state, store }
  }

  private async withTaskOp<T>(slug: string, taskId: string, fn: () => Promise<T>): Promise<T> {
    const store = storePaths(this.dataDir, slug)
    // Task ids are case-insensitive in lookups, so the lock name must be too (including on case-sensitive filesystems).
    const safeId = String(taskId || "_").trim().toLowerCase().replace(/[^a-z0-9_.-]/g, "_")
    const lockPath = path.join(store.dir, `.task-${safeId}.op.lock`)
    return withFileLock(lockPath, fn, { timeoutMs: 5 * 60_000, staleMs: 180_000 })
  }

  private async withRepoOp<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const canonical = process.platform === "win32" ? absPath(repo).toLowerCase() : absPath(repo)
    const hash = crypto.createHash("sha1").update(canonical).digest("hex")
    const lockPath = path.join(projectsRoot(this.dataDir), ".repo-locks", `${hash}.lock`)
    return withFileLock(lockPath, fn, { timeoutMs: 5 * 60_000, staleMs: 180_000 })
  }

  private async recordPrMerged(
    slug: string,
    taskId: string,
    prNum: number,
    repo: string,
    baseRef: string,
    mergedAtRaw: unknown,
    note: string,
    remoteOverride?: string | null,
  ): Promise<{
    found: boolean
    watches: string[]
    children: string[]
    baseRef: string | null
    mergedAt: number
    alreadyMerged: boolean
  }> {
    const parsed = mergedAtRaw ? Date.parse(String(mergedAtRaw)) : NaN
    const mergedAt = Number.isFinite(parsed) ? parsed : Date.now()
    let remote = remoteOverride
    if (remote === undefined) {
      const owner = await this.repoSlug(repo)
      remote = owner ? await resolveRemoteForOwner(repo, owner) : null
    }
    return this.withProject(slug, async (state, store) => {
      const task = this.taskById(state, taskId)
      if (!task) return { found: false, watches: [], children: [], baseRef: baseRef || null, mergedAt, alreadyMerged: false }
      const wasMerged = Boolean(task.pr?.mergedAt)
      const hadRetargetBase = Boolean(task.pr?.baseRef || task.mergeBaseBranch)
      const beforeSnap = JSON.stringify({ pr: task.pr ?? null, mb: task.mergeBaseBranch ?? null, ma: task.mergedAt ?? null })
      const r = await this.removePrWatchesForTaskLocked(state, task.id)
      task.pr = {
        ...(task.pr ?? {}),
        number: prNum,
        mergedAt: task.pr?.mergedAt ?? mergedAt,
        repo: task.pr?.repo || repo,
        baseRef: baseRef || task.pr?.baseRef,
      }
      task.mergedAt = task.mergedAt ?? task.pr.mergedAt ?? mergedAt
      task.mergeBaseBranch = baseRef || task.mergeBaseBranch || null
      task.updatedAt = Date.now()
      // Mark children only on the first observation, so re-syncing an already merged PR does not re-arm a
      // retarget flag that the child's kickoff or steer already consumed.
      const retargetBase = baseRef || task.pr?.baseRef || task.mergeBaseBranch || null
      const children = (wasMerged && hadRetargetBase) || !retargetBase
        ? []
        : this.markChildrenForRetargetLocked(state, task, retargetBase, remote ?? "origin", Date.now())
      const changed = beforeSnap !== JSON.stringify({ pr: task.pr ?? null, mb: task.mergeBaseBranch ?? null, ma: task.mergedAt ?? null })
      if (changed || r.length > 0) await this.writeProjectDocs(store, state, note)
      return {
        found: true,
        watches: r,
        children,
        baseRef: task.mergeBaseBranch ?? null,
        mergedAt: task.pr.mergedAt ?? mergedAt,
        alreadyMerged: wasMerged,
      }
    })
  }

  private markChildrenForRetargetLocked(state: ProjectState, parent: TaskRecord, baseRef: string | null, remote: string | null, now: number): string[] {
    const children: string[] = []
    for (const child of state.tasks) {
      if (child.id.toLowerCase() === parent.id.toLowerCase()) continue
      if (!child.parentId || String(child.parentId).toLowerCase() !== parent.id.toLowerCase()) continue
      if (child.status === "Done" || child.status === "Canceled") continue
      child.retargetPending = true
      child.retargetBaseRef = baseRef ?? child.retargetBaseRef ?? null
      child.retargetRemote = remote
      child.updatedAt = now
      children.push(child.id)
    }
    return children
  }

  private async readUserPreferences(): Promise<{ path: string; exists: boolean; lines: string[] }> {
    const file = path.join(projectsRoot(this.dataDir), "_user", "preferences.md")
    const text = await readText(file)
    if (text === null) return { path: file, exists: false, lines: [] }
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^#/.test(l))
    return { path: file, exists: true, lines }
  }

  private taskById(state: ProjectState, taskId: string): TaskRecord | undefined {
    return state.tasks.find((t) => t.id === taskId || t.id.toLowerCase() === String(taskId).toLowerCase())
  }

  private doneFilePath(workspace: string, taskId: string): string {
    return absPath(path.join(workspace, ".opencode", "local-project-done", taskId))
  }

  private reportPath(store: StorePaths, taskId: string): string {
    return path.join(store.internal, `${taskId}.md`)
  }

  private attemptReportPath(store: StorePaths, taskId: string, token: number | null | undefined): string {
    const label = typeof token === "number" && Number.isInteger(token) && token > 0 ? String(token) : "attempt-previous"
    return path.join(store.internal, `${taskId}-attempt-${label}.md`)
  }

  private async allocateToken(store: StorePaths, taskId: string, previousToken?: number | null): Promise<number> {
    let max = 0
    if (typeof previousToken === "number" && Number.isInteger(previousToken) && previousToken > max) max = previousToken
    try {
      const entries = await fsp.readdir(store.internal)
      const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const re = new RegExp(`^${escaped}-attempt-(\\d+)\\.md$`)
      for (const name of entries) {
        const m = re.exec(name)
        if (m) max = Math.max(max, Number(m[1]))
      }
    } catch {}
    return max + 1
  }

  private async archiveReport(store: StorePaths, taskId: string, previousToken?: number | null): Promise<{ moved: boolean; from: string; to: string }> {
    const from = this.reportPath(store, taskId)
    const to = this.attemptReportPath(store, taskId, previousToken)
    if (!(await exists(from))) return { moved: false, from, to }
    await fsp.rm(to, { force: true }).catch(() => {})
    await fsp.rename(from, to)
    return { moved: true, from, to }
  }

  private async restoreReport(archive: { moved: boolean; from: string; to: string }): Promise<void> {
    if (!archive.moved) return
    if (!(await exists(archive.to))) return
    await fsp.rm(archive.from, { force: true }).catch(() => {})
    await fsp.rename(archive.to, archive.from).catch(() => {})
  }

  private async sessionMessages(sessionID: string): Promise<any[]> {
    try {
      let convo: any = await this.ctx.session.context({ sessionID })
      if (convo && !Array.isArray(convo) && Array.isArray(convo.data)) convo = convo.data
      if (convo && !Array.isArray(convo) && Array.isArray(convo.messages)) convo = convo.messages
      return Array.isArray(convo) ? convo : []
    } catch {
      return []
    }
  }

  private async sessionBackground(sessionID: string): Promise<string[]> {
    return runningBackgroundFromMessages(await this.sessionMessages(sessionID))
  }

  private async readDoneFile(file: string): Promise<string | null> {
    const text = await readText(file)
    return firstLine(text)
  }

  private async tidyDoneFileArtifacts(task: TaskRecord, worker: WorkerRecord, doneLine: string | null): Promise<string | null> {
    if (task.form !== "worktree") return doneLine
    const checkout = task.checkout || task.repo
    if (!checkout || !(await isGitCheckout(checkout))) return doneLine
    const others = await git(checkout, ["ls-files", "--others", "--exclude-standard"], { timeoutMs: 15_000 })
    if (!others.ok) return doneLine
    const untracked = new Set(others.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))
    let entries: string[] = []
    try {
      entries = (await fsp.readdir(checkout, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name)
    } catch {}
    const topUntracked = entries.filter((name) => untracked.has(name) && !name.startsWith("."))
    if (!doneLine) {
      for (const name of topUntracked) {
        const file = path.join(checkout, name)
        let content = ""
        try {
          const st = await fsp.stat(file)
          if (st.size <= 128) content = (await fsp.readFile(file, "utf8")).trim()
        } catch {}
        for (const cand of [content, name].filter((c) => /^[0-9a-f]{7,40}$/i.test(c))) {
          const r = await git(checkout, ["rev-parse", "--verify", `${cand}^{commit}`], { timeoutMs: 15_000 })
          if (!r.ok) continue
          const resolved = r.stdout.trim() || cand.toLowerCase()
          await fsp.rm(file, { force: true }).catch(() => {})
          if (worker.doneFile) await writeFileEnsured(worker.doneFile, `${resolved}\n`).catch(() => {})
          return resolved
        }
      }
      return null
    }
    if (isCommitHashLine(doneLine)) {
      const line = doneLine.trim().toLowerCase()
      for (const name of topUntracked) {
        if (!/^[0-9a-f]{7,40}$/i.test(name)) continue
        const n = name.toLowerCase()
        if (n === line || n.startsWith(line) || line.startsWith(n)) {
          await fsp.rm(path.join(checkout, name), { force: true }).catch(() => {})
        }
      }
    }
    return doneLine
  }

  private async untrackedFilesInCheckout(task: TaskRecord): Promise<string[]> {
    const dir = task.checkout || task.repo
    if (!dir || !(await isGitCheckout(dir))) return []
    const r = await git(dir, ["ls-files", "--others", "--exclude-standard"], { timeoutMs: 15_000 })
    if (!r.ok) return []
    return r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50)
  }

  private async completionMergeCheck(task: TaskRecord): Promise<TaskRecord["mergeCheck"] | undefined> {
    if (task.form !== "worktree") return undefined
    const repo = task.repo
    const branch = task.branch || taskBranchName(task.id)
    const baseBranch = task.sharedBranch || (await currentBranch(repo))
    if (!baseBranch || baseBranch === branch) return undefined
    if (!(await localBranchExists(repo, baseBranch)) || !(await localBranchExists(repo, branch))) return undefined
    let behind = 0
    const cnt = await git(repo, ["rev-list", "--count", `${branch}..${baseBranch}`], { timeoutMs: 20_000 })
    if (cnt.ok) behind = Number(cnt.stdout.trim()) || 0
    const tree = await git(repo, ["merge-tree", "--write-tree", "--name-only", baseBranch, branch], { timeoutMs: 30_000 })
    if (tree.ok) return { baseBranch, behind, conflict: false }
    if (tree.exitCode === 1 && !tree.timedOut && !tree.errorCode && !tree.signal) {
      const lines = tree.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
      const files = lines.filter((line, index) => !(index === 0 && /^[0-9a-f]{40,64}$/i.test(line))).slice(0, 20)
      return { baseBranch, behind, conflict: true, ...(files.length ? { conflictFiles: files } : {}) }
    }
    return undefined
  }

  private async supersedeDoneFile(worker: WorkerRecord, oldHandled: string | null): Promise<{ deleted: boolean; line: string | null }> {
    const cur = await this.readDoneFile(worker.doneFile)
    if (!cur) {
      worker.handledLine = null
      worker.pending = null
      return { deleted: false, line: null }
    }
    if (oldHandled === null || cur === oldHandled) {
      await fsp.rm(worker.doneFile, { force: true }).catch(() => {})
      worker.supersededLine = cur
      worker.handledLine = null
      worker.pending = null
      return { deleted: true, line: cur }
    }
    if (oldHandled) worker.supersededLine = oldHandled
    worker.handledLine = null
    worker.pending = null
    return { deleted: false, line: cur }
  }

  private nextWorkerName(state: ProjectState, task: TaskRecord, requested?: string): string {
    if (requested && requested.trim()) {
      const raw = requested.trim()
      const m = /^W-(\d+)\b/.exec(raw) ?? /\(W-(\d+)\)/.exec(raw)
      if (m) state.nextWorker = Math.max(state.nextWorker, Number(m[1]) + 1)
      return raw
    }
    const n = state.nextWorker
    state.nextWorker = n + 1
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const idVariants = [...new Set([task.id, task.id.replace(/[-\s]+/g, " "), task.id.replace(/[-\s]+/g, "")])]
      .map((v) => v.trim())
      .filter(Boolean)
    let cleanedTitle = task.title.trim()
    for (let pass = 0; pass < 2; pass++) {
      let stripped = false
      for (const variant of idVariants) {
        const re = new RegExp(`^(?:\\[|\\(|#)?${escape(variant)}(?:\\]|\\))?(?:$|[\\s:–—-]+)`, "i")
        if (re.test(cleanedTitle)) {
          cleanedTitle = cleanedTitle.replace(re, "")
          stripped = true
          break
        }
      }
      if (!stripped) break
    }
    const words = cleanedTitle
      .replace(/[^A-Za-z0-9 -]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .filter((w) => w && w !== "-")
      .slice(0, 4)
      .join(" ")
    return `${task.id} (W-${n}) ${words || "task"}`.trim()
  }

  private async branchForTask(repo: string, taskId: string): Promise<string | null> {
    const list = await worktreeList(repo)
    const e = list.find((x) => x.branch === taskBranchName(taskId))
    return e ? e.path : null
  }

  private async releaseHoldBranchLocked(state: ProjectState, store: StorePaths, task: TaskRecord): Promise<{ released: boolean; message?: string }> {
    if (!task.holdBranch) return { released: false }
    const repo = task.repo
    return this.withRepoOp(repo, async () => {
    const hold = task.holdBranch
    const shared = await statusPorcelain(repo)
    if (!shared.ok || shared.paths.length > 0) {
      return { released: false, message: `hold branch ${hold} remains because the shared checkout is dirty` }
    }
    const cur = await currentBranch(repo)
    const list = await worktreeList(repo)
    if (cur === hold) {
      const target = task.sharedBranch
      if (!target || isHoldBranch(target) || isCoordBranch(target)) {
        return { released: false, message: `hold branch ${hold} remains because the recorded shared branch is not usable` }
      }
      if (!(await localBranchExists(repo, target))) {
        return { released: false, message: `hold branch ${hold} remains because shared branch ${target} is missing` }
      }
      if (list.some((e) => e.branch === target && !samePath(e.path, repo))) {
        return { released: false, message: `hold branch ${hold} remains because ${target} is checked out in another worktree` }
      }
      const sw = await switchBranch(repo, target)
      if (!sw.ok) return { released: false, message: `hold branch ${hold} remains: ${sw.message}` }
    }
    const after = await worktreeList(repo)
    if (after.some((e) => e.branch === hold)) {
      return { released: false, message: `hold branch ${hold} remains because it is checked out in a worktree` }
    }
    const del = await deleteBranch(repo, hold, false)
    if (!del.ok) return { released: false, message: `hold branch ${hold} remains: ${del.message}` }
    task.holdBranch = null
    return { released: true }
    })
  }

  private async writeProjectDocs(store: StorePaths, state: ProjectState, updateText?: string): Promise<void> {
    if (updateText) state.lastUpdate = updateText
    await saveState(store.dir, state)
  }

  private isProjectActive(state: ProjectState): boolean {
    return !state.archived && !state.ownerStop
  }

  private async prepareWorktreeStart(repo: string, startPr: number | undefined, start: string | undefined): Promise<{ ok: true; start: string } | { ok: false; message: string }> {
    if (startPr !== undefined && startPr !== null) {
      const nameWithOwner = await this.repoSlug(repo)
      if (!nameWithOwner) return { ok: false, message: `could not determine the GitHub repository for ${repo} with gh repo view` }
      const remote = await resolveRemoteForOwner(repo, nameWithOwner)
      if (!remote) return { ok: false, message: `no local git remote in ${repo} matches GitHub repository ${nameWithOwner}` }
      const fetched = await fetchResolvedCommit(repo, remote, `pull/${startPr}/head`)
      if (!fetched.ok) return { ok: false, message: `fetching PR #${startPr} head failed: ${fetched.error}` }
      return { ok: true, start: fetched.sha }
    }
    return { ok: true, start: start || "HEAD" }
  }

  private async findBaseBranchForRepo(repo: string, taskId: string): Promise<string | null> {
    const r = await git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    if (!r.ok) return null
    const branches = r.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((b) => b && b !== `coord/${taskId}` && !isCoordBranch(b) && !isHoldBranch(b))
    if (branches.length === 0) return null
    for (const preferred of ["main", "master"]) {
      if (branches.includes(preferred)) return preferred
    }
    return branches.sort()[0]
  }

  /**
   * When `coord/<TASK-ID>` is checked out in the shared checkout, free it for a worktree.
   * A dirty shared checkout becomes a recorded checkout blocker; a clean one gets a hold/<TASK-ID> branch.
   */
  private async recoverSharedCheckout(
    state: ProjectState,
    task: TaskRecord,
    repo: string,
  ): Promise<{ ok: true; holdBranch?: string; sharedBranch?: string } | { ok: false; paths?: string[]; error: string }> {
    return this.withRepoOp(repo, async () => {
    const st = await statusPorcelain(repo)
    if (!st.ok) return { ok: false, error: `git status failed in ${repo}: ${st.error ?? "unknown error"}` }
    if (st.paths.length > 0) {
      task.checkoutBlocker = st.paths
      task.updatedAt = Date.now()
      return {
        ok: false,
        paths: st.paths,
        error: `The shared checkout at ${repo} has uncommitted changes: ${st.paths.join(", ")}. Ask the owner to commit or stash them, or switch the shared checkout to another branch, before task ${task.id} can use its branch.`,
      }
    }
    const list = await worktreeList(repo)
    const entry = list.find((e) => e.branch === taskBranchName(task.id) && samePath(e.path, repo))
    if (!entry) {
      task.checkoutBlocker = null
      return { ok: true, holdBranch: task.holdBranch ?? undefined, sharedBranch: task.sharedBranch ?? undefined }
    }
    let shared = task.sharedBranch
    if (!shared || shared === taskBranchName(task.id) || isCoordBranch(shared) || isHoldBranch(shared)) {
      shared = (await this.findBaseBranchForRepo(repo, task.id)) ?? undefined
    }
    let n = 1
    let hold = `hold/${task.id}`
    while ((await localBranchExists(repo, hold)) || list.some((e) => e.branch === hold)) {
      n++
      hold = `hold/${task.id}-${n}`
    }
    const sw = await git(repo, ["switch", "-c", hold])
    if (!sw.ok) {
      return { ok: false, error: `could not switch the shared checkout to ${hold}: ${(sw.stderr || sw.stdout || sw.error || "").trim()}` }
    }
    task.holdBranch = hold
    task.checkoutBlocker = null
    if (shared) task.sharedBranch = shared
    task.updatedAt = Date.now()
    return { ok: true, holdBranch: hold, sharedBranch: shared }
    })
  }

  // ---------------------------------------------------------------------
  // Project actions
  // ---------------------------------------------------------------------

  async projectAction(caller: Caller, args: any): Promise<ToolResult> {
    const action = String(args?.action ?? "status")
    if (action === "list") return this.listProjects(Boolean(args?.archived))
    if (action === "create") return this.createProject(caller, args ?? {})
    if (action === "attach" || action === "open") return this.attachProject(caller, args ?? {})
    if (action === "status") return this.statusProject(caller, args ?? {})
    if (action === "import" || action === "migrate") return this.importLegacyProject(caller, args ?? {})
    if (action === "archive") return this.archiveProject(caller, args ?? {})
    if (action === "unarchive") return this.unarchiveProject(caller, args ?? {})
    if (action === "stop") return this.stopProject(caller, args ?? {})
    if (action === "continue") return this.continueProject(caller, args ?? {})
    if (action === "add_workspace") return this.addWorkspace(caller, args ?? {})
    if (action === "remove_workspace") return this.removeWorkspace(caller, args ?? {})
    if (action === "write_bindings") return this.writeBindingsAction(caller, args ?? {})
    if (action === "set_worker_model") return this.setWorkerModel(caller, args ?? {})
    if (action === "set_worker_runtime") return this.setWorkerRuntime(caller, args ?? {})
    if (action === "set_worker_routing") return this.setWorkerRouting(caller, args ?? {})
    if (action === "set_wake_preview") return this.setWakePreview(caller, args ?? {})
    if (action === "set_preamble") return this.setGoalPreamble(caller, args ?? {})
    if (action === "set_verify") return this.setVerifyCommand(caller, args ?? {})
    if (action === "set_known_flakes") return this.setKnownFlakes(caller, args ?? {})
    if (action === "add_decision") {
      const ref = await this.resolveProjectRef(args?.slug, caller)
      return this.addDecision(caller, ref.slug, args ?? {})
    }
    throw new Error(`Unknown project action '${action}'.`)
  }

  private async listLegacyProjects(): Promise<any[]> {
    const root = projectsRoot(this.dataDir)
    let entries: any[] = []
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return []
    }
    const out: any[] = []
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "_user" || e.name.startsWith(".")) continue
      const dir = path.join(root, e.name)
      if (await exists(path.join(dir, "state.json"))) continue
      if (!(await exists(path.join(dir, "project.json")))) continue
      const project = await readJson<any>(path.join(dir, "project.json"), null)
      if (project && typeof project === "object") out.push(legacySummary(project, e.name, dir))
    }
    return out.sort((a, b) => String(a.slug).localeCompare(String(b.slug)))
  }

  private async listProjects(archivedOnly = false): Promise<ToolResult> {
    const all = await loadAllStates(this.dataDir)
    const out = all
      .filter((x) => (archivedOnly ? x.state.archived : !x.state.archived))
      .map((x) => ({ ...projectSummary(x.state), store: toPosix(x.store.dir) }))
    const legacy = (await this.listLegacyProjects()).filter((x) => (archivedOnly ? x.archived : !x.archived))
    return { ok: true, projects: out, legacy, showArchived: archivedOnly }
  }

  private async createProject(caller: Caller, args: any): Promise<ToolResult> {
    const v = validateSlug(String(args.slug ?? ""))
    if (!v.ok) return { ok: false, error: v.error }
    const slug = v.slug
    if (!args.workspace || !String(args.workspace).trim()) return { ok: false, error: "workspace is required" }
    const workspace = absPath(String(args.workspace))
    if (samePath(workspace, os.homedir())) return { ok: false, error: "The workspace cannot be the user's home directory." }

    return withFileLock(this.globalLockPath(), async () => {
      const store = storePaths(this.dataDir, slug)
      if (await exists(store.dir)) {
        const hasState = await exists(path.join(store.dir, "state.json"))
        const hasLegacyProject = await exists(path.join(store.dir, "project.json"))
        if (!hasState && hasLegacyProject) {
          return {
            ok: false,
            error: `A legacy project store exists for '${slug}'. Run oc_lp_project action "import" with slug "${slug}" to migrate it into the plugin format.`,
          }
        }
        return { ok: false, error: `A project store already exists for '${slug}'.` }
      }
      if (!(await exists(workspace))) {
        await ensureDir(workspace)
      } else if (!(await isDirectory(workspace))) {
        return { ok: false, error: `${workspace} exists and is not a directory.` }
      }
      const existingBinding = await readText(bindingPath(workspace))
      if (existingBinding !== null && !bindingNamesStore(existingBinding, store.dir, slug)) {
        return { ok: false, error: `${workspace} has a binding file that names another project.` }
      }

      // Initialize a repository in this exact folder when it is not already the root of a checkout.
      let top = (await isGitCheckout(workspace)) ? await gitToplevel(workspace) : null
      if (!top || !samePath(top, workspace)) {
        const init = await gitInit(workspace)
        if (!init.ok) return { ok: false, error: `git init in ${workspace} failed: ${init.stderr || init.stdout || init.error}` }
      }
      if (!(await isGitCheckout(workspace))) return { ok: false, error: `${workspace} is not a git checkout after git init.` }

      const all = await loadAllStates(this.dataDir)
      const usedPrefixes = new Set(all.map((x) => x.state.prefix.toUpperCase()))
      const letters = slug.replace(/[^a-z]/g, "").toUpperCase()
      let basePrefix = (letters || "XXX").slice(0, 3).padEnd(3, "X")
      let prefix = basePrefix
      let suffix = 2
      while (usedPrefixes.has(prefix)) {
        prefix = `${basePrefix}${suffix++}`
      }

      const date = dateString()
      const context = {
        "{{NAME}}": slug,
        "{{SLUG}}": slug,
        "{{PREFIX}}": prefix,
        "{{WORKSPACE}}": workspace,
        "{{DATE}}": date,
        "{{STORE}}": toPosix(store.dir),
        "{{OPENCODE_DATA}}": toPosix(this.dataDir),
      }
      const fillTemplate = (text: string) => {
        let out = text
        for (const [k, val] of Object.entries(context)) out = out.replaceAll(k, val)
        return out
      }
      const prefs = await loadTemplate(this.templatesDir, "preferences.md")
      const workers = await loadTemplate(this.templatesDir, "workers.md")
      const boundaries = await loadTemplate(this.templatesDir, "boundaries.md")

      let state = emptyState({ slug, prefix, workspace, coordinatorSessionID: caller.sessionID })
      const now = Date.now()
      const taskInputs: any[] = Array.isArray(args.tasks) ? args.tasks : []
      for (const item of taskInputs) {
        const data = typeof item === "string" ? { title: item } : item || {}
        const title = String(data.title ?? "").trim()
        if (!title) continue
        const id = `${prefix}-${state.nextId++}`
        state.tasks.push({
          id,
          title,
          goal: data.goal !== undefined ? textField(data.goal) : title,
          doneBar: textField(data.doneBar),
          constraints: textField(data.constraints),
          status: "Queued",
          form: data.form === "shared" ? "shared" : "worktree",
          repo: data.repo ? absPath(String(data.repo)) : workspace,
          pr: normalizePr(data.pr),
          shipPr: Boolean(data.shipPr),
          joins: Array.isArray(data.joins) ? data.joins.map(String) : [],
          parentId: data.parentId ?? null,
          goalId: data.goalId ? String(data.goalId) : null,
          createdAt: now,
          updatedAt: now,
        })
      }
      state.lastUpdate = `${date} — store created.`

      // Persist the store, templates, state, and binding BEFORE running git identity checks. A commit failure must
      // leave the project and its Queued tasks in place so the owner can fix git and retry.
      let bindings: any[] = []
      let createdStore = false
      try {
        await ensureDir(store.dir)
        createdStore = true
        await ensureDir(store.docs)
        await ensureDir(store.internal)
        await ensureDir(store.media)
        await ensureDir(path.join(store.dir, "principles"))
        await fsp.writeFile(store.archived, "", "utf8")
        await fsp.writeFile(store.preferences, fillTemplate(prefs), "utf8")
        await fsp.writeFile(path.join(store.dir, "principles", "workers.md"), workers, "utf8")
        await fsp.writeFile(path.join(store.dir, "principles", "boundaries.md"), boundaries, "utf8")
        await withFileLock(store.lock, async () => {
          await saveState(store.dir, state)
          bindings = await writeAllBindings(store.dir, state)
        })
      } catch (err) {
        if (createdStore) await fsp.rm(store.dir, { recursive: true, force: true }).catch(() => {})
        throw err
      }

      let gitIdentity: any = null
      let needsApproval = false
      let gitWarning: string | undefined
      let identityNote: { name: string; email: string; setName: boolean; setEmail: boolean } | null = null
      let approvalEntry: { repo: string; files: string[]; secrets?: string[]; createdGitignore: boolean } | null = null
      if (args.initGit !== false) {
        const idRes = await ensureGitIdentity(workspace, slug, { gitName: args.gitName, gitEmail: args.gitEmail })
        gitIdentity = idRes
        if (!idRes.ok && idRes.needsApproval) {
          needsApproval = true
          approvalEntry = {
            repo: workspace,
            files: idRes.files ?? [],
            secrets: idRes.secrets ?? [],
            createdGitignore: Boolean(idRes.createdGitignore),
          }
        } else if (!idRes.ok) {
          gitWarning = idRes.message ?? "git identity check failed"
        } else if (idRes.identity && (idRes.identity.setName || idRes.identity.setEmail)) {
          identityNote = idRes.identity
        }
      }
      await withFileLock(store.lock, async () => {
        // The project is already visible; reload so concurrent task/state edits made during git setup survive.
        const latest = (await loadState(store.dir)) ?? state
        if (approvalEntry) setPendingInitialCommit(latest, workspace, approvalEntry)
        else if (gitWarning) latest.gitError = gitWarning
        else if (identityNote && latest.overnight?.planFile) {
          await this.noteGitIdentityInPlan(store, latest, identityNote, workspace)
        }
        await saveState(store.dir, latest)
        state = latest
      })

      const pending = getPendingInitialCommit(state, workspace)
      const approvalFiles = needsApproval ? pending?.files ?? [] : []
      const approvalSecrets = needsApproval ? pending?.secrets ?? [] : []
      const approvalGitignore = needsApproval ? Boolean(pending?.createdGitignore) : false
      const userPreferences = await this.readUserPreferences()
      return {
        ok: true,
        project: projectSummary(state),
        store: toPosix(store.dir),
        tasks: state.tasks.map((t) => taskBrief(t)),
        bindings,
        ...(userPreferences.lines.length ? { userPreferences } : {}),
        gitIdentity: gitIdentity
          ? {
              ok: gitIdentity.ok,
              identity: gitIdentity.identity ?? null,
              needsApproval,
              ...(gitIdentity.message ? { message: gitIdentity.message } : {}),
              ...(Boolean(gitIdentity.createdGitignore) || approvalGitignore ? { createdGitignore: true } : {}),
            }
          : null,
        needsInitialCommitApproval: needsApproval,
        ...(gitWarning ? { warning: gitWarning, tasksQueued: true } : {}),
        ...(needsApproval ? { files: approvalFiles, secrets: approvalSecrets, createdGitignore: approvalGitignore } : {}),
      }
    })
  }

  private async noteGitIdentityInPlan(
    store: StorePaths,
    state: ProjectState,
    identity: { name: string; email: string; setName: boolean; setEmail: boolean },
    repo: string,
  ): Promise<void> {
    const plan = state.overnight?.planFile
    if (!plan || !state.overnight?.inEffect) return
    const file = path.isAbsolute(plan) ? plan : path.join(store.dir, plan)
    try {
      if (!(await exists(file))) return
      const before = (await readText(file)) ?? ""
      const repoLabel = toPosix(absPath(repo))
      const marker = `for \`${repoLabel}\``
      if (before.includes(marker)) return
      const line = `\n- Git identity recorded by the plugin ${marker}: name \`${identity.name}\`${identity.setName ? " (set)" : ""}, email \`${identity.email}\`${identity.setEmail ? " (set)" : ""}.\n`
      await fsp.appendFile(file, line, "utf8")
    } catch {}
  }

  private async workspaceProblem(state: ProjectState, storeDir: string): Promise<string | null> {
    if (!state.workspace) return "workspace path is empty"
    if (samePath(state.workspace, os.homedir())) return "the recorded workspace is the user's home directory"
    if (!(await isDirectory(state.workspace))) return `the recorded workspace directory does not exist (${state.workspace})`
    const binding = await readText(bindingPath(state.workspace))
    if (binding !== null && !bindingNamesStore(binding, storeDir, state.slug)) return "the binding file in the recorded workspace names another store"
    return null
  }

  private async chooseRelocatedWorkspace(state: ProjectState, store: StorePaths, preferred?: string): Promise<{ path?: string; error?: string }> {
    const home = os.homedir()
    const suitability = async (candidate: string): Promise<{ ok: true } | { ok: false; reason: string }> => {
      if (!candidate) return { ok: false, reason: "path is empty" }
      if (samePath(candidate, home)) return { ok: false, reason: "it is the user's home directory" }
      if (/^[a-z]:[\\/]?$/i.test(candidate) || candidate === path.parse(candidate).root) return { ok: false, reason: "it is a filesystem root" }
      if (await exists(candidate)) {
        if (!(await isDirectory(candidate))) return { ok: false, reason: "it exists and is not a directory" }
        const existingBinding = await readText(bindingPath(candidate))
        if (existingBinding !== null && !bindingNamesStore(existingBinding, store.dir, state.slug)) {
          return { ok: false, reason: "its binding file names another project" }
        }
      }
      return { ok: true }
    }
    if (preferred && String(preferred).trim()) {
      const p = absPath(String(preferred))
      const check = await suitability(p)
      if (!check.ok) return { error: `The requested newWorkspace ${p} cannot be used: ${check.reason}.` }
      return { path: p }
    }
    const base = path.join(home, "projects")
    let n = 0
    while (n < 1000) {
      const candidate = absPath(path.join(base, n === 0 ? state.slug : `${state.slug}-${n + 1}`))
      const check = await suitability(candidate)
      if (!check.ok) {
        n++
        continue
      }
      if (await exists(candidate)) {
        const entries = await fsp.readdir(candidate).catch(() => ["?"])
        if (entries.length > 0) {
          n++
          continue
        }
      }
      return { path: candidate }
    }
    return { error: "could not choose a valid replacement workspace" }
  }

  private async relocateWorkspaceLocked(
    state: ProjectState,
    store: StorePaths,
    preferred?: string,
  ): Promise<{ ok: boolean; from: string; to?: string; reason?: string; bindings?: any[]; gitIdentity?: any; error?: string }> {
    const problem = await this.workspaceProblem(state, store.dir)
    if (!problem) return { ok: true, from: state.workspace, to: state.workspace }
    const oldWorkspace = state.workspace
    // Relocating rewrites paths; doing that while work is still active in the old workspace would point its
    // checkout and worker done file at files that were never moved. Wait until active tasks are finished.
    const blockingTasks = state.tasks.filter((t) => {
      if (t.status !== "In Progress" && t.status !== "For Review") return false
      if (!samePath(t.repo, oldWorkspace)) return false
      if (!(t.checkout || t.branch || t.worker)) return false
      const parked = Boolean(t.archiveStopped || t.stoppedByOwner)
      const workerActive = Boolean(t.worker && ["running", "starting", "finishing"].includes(t.worker.status))
      return !(parked && !workerActive)
    })
    if (blockingTasks.length > 0) {
      return {
        ok: false,
        from: oldWorkspace,
        reason: problem,
        error: `The workspace is invalid (${problem}), but relocation waits for active tasks: ${blockingTasks.map((t) => `${t.id} (${t.status})`).join(", ")}. Finish or cancel them (or merge/move their work) and run an owner turn again.`,
      }
    }
    const choice = await this.chooseRelocatedWorkspace(state, store, preferred)
    if (choice.error || !choice.path) return { ok: false, from: oldWorkspace, reason: problem, error: choice.error ?? "could not choose a valid replacement workspace" }
    const newWorkspace = choice.path
    await ensureDir(newWorkspace)
    let top = (await isGitCheckout(newWorkspace)) ? await gitToplevel(newWorkspace) : null
    if (!top || !samePath(top, newWorkspace)) {
      const init = await gitInit(newWorkspace)
      if (!init.ok) return { ok: false, from: oldWorkspace, to: newWorkspace, reason: problem, error: `git init failed in ${newWorkspace}: ${init.stderr || init.stdout || init.error}` }
    }

    const rewrite = (value: string | null | undefined): string | null | undefined => {
      if (!value) return value
      if (samePath(value, oldWorkspace)) return newWorkspace
      if (pathWithin(value, oldWorkspace)) {
        const rel = path.relative(path.resolve(oldWorkspace), path.resolve(value))
        return absPath(path.join(newWorkspace, rel))
      }
      return value
    }
    state.workspace = newWorkspace
    state.gitError = null
    const requeuedTasks: string[] = []
    for (const task of state.tasks) {
      const open = task.status === "Queued" || task.status === "In Progress" || task.status === "For Review"
      if (open && samePath(task.repo, oldWorkspace)) {
        task.repo = newWorkspace
        if (task.status === "In Progress" && (task.archiveStopped || task.stoppedByOwner)) {
          // Nothing was moved to the new workspace, so restart this parked task from Queued.
          task.status = "Queued"
          task.checkout = null
          task.branch = null
          task.worker = null
          task.holdBranch = null
          task.archiveStopped = false
          task.stoppedByOwner = false
          task.checkoutBlocker = null
          task.relocationRequeued = true
          requeuedTasks.push(task.id)
        }
      }
      if (task.status === "Queued") task.checkout = null
      task.checkoutBlocker = null
      if (task.pr?.repo && pathWithin(task.pr.repo, oldWorkspace)) task.pr = { ...task.pr, repo: undefined }
      task.updatedAt = Date.now()
    }
    // Nothing was physically moved: worktrees and worker done files under the old workspace keep their real
    // paths, and pending initial-commit approvals for the old workspace are stale.
    clearPendingInitialCommitsUnder(state, oldWorkspace)
    // Update path text in owner-editable store files.
    const textFiles: string[] = [store.preferences]
    for (const sub of ["principles", "docs", "internal"]) {
      const dir = path.join(store.dir, sub)
      try {
        for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
          if (e.isFile() && /\.(md|txt)$/i.test(e.name)) textFiles.push(path.join(dir, e.name))
        }
      } catch {}
    }
    const oldPosix = toPosix(oldWorkspace)
    const newPosix = toPosix(newWorkspace)
    for (const file of textFiles) {
      const text = await readText(file)
      if (text === null) continue
      if (!text.includes(oldWorkspace) && !text.includes(oldPosix)) continue
      const updatedText = text.split(oldWorkspace).join(newWorkspace).split(oldPosix).join(newPosix)
      await fsp.writeFile(file, updatedText, "utf8").catch(() => {})
    }

    // Remove the old binding only when it exists and clearly names this store.
    let removedOldBinding: string | null = null
    if (!samePath(oldWorkspace, newWorkspace) && !samePath(oldWorkspace, os.homedir()) && (await isDirectory(oldWorkspace))) {
      const oldBinding = bindingPath(oldWorkspace)
      const content = await readText(oldBinding)
      if (content !== null && bindingNamesStore(content, store.dir, state.slug)) {
        await fsp.rm(oldBinding, { force: true }).catch(() => {})
        removedOldBinding = oldBinding
      }
    }

    let gitIdentity: any = null
    const idRes = await ensureGitIdentity(newWorkspace, state.slug, {})
    gitIdentity = idRes
    if (!idRes.ok && idRes.needsApproval) {
      setPendingInitialCommit(state, newWorkspace, {
        repo: newWorkspace,
        files: idRes.files ?? [],
        secrets: idRes.secrets ?? [],
        createdGitignore: Boolean(idRes.createdGitignore),
      })
    } else if (!idRes.ok) {
      state.gitError = idRes.message ?? "git identity check failed in the relocated workspace"
    } else if (idRes.identity && (idRes.identity.setName || idRes.identity.setEmail)) {
      await this.noteGitIdentityInPlan(store, state, idRes.identity, newWorkspace)
    }
    await this.writeProjectDocs(store, state, `${dateString()} — workspace relocated from ${oldPosix} to ${newPosix} (${problem}).`)
    const bindings = await writeAllBindings(store.dir, state)
    return { ok: true, from: oldWorkspace, to: newWorkspace, reason: problem, bindings, gitIdentity, removedOldBinding, requeuedTasks }
  }

  private async attachProject(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    const wake = Boolean(args.wake)
    const reconciled: any[] = []
    const result = await this.withProject(slug, async (state, store) => {
      let relocation: any = null
      let checkoutRecovery: any[] = []
      if (!wake && !state.archived && !state.ownerStop) {
        if (await this.workspaceProblem(state, store.dir)) {
          relocation = await this.relocateWorkspaceLocked(state, store, args.newWorkspace)
        }
        for (const task of state.tasks) {
          if (task.status !== "Queued" || task.form !== "worktree" || !task.repo) continue
          if (!(await isGitCheckout(task.repo))) continue
          const branch = await currentBranch(task.repo)
          if (branch === taskBranchName(task.id)) {
            const rec = await this.recoverSharedCheckout(state, task, task.repo)
            if (rec.ok) checkoutRecovery.push({ taskId: task.id, action: "hold-created", holdBranch: rec.holdBranch ?? null })
            else checkoutRecovery.push({ taskId: task.id, action: "checkout-blocked", paths: rec.paths ?? [], error: rec.error })
          } else if (task.checkoutBlocker) {
            // The task branch is no longer checked out in the shared checkout, so the blocker is resolved even if
            // unrelated dirty files remain there.
            task.checkoutBlocker = null
            checkoutRecovery.push({ taskId: task.id, action: "checkout-cleared" })
          }
        }
      }
      if (!wake && !state.archived && (state.coordinatorSessionID !== caller.sessionID || relocation || checkoutRecovery.length > 0)) {
        if (!wake && state.coordinatorSessionID !== caller.sessionID) state.coordinatorSessionID = caller.sessionID
        await this.writeProjectDocs(store, state)
      }
      let bindingWarnings: any[] = []
      if (!wake && !state.archived && !state.ownerStop) {
        const bindings = await writeAllBindings(store.dir, state)
        bindingWarnings = bindings.filter((b: any) => !b.written)
      }
      const openTasks = state.tasks.filter((t) => t.status !== "Done" && t.status !== "Canceled")
      // Keep the per-turn attach payload lean: active tasks get compact rows, For Review
      // tasks are listed by id, and full reports stay in oc_lp_task get/result.
      const taskViews: any[] = []
      for (const t of openTasks) {
        if (t.status === "For Review") continue
        let unhandledDoneLine: string | null = null
        if (t.status === "In Progress" && t.worker && t.worker.status !== "finishing" && t.worker.status !== "cancelled") {
          const line = await this.readDoneFile(t.worker.doneFile)
          if (line && line !== (t.worker.handledLine ?? null) && !t.worker.pending) unhandledDoneLine = line
        }
        const view = taskBrief(t, { includeNullBlocker: true })
        if (t.repo !== state.workspace) view.repo = t.repo
        if (unhandledDoneLine) view.unhandledDoneLine = unhandledDoneLine
        taskViews.push(view)
      }
      const joinReady: any[] = []
      const byGoal = new Map<string, TaskRecord[]>()
      for (const t of state.tasks) {
        if (!t.goalId) continue
        const arr = byGoal.get(t.goalId) ?? []
        arr.push(t)
        byGoal.set(t.goalId, arr)
      }
      const completedJoins = new Set(state.completedJoins ?? [])
      for (const [goalId, tasks] of byGoal.entries()) {
        if (completedJoins.has(goalId)) continue
        const active = tasks.filter((t) => t.status !== "Canceled")
        if (active.length < 2) continue
        if (!active.every((t) => t.status === "For Review" || t.status === "Done")) continue
        const ids = new Set(active.map((t) => t.id))
        const hasJoin = state.tasks.some((t) => t.status !== "Canceled" && (t.joins ?? []).some((j) => ids.has(j)))
        if (!hasJoin) joinReady.push({ goalId, sliceIds: active.map((t) => t.id).sort() })
      }
      const pendingInitialCommits = allPendingInitialCommits(state)
      const userPreferences = await this.readUserPreferences()
      return {
        ok: true,
        wake,
        project: projectBrief(state),
        store: toPosix(store.dir),
        archived: state.archived,
        ownerStop: state.ownerStop,
        coordinatorSessionID: state.coordinatorSessionID ?? null,
        tasks: taskViews,
        forReview: state.tasks.filter((t) => t.status === "For Review").map((t) => t.id),
        queued: state.tasks.filter((t) => t.status === "Queued").map((t) => t.id),
        awaitingOwner: state.tasks
          .filter((t) => t.awaitingOwner && t.ownerQuestion)
          .map((t) => ({ id: t.id, question: t.ownerQuestion })),
        dueWatches: await this.armedWatches(state),
        ...(pendingInitialCommits.length ? { pendingInitialCommits } : {}),
        ...(bindingWarnings.length ? { bindingWarnings } : {}),
        ...(userPreferences.lines.length ? { userPreferences } : {}),
        ...(relocation ? { relocation } : {}),
        ...(checkoutRecovery.length ? { checkoutRecovery } : {}),
        joinReady,
        ...(state.overnight && (state.overnight.inEffect || state.overnight.reportDue || state.overnight.planFile) ? { overnight: state.overnight } : {}),
      }
    })
    if (result && (result as any).archived === false && (result as any).ownerStop === false) {
      const found = await this.reconcileIdleWorkers(slug).catch(() => [])
      if (found.length) reconciled.push(...found)
    }
    if (reconciled.length > 0 && result && typeof result === "object") (result as any).reconciled = reconciled
    return result
  }

  async reconcileIdleWorkers(onlySlug?: string): Promise<any[]> {
    const all = await loadAllStates(this.dataDir)
    const reconciled: any[] = []
    for (const { slug, state } of all) {
      if (onlySlug && slug !== onlySlug) continue
      if (state.archived || state.ownerStop) continue
      for (const t of state.tasks) {
        if (t.status !== "In Progress") continue
        const w = t.worker
        if (!w || !w.sessionID || workerRuntimeOf(w) !== "opencode") continue
        const staleFinishing = w.status === "finishing" && Date.now() - (w.finishingSince ?? 0) > 60_000
        if (w.status !== "starting" && w.status !== "running" && !staleFinishing) continue
        try {
          const info = await this.ctx.session.get({ sessionID: w.sessionID })
          const idleAt = info?.time?.idle
          const busyAt = info?.time?.busy
          const isIdle = idleAt !== undefined && idleAt !== null && (!busyAt || idleAt >= busyAt)
          if (info && (isIdle || info.outcome)) {
            const bg = await this.sessionBackground(w.sessionID)
            if (bg.length > 0 && (w.backgroundResumes ?? 0) >= 1) continue
            const r = await this.onIdle(w.sessionID, undefined, { verifyIdle: true })
            if ((r as any).handled) reconciled.push({ taskId: t.id, ...(r as any) })
          }
        } catch {
          // A transient session lookup failure must not finalize a still-running worker.
        }
      }
      for (const t of state.tasks) {
        if (t.status !== "In Progress") continue
        const w = t.worker
        if (!w || !w.sessionID || workerRuntimeOf(w) !== "grok-build-cli") continue
        if (w.status !== "starting" && w.status !== "running" && w.status !== "finishing") continue
        const shared = this.sharedGrok()
        const key = this.grokKey(w.sessionID)
        const client = shared.clients.get(key)?.client
        if (client?.alive || shared.pendingTurns.get(key)?.attempt === w.attempt) continue
        if (w.runtimePid && w.runtimePid !== process.pid && isProcessAlive(w.runtimePid)) continue
        if (client && !client.alive) {
          const removed = this.removeGrokClient(w.sessionID, client)
          if (removed) await removed.client.close().catch(() => {})
        }
        try {
          const r = await this.finalizeGrokTurn(
            w.sessionID,
            w.attempt,
            { sessionError: "Grok worker process was lost (plugin restarted or process exited)" },
            { lost: true },
          )
          if ((r as any).handled) reconciled.push({ taskId: t.id, ...(r as any) })
        } catch {}
      }
    }
    return reconciled
  }

  private async armedWatches(state: ProjectState): Promise<any[]> {
    const out: any[] = []
    for (const w of state.watches) {
      if (watchIsEnded(w) || watchIsPaused(w)) continue
      if (isPrWatch(w)) {
        const t = this.taskById(state, w.taskId)
        if (!t || t.status === "Done" || t.status === "Canceled") continue
        out.push({ id: w.id, kind: w.kind, taskId: w.taskId, pr: w.pr, nextDueAt: w.nextDueAt })
      } else if (isSubWatch(w)) {
        if (w.nextDueAt === null) continue
        out.push({ id: w.id, kind: w.kind, name: w.name, taskId: w.taskId ?? null, nextDueAt: w.nextDueAt, expiresAt: w.expiresAt ?? null })
      } else {
        if (w.at === null) continue
        out.push({ id: w.id, kind: w.kind, nextDueAt: w.at })
      }
    }
    return out
  }

  private async statusProject(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const store = storePaths(this.dataDir, ref.slug)
    const { state } = await this.currentState(ref.slug)
    const openTasks = state.tasks.filter((t) => t.status !== "Done" && t.status !== "Canceled")
    const pendingInitialCommits = allPendingInitialCommits(state)
    return {
      ok: true,
      readOnly: true,
      project: projectBrief(state),
      store: toPosix(store.dir),
      archived: state.archived,
      ownerStop: state.ownerStop,
      coordinatorSessionID: state.coordinatorSessionID ?? null,
      tasks: openTasks.map((t) => {
        const view = taskBrief(t, { includeNullBlocker: true })
        if (t.repo !== state.workspace) view.repo = t.repo
        return view
      }),
      forReview: state.tasks.filter((t) => t.status === "For Review").map((t) => t.id),
      queued: state.tasks.filter((t) => t.status === "Queued").map((t) => t.id),
      dueWatches: await this.armedWatches(state),
      ...(pendingInitialCommits.length ? { pendingInitialCommits } : {}),
      ...(state.pendingInitialCommit ? { pendingInitialCommit: state.pendingInitialCommit } : {}),
      ...(await this.readUserPreferences().then((p) => (p.lines.length ? { userPreferences: p } : {}))),
      ...(state.gitError ? { gitError: state.gitError } : {}),
    }
  }

  private async importLegacyProject(caller: Caller, args: any): Promise<ToolResult> {
    const rawSlug = String(args?.slug ?? args?.name ?? "").trim()
    const v = validateSlug(rawSlug)
    if (!v.ok) return { ok: false, error: v.error }
    const slug = v.slug
    return withFileLock(this.globalLockPath(), async () => {
      const root = projectsRoot(this.dataDir)
      let entries: any[] = []
      try {
        entries = await fsp.readdir(root, { withFileTypes: true })
      } catch {}
      let legacyDir: string | null = null
      let legacyProject: any = null
      let legacyDirName = ""
      for (const e of entries) {
        if (!e.isDirectory() || e.name === "_user" || e.name.startsWith(".")) continue
        const dir = path.join(root, e.name)
        if (await exists(path.join(dir, "state.json"))) continue
        const project = await readJson<any>(path.join(dir, "project.json"), null)
        if (!project) continue
        const names = [e.name, normalizeSlug(String(project.slug ?? "")), normalizeSlug(String(project.name ?? ""))]
        if (names.includes(slug)) {
          legacyDir = dir
          legacyProject = project
          legacyDirName = e.name
          break
        }
      }
      if (!legacyDir) {
        const state = storePaths(this.dataDir, slug)
        if (await exists(state.state)) return { ok: false, error: `Project '${slug}' already uses state.json; use attach instead of import.` }
        return { ok: false, error: `No legacy project store (project.json without state.json) was found for '${slug}'.` }
      }
      if (!String(legacyProject?.workspace ?? "").trim()) {
        return { ok: false, error: `Legacy project.json in ${legacyDir} has no workspace recorded; add its workspace path before importing.` }
      }
      const oldStoreDir = legacyDir
      let finalDir = storePaths(this.dataDir, slug).dir
      if (!samePath(legacyDir, finalDir)) {
        if (await exists(finalDir)) return { ok: false, error: `Cannot rename legacy store ${legacyDir}: ${finalDir} already exists.` }
        await fsp.rename(legacyDir, finalDir)
      }
      const parsed = await parseLegacyStore(finalDir)
      const state = parsed.state
      state.slug = slug
      if (!state.coordinatorSessionID) state.coordinatorSessionID = caller.sessionID
      const backups: string[] = []
      for (const name of ["notes.md", "handoff.md", "preferences.md"]) {
        const src = path.join(finalDir, name)
        const dst = path.join(finalDir, name.replace(/\.md$/i, "-legacy.md"))
        if ((await exists(src)) && !(await exists(dst))) {
          await fsp.copyFile(src, dst)
          backups.push(dst)
        }
      }
      const oldPrefsBackup = path.join(finalDir, "preferences-legacy.md")
      if (await exists(oldPrefsBackup)) {
        parsed.warnings.push(
          "Old preferences.md was preserved as preferences-legacy.md and replaced with the plugin-aware template; review the backup for custom owner rules and copy any you still want into preferences.md.",
        )
      }
      const prefsTpl = await loadTemplate(this.templatesDir, "preferences.md")
      const prefContext: Record<string, string> = {
        "{{NAME}}": state.name,
        "{{SLUG}}": state.slug,
        "{{PREFIX}}": state.prefix,
        "{{WORKSPACE}}": state.workspace,
        "{{DATE}}": dateString(),
        "{{STORE}}": toPosix(finalDir),
        "{{OPENCODE_DATA}}": toPosix(this.dataDir),
      }
      let filledPrefs = prefsTpl
      for (const [key, value] of Object.entries(prefContext)) filledPrefs = filledPrefs.replaceAll(key, value)
      await fsp.writeFile(path.join(finalDir, "preferences.md"), filledPrefs, "utf8")
      const workers = await loadTemplate(this.templatesDir, "workers.md")
      const boundaries = await loadTemplate(this.templatesDir, "boundaries.md")
      await ensureDir(path.join(finalDir, "principles"))
      await ensureDir(path.join(finalDir, "docs"))
      await ensureDir(path.join(finalDir, "internal"))
      await ensureDir(path.join(finalDir, "media"))
      if (!(await exists(path.join(finalDir, "archived.md")))) await fsp.writeFile(path.join(finalDir, "archived.md"), "", "utf8")
      await fsp.writeFile(path.join(finalDir, "principles", "workers.md"), workers, "utf8")
      await fsp.writeFile(path.join(finalDir, "principles", "boundaries.md"), boundaries, "utf8")
      state.lastUpdate = `${dateString()} — imported from the legacy prose store.`
      // When the directory was renamed (for example a legacy slug with spaces), its old binding still names the
      // old store path/slug. Remove only bindings that demonstrably belong to the legacy identity, then rewrite.
      const legacySlugRaw = String(legacyProject?.slug ?? legacyDirName ?? "").trim()
      const legacyNameRaw = String(legacyProject?.name ?? legacySlugRaw).trim()
      const legacyMatch = (content: string): boolean => {
        if (bindingNamesStore(content, oldStoreDir, legacyDirName)) return true
        if (legacySlugRaw && bindingNamesStore(content, oldStoreDir, normalizeSlug(legacySlugRaw))) return true
        const norm = content.toLowerCase().replace(/\\/g, "/")
        const oldPosix = toPosix(oldStoreDir).toLowerCase()
        if (norm.includes(oldPosix)) return true
        if (legacyNameRaw && new RegExp(`(?:store slug:\\s*\`?|^-\\s*slug:\\s*\`?)${legacyNameRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\`?\\s*$`, "im").test(content)) return true
        return false
      }
      for (const ws of [state.workspace, ...state.extraWorkspaces]) {
        if (!ws || samePath(ws, os.homedir())) continue
        const b = bindingPath(ws)
        const content = await readText(b)
        if (content !== null && legacyMatch(content)) await fsp.rm(b, { force: true }).catch(() => {})
      }
      let bindings: any[] = []
      await withFileLock(path.join(finalDir, ".lock"), async () => {
        await saveState(finalDir, state)
        bindings = state.archived ? [] : await writeAllBindings(finalDir, state)
      })
      return {
        ok: true,
        migrated: true,
        project: projectSummary(state),
        store: toPosix(finalDir),
        tasks: state.tasks.map(taskDisplay),
        bindings,
        backups,
        warnings: parsed.warnings,
        legacyWatchers: parsed.legacyWatchers,
        message:
          "The legacy store is now a plugin-managed store. Old shell watchers/automations are not re-armed; the plugin's worker idle hook handles future completions. Tell the owner to reload/restart OpenCode so old cached instructions are replaced.",
      }
    })
  }

  private async archiveProject(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    const toInterrupt: { sessionID: string; runtime?: WorkerRuntime }[] = []
    const interruptTasks: { sessionID: string; taskId: string }[] = []
    const clearInterruptFlags = async (projectSlug: string, targets: { sessionID: string; taskId: string }[]) => {
      if (targets.length === 0) return
      await this.withProject(projectSlug, async (state, store) => {
        let changed = false
        for (const target of targets) {
          const task = this.taskById(state, target.taskId)
          if (task?.worker?.sessionID === target.sessionID && task.worker.interruptingUntil) {
            task.worker.interruptingUntil = undefined
            changed = true
          }
        }
        if (changed) await this.writeProjectDocs(store, state)
      })
    }
    const info = await this.withProject(slug, async (state, store) => {
      state.archived = true
      const keptOwnerQuestions: string[] = []
      const stoppedTasks: string[] = []
      for (const w of state.watches) {
        if (isSubWatch(w)) {
          if (!w.ended && !w.paused) {
            w.paused = "archive"
            w.retryAt = null
            w.pendingWake = null
          }
        } else if (isPrWatch(w)) {
          if (!w.ended && !w.paused) {
            w.paused = "archive"
            w.retryAt = null
            w.pendingWake = null
          }
        } else if (isReportWatch(w)) {
          if (!w.ended && !w.paused) {
            w.paused = "archive"
            w.retryAt = null
            w.pendingWake = null
          }
        }
      }
      for (const task of state.tasks) {
        if (task.status !== "In Progress") continue
        if (task.awaitingOwner) {
          keptOwnerQuestions.push(task.id)
          continue
        }
        const worker = task.worker
        if (!worker) {
          task.archiveStopped = true
          stoppedTasks.push(task.id)
          continue
        }
        const handled = worker.handledLine || worker.pending?.line || null
        const stoppedReason = worker.stoppedReason ?? (worker.pending?.line?.startsWith("stopped") ? worker.pending.line : null)
        const checkoutBlocked = Boolean(stoppedReason && /checked out at the shared workspace/i.test(stoppedReason))
        if (checkoutBlocked) {
          worker.notifyPending = null
          task.archiveStopped = true
          stoppedTasks.push(task.id)
          if (worker.status === "running" || worker.status === "starting") {
            worker.expectedCancel = true
            if (worker.sessionID) {
              toInterrupt.push({ sessionID: worker.sessionID, runtime: workerRuntimeOf(worker) })
              worker.interruptingUntil = Date.now() + 60_000
              interruptTasks.push({ sessionID: worker.sessionID, taskId: task.id })
            }
          }
          worker.status = "stopped"
          continue
        }
        worker.notifyPending = null
        // ordinary running/stopped worker: clear its done file when it matches what was handled, then stop
        if (worker.sessionID) {
          worker.expectedCancel = true
          toInterrupt.push({ sessionID: worker.sessionID, runtime: workerRuntimeOf(worker) })
          worker.interruptingUntil = Date.now() + 60_000
          interruptTasks.push({ sessionID: worker.sessionID, taskId: task.id })
        }
        const cur = await this.readDoneFile(worker.doneFile)
        if (cur && (handled === null || cur === handled)) {
          await fsp.rm(worker.doneFile, { force: true }).catch(() => {})
          worker.supersededLine = cur
        }
        worker.handledLine = null
        worker.pending = null
        worker.status = "stopped"
        task.archiveStopped = true
        stoppedTasks.push(task.id)
      }
      const removedBindings = await removeBindings(store.dir, state)
      await this.writeProjectDocs(store, state, `${dateString()} — archived.`)
      const pausedSubscriptions = state.watches.filter((w) => isSubWatch(w) && w.paused === "archive").map((w) => w.id)
      const pausedWatches = state.watches
        .filter((w) => w.paused === "archive")
        .map((w) => ({
          id: w.id,
          kind: w.kind,
          ...(isSubWatch(w) ? { name: w.name } : {}),
          ...(isPrWatch(w) ? { taskId: w.taskId, pr: w.pr } : {}),
          ...(isReportWatch(w) ? { at: w.at } : {}),
        }))
      return {
        ok: true,
        archived: true,
        stoppedTasks,
        keptOwnerQuestions,
        pausedSubscriptions,
        pausedWatches,
        removedBindings,
        interrupted: toInterrupt,
      }
    })
    const interrupted: { sessionID: string; ok: boolean; error?: string }[] = []
    for (const target of toInterrupt) {
      interrupted.push(await this.interruptSessionTarget(target))
    }
    await clearInterruptFlags(slug, interruptTasks).catch(() => {})
    const stateView = await this.currentState(slug)
    return { ...info, interrupted, project: projectSummary(stateView.state) }
  }

  private async unarchiveProject(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    const resumedParents: { taskId: string; error?: string }[] = []
    const phase = await this.withProject(slug, async (state, store) => {
      state.archived = false
      if (caller.sessionID) state.coordinatorSessionID = caller.sessionID
      const now = Date.now()
      const problem = await this.workspaceProblem(state, store.dir)
      const bindings = await writeAllBindings(store.dir, state)
      if (state.ownerStop) {
        for (const w of state.watches) {
          if (w.paused === "archive") w.paused = "stop"
        }
        await this.writeProjectDocs(store, state, `${dateString(now)} — unarchived; owner stop remains in effect.`)
        return { ownerStillStopped: true as const, bindings, resumeTasks: [] as string[] }
      }
      if (problem) {
        await this.writeProjectDocs(store, state, `${dateString(now)} — unarchived; workspace needs attention (${problem}); tasks and watches remain paused.`)
        return { ownerStillStopped: false as const, workspaceProblem: problem, bindings, resumeTasks: [] as string[] }
      }
      for (const w of state.watches) {
        if (w.paused === "archive") {
          w.paused = null
          ;(w as any).retryAt = null
          ;(w as any).pendingWake = null
          if (isSubWatch(w)) {
            w.nextDueAt = w.ended ? null : nextSlotAfter(w.trigger, w.nextDueAt, now)
          } else if (isPrWatch(w)) {
            w.nextDueAt = now + w.intervalMs
          } else if (isReportWatch(w) && w.at <= now) {
            w.at = now
          }
        }
      }
      for (const t of state.tasks) {
        if (t.status === "In Progress" && t.awaitingOwner && t.worker?.notifyPending) {
          if (t.worker.notifyPending.nextAt > now + 150_000) t.worker.notifyPending.nextAt = now
        }
      }
      const resumeTasks: { taskId: string; spawn: boolean }[] = []
      for (const t of state.tasks) {
        if (t.status === "In Progress" && t.archiveStopped && !t.awaitingOwner) resumeTasks.push({ taskId: t.id, spawn: false })
        else if (t.status === "Queued" && t.relocationRequeued) resumeTasks.push({ taskId: t.id, spawn: true })
      }
      await this.writeProjectDocs(store, state, `${dateString(now)} — unarchived.`)
      return { ownerStillStopped: false as const, workspaceProblem: null as string | null, bindings, resumeTasks }
    })
    if (phase.ownerStillStopped) {
      return {
        ok: true,
        archived: false,
        ownerStop: true,
        bindings: phase.bindings,
        message: "The project is unarchived but remains stopped until the owner says to continue.",
      }
    }
    if ((phase as any).workspaceProblem) {
      const problem = String((phase as any).workspaceProblem)
      return {
        ok: true,
        archived: false,
        ownerStop: false,
        workspaceProblem: problem,
        bindings: phase.bindings,
        resumedTasks: [],
        message: `The project is unarchived, but the workspace needs attention (${problem}). Tasks and watches remain paused: run attach to relocate or fix the workspace, then call unarchive again to resume them.`,
      }
    }
    for (const item of phase.resumeTasks) {
      const taskId = item.taskId
      try {
        const res = item.spawn
          ? await this.workerAction(caller, { action: "spawn", slug, taskId })
          : await this.workerAction(caller, {
              action: "steer",
              slug,
              taskId,
              kind: "resume",
              message: "The project was unarchived. Continue the task from where it stopped, run the done-bar checks, and write the done file again.",
            })
        if (res?.ok === false) resumedParents.push({ taskId, ok: false, error: res.error ?? "resume failed" })
        else resumedParents.push({ taskId, ok: true })
      } catch (err: any) {
        resumedParents.push({ taskId, ok: false, error: String(err?.message ?? err) })
      }
    }
    const { state: finalState } = await this.currentState(slug)
    return { ok: true, archived: false, ownerStop: false, project: projectSummary(finalState), bindings: phase.bindings, resumedTasks: resumedParents }
  }

  private async stopProject(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    const toInterrupt: { sessionID: string; runtime?: WorkerRuntime }[] = []
    const interruptTasks: { sessionID: string; taskId: string }[] = []
    const clearInterruptFlags = async (projectSlug: string, targets: { sessionID: string; taskId: string }[]) => {
      if (targets.length === 0) return
      await this.withProject(projectSlug, async (state, store) => {
        let changed = false
        for (const target of targets) {
          const task = this.taskById(state, target.taskId)
          if (task?.worker?.sessionID === target.sessionID && task.worker.interruptingUntil) {
            task.worker.interruptingUntil = undefined
            changed = true
          }
        }
        if (changed) await this.writeProjectDocs(store, state)
      })
    }
    const info = await this.withProject(slug, async (state, store) => {
      state.ownerStop = true
      const now = Date.now()
      for (const w of state.watches) {
        if (watchIsEnded(w)) continue
        if (w.paused === "owner" || w.paused === "archive" || w.paused === "stop") continue
        w.paused = "stop"
        ;(w as any).retryAt = null
        ;(w as any).pendingWake = null
      }
      const stopped: string[] = []
      for (const task of state.tasks) {
        if (task.status !== "In Progress") continue
        if (task.awaitingOwner) {
          continue
        }
        task.stoppedByOwner = true
        const worker = task.worker
        if (worker) {
          if (worker.status === "running" || worker.status === "starting") {
            worker.expectedCancel = true
            if (worker.sessionID) {
              toInterrupt.push({ sessionID: worker.sessionID, runtime: workerRuntimeOf(worker) })
              worker.interruptingUntil = Date.now() + 60_000
              interruptTasks.push({ sessionID: worker.sessionID, taskId: task.id })
            }
          }
          worker.status = "stopped"
          worker.notifyPending = null
        }
        stopped.push(task.id)
      }
      await this.writeProjectDocs(store, state, `${dateString(now)} — owner stop.`)
      return { ok: true, ownerStop: true, stoppedTasks: stopped, pausedWatches: state.watches.filter((w) => w.paused === "stop").map((w) => w.id) }
    })
    const interrupted: { sessionID: string; ok: boolean; error?: string }[] = []
    for (const target of toInterrupt) {
      interrupted.push(await this.interruptSessionTarget(target))
    }
    await clearInterruptFlags(slug, interruptTasks).catch(() => {})
    const { state } = await this.currentState(slug)
    return { ...info, interrupted, project: projectSummary(state) }
  }

  private async continueProject(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    const resumed: { taskId: string; ok: boolean; error?: string }[] = []
    const phase = await this.withProject(slug, async (state, store) => {
      if (state.archived) return { error: "The project is archived. Unarchive it before continuing." as string, resumeTasks: [] as string[] }
      const wasStopped = state.ownerStop
      state.ownerStop = false
      if (caller.sessionID) state.coordinatorSessionID = caller.sessionID
      const now = Date.now()
      const problem = await this.workspaceProblem(state, store.dir)
      if (problem) {
        await this.writeProjectDocs(store, state, `${dateString(now)} — continued by owner, but workspace needs attention (${problem}); tasks and watches remain paused.`)
        return { resumeTasks: [] as string[], workspaceProblem: problem }
      }
      const hadStopPausedWatches = state.watches.some((w) => w.paused === "stop" || w.paused === "archive")
      for (const w of state.watches) {
        if (w.paused === "stop" || w.paused === "archive") {
          w.paused = null
          ;(w as any).retryAt = null
          ;(w as any).pendingWake = null
          if (isSubWatch(w)) w.nextDueAt = w.ended ? null : nextSlotAfter(w.trigger, w.nextDueAt, now)
          else if (isPrWatch(w)) w.nextDueAt = now + w.intervalMs
          else if (isReportWatch(w) && w.at <= now) w.at = now
        }
      }
      for (const t of state.tasks) {
        if (t.status === "In Progress" && t.awaitingOwner && t.worker?.notifyPending) {
          if (t.worker.notifyPending.nextAt > now + 150_000) t.worker.notifyPending.nextAt = now
        }
      }
      const resumeTasks: { taskId: string; spawn: boolean }[] = []
      for (const t of state.tasks) {
        if (t.status === "In Progress" && !t.awaitingOwner && (t.stoppedByOwner || t.archiveStopped)) {
          const w = t.worker
          const hasCompletedResult = Boolean(w && (w.status === "finished" || w.pending || w.handledLine))
          if (hasCompletedResult || (w && (w.status === "cancelled" || w.status === "replaced"))) {
            // Completed work stays idle for review/steer; continue must not mint a new attempt for it.
            if (w && hasCompletedResult && w.status === "stopped") w.status = "finished"
            t.stoppedByOwner = false
            t.archiveStopped = false
            t.updatedAt = now
            continue
          }
          resumeTasks.push({ taskId: t.id, spawn: false })
        } else if (t.status === "Queued" && t.relocationRequeued) {
          resumeTasks.push({ taskId: t.id, spawn: true })
        }
      }
      if (!wasStopped && !hadStopPausedWatches && resumeTasks.length === 0) return { already: true, resumeTasks: [] as string[] }
      await this.writeProjectDocs(store, state, `${dateString(now)} — continued by owner.`)
      return { resumeTasks, workspaceProblem: null as string | null }
    })
    if ("error" in phase && phase.error) return { ok: false, error: phase.error }
    if ((phase as any).already) {
      const { state } = await this.currentState(slug)
      return { ok: true, alreadyRunning: true, project: projectSummary(state) }
    }
    if ((phase as any).workspaceProblem) {
      const { state } = await this.currentState(slug)
      return {
        ok: true,
        ownerStop: false,
        project: projectSummary(state),
        workspaceProblem: (phase as any).workspaceProblem,
        resumedTasks: [],
        message: `Continued, but the workspace needs attention (${(phase as any).workspaceProblem}). Tasks and watches remain paused: run attach to relocate or fix the workspace, then call continue again.`,
      }
    }
    for (const item of phase.resumeTasks) {
      const taskId = item.taskId
      try {
        const res = item.spawn
          ? await this.workerAction(caller, { action: "spawn", slug, taskId })
          : await this.workerAction(caller, {
              action: "steer",
              slug,
              taskId,
              kind: "resume",
              message: "The owner said continue. Continue the task from where it stopped, run the done-bar checks, and write the done file again.",
            })
        if (res?.ok === false) resumed.push({ taskId, ok: false, error: res.error ?? "resume failed" })
        else resumed.push({ taskId, ok: true })
      } catch (err: any) {
        resumed.push({ taskId, ok: false, error: String(err?.message ?? err) })
      }
    }
    const { state } = await this.currentState(slug)
    return { ok: true, ownerStop: false, project: projectSummary(state), resumedTasks: resumed }
  }

  private async addWorkspace(caller: Caller, args: any): Promise<ToolResult> {
    const rawPath = String(args.path ?? args.workspace ?? "").trim()
    if (!rawPath) return { ok: false, error: "path is required" }
    const ref = await this.resolveProjectRef(args.slug, caller)
    const repo = absPath(rawPath)
    const gitReady = await isGitCheckout(repo)
    const result = await this.withProject(ref.slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived." }
      const pathToAdd = absPath(repo)
      if (!samePath(pathToAdd, state.workspace) && !state.extraWorkspaces.some((p) => samePath(p, pathToAdd))) {
        if (await isDirectory(pathToAdd)) {
          const existing = await readText(bindingPath(pathToAdd))
          if (existing !== null && !bindingNamesStore(existing, store.dir, state.slug)) {
            return { ok: false, error: `${pathToAdd} already has a binding file for another project.` }
          }
        }
        state.extraWorkspaces.push(pathToAdd)
      }
      const bindings = await writeAllBindings(store.dir, state)
      await this.writeProjectDocs(store, state)
      return {
        ok: true,
        extraWorkspaces: state.extraWorkspaces,
        bindings,
        gitCheckout: gitReady,
        ...(gitReady ? {} : { warning: `${pathToAdd} is not a git checkout yet; tasks for it stay Queued until it is.` }),
      }
    })
    return result
  }

  private async removeWorkspace(caller: Caller, args: any): Promise<ToolResult> {
    const rawPath = String(args.path ?? args.workspace ?? "").trim()
    if (!rawPath) return { ok: false, error: "path is required" }
    const ref = await this.resolveProjectRef(args.slug, caller)
    const repo = absPath(rawPath)
    const result = await this.withProject(ref.slug, async (state, store) => {
      const active = state.tasks.find((t) => taskIsActive(t.status) && samePath(t.repo, repo))
      if (active) return { ok: false, error: `Workspace ${repo} is used by active task ${active.id}.` }
      const idx = state.extraWorkspaces.findIndex((p) => samePath(p, repo))
      if (idx < 0) return { ok: false, error: `${repo} is not an extra workspace of this project.` }
      const b = bindingPath(repo)
      const content = await readText(b)
      if (content !== null && bindingNamesStore(content, store.dir, state.slug)) await fsp.rm(b, { force: true }).catch(() => {})
      state.extraWorkspaces.splice(idx, 1)
      clearPendingInitialCommitsUnder(state, repo)
      await this.writeProjectDocs(store, state)
      return { ok: true, extraWorkspaces: state.extraWorkspaces }
    })
    return result
  }

  private async writeBindingsAction(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const result = await this.withProject(ref.slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived." }
      const bindings = await writeAllBindings(store.dir, state)
      await this.writeProjectDocs(store, state)
      return { ok: true, bindings }
    })
    return result
  }

  // ---------------------------------------------------------------------
  // Task actions
  // ---------------------------------------------------------------------

  async taskAction(caller: Caller, args: any): Promise<ToolResult> {
    const action = String(args?.action ?? "list")
    const ref = await this.resolveProjectRef(args?.slug, caller)
    const slug = ref.slug
    if (action === "list" || action === "get" || action === "set_status") {
      await this.reconcileIdleWorkers(slug).catch(() => {})
    }
    if (action === "list") {
      const { state, store } = await this.currentState(slug)
      return {
        ok: true,
        project: projectBrief(state),
        tasks: state.tasks.map((t) => taskBrief(t, { includeNullBlocker: true })),
        store: toPosix(store.dir),
      }
    }
    if (action === "get") {
      const { state, store } = await this.currentState(slug)
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
      const reportFile = await readText(this.reportPath(store, task.id))
      if (args.light && !args.full) return { ok: true, task: taskLight(task) }
      if (!args.full) return { ok: true, task: taskDigest(task, reportFile) }
      const coordinatorNotes = await readText(path.join(store.internal, `${task.id}-coordinator.md`))
      const display = taskDisplay(task)
      if (reportFile) {
        if (!display.worker) display.report = reportFile
        else if (!display.worker.report && !display.worker.pending?.report) display.worker.report = reportFile
      }
      return {
        ok: true,
        task: display,
        ...(coordinatorNotes ? { coordinatorNotes } : {}),
      }
    }
    if (action === "create") return this.createTasks(caller, slug, args)
    if (action === "update") return this.updateTask(caller, slug, args)
    if (action === "set_status") return this.setTaskStatus(caller, slug, args)
    if (action === "answer") return this.answerTask(caller, slug, args)
    if (action === "add_decision") return this.addDecision(caller, slug, args)
    if (action === "add_note") return this.addTaskNote(caller, slug, args)
    if (action === "archive_done") return this.archiveDoneTasks(caller, slug, args)
    throw new Error(`Unknown task action '${action}'.`)
  }

  private async createTasks(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before queuing work." }
      const inputs: any[] = Array.isArray(args.tasks) ? args.tasks : []
      const now = Date.now()
      const created: TaskRecord[] = []
      for (const item of inputs) {
        const data = typeof item === "string" ? { title: item } : item || {}
        const title = String(data.title ?? "").trim()
        if (!title) continue
        const repo = data.repo ? absPath(String(data.repo)) : state.workspace
        if (!samePath(repo, state.workspace) && !state.extraWorkspaces.some((p) => samePath(p, repo))) {
          return { ok: false, error: `Repository ${repo} is not part of this project. Add it with add_workspace first.` }
        }
        let taskRuntime: WorkerRuntime | null = null
        if (data.runtime !== undefined && data.runtime !== null && String(data.runtime).trim() !== "") {
          const parsedRuntime = this.parseWorkerRuntime(data.runtime)
          if (!parsedRuntime.ok) return { ok: false, error: parsedRuntime.error }
          taskRuntime = parsedRuntime.runtime
        }
        const id = `${state.prefix}-${state.nextId++}`
        const task: TaskRecord = {
          id,
          title,
          goal: data.goal !== undefined ? textField(data.goal) : title,
          doneBar: textField(data.doneBar),
          constraints: textField(data.constraints),
          status: "Queued",
          form: data.form === "shared" ? "shared" : "worktree",
          repo,
          ...(taskRuntime ? { runtime: taskRuntime } : {}),
          pr: normalizePr(data.pr),
          shipPr: Boolean(data.shipPr),
          ...(data.autoStart ? { autoStart: true } : {}),
          parentId: data.parentId ?? null,
          goalId: data.goalId ? String(data.goalId) : null,
          joins: Array.isArray(data.joins) ? data.joins.map(String) : [],
          tag: (() => {
            const raw = data.tag ?? (Array.isArray(data.tags) ? data.tags[0] : data.tags)
            return raw ? String(raw).trim().toLowerCase() || null : null
          })(),
          createdAt: now,
          updatedAt: now,
        }
        state.tasks.push(task)
        created.push(task)
      }
      if (created.length === 0) return { ok: false, error: "No task title was provided." }
      await this.writeProjectDocs(store, state)
      return { ok: true, created: created.map(taskBrief) }
    })
  }

  private async updateTask(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing tasks." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing tasks." }
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
      const hasPatchObject = args.patch && typeof args.patch === "object"
      const patch: any = hasPatchObject ? { ...args.patch } : { ...args }
      if (!hasPatchObject) {
        delete patch.action
        delete patch.slug
        delete patch.taskId
      }
      for (const key of ["tag", "tags"]) {
        if (patch[key] === undefined && args[key] !== undefined) patch[key] = args[key]
      }
      if (patch.tags !== undefined && patch.tag === undefined) {
        if (Array.isArray(patch.tags)) {
          if (patch.tags.length > 1) return { ok: false, error: "Only one tag per task is supported; pass tag or a single-item tags array." }
          patch.tag = patch.tags.length ? patch.tags[0] : null
        } else {
          patch.tag = patch.tags
        }
      }
      const allowedPatch = ["title", "goal", "doneBar", "constraints", "goalAppend", "doneBarAppend", "form", "repo", "runtime", "pr", "shipPr", "doc", "joins", "parentId", "goalId", "tag", "tags", "autoStart"]
      const unknown = Object.keys(patch).filter((k) => !allowedPatch.includes(k) && patch[k] !== undefined)
      if (unknown.length > 0) {
        return {
          ok: false,
          error: `Unknown task patch field(s): ${unknown.join(", ")}. Supported fields: ${allowedPatch.filter((k) => k !== "tags").join(", ")} (tags may alias a single tag).`,
        }
      }
      for (const key of ["goalAppend", "doneBarAppend"]) {
        if (patch[key] !== undefined && !textField(patch[key]).trim()) {
          return { ok: false, error: `${key} must be non-empty text.` }
        }
      }
      if (patch.title !== undefined && String(patch.title).trim()) task.title = String(patch.title).trim()
      if (patch.goal !== undefined) task.goal = textField(patch.goal)
      if (patch.doneBar !== undefined) task.doneBar = textField(patch.doneBar)
      if (patch.goalAppend !== undefined) {
        const addition = textField(patch.goalAppend).trim()
        task.goal = task.goal?.trim() ? `${task.goal.trim()}\n\n${addition}` : addition
      }
      if (patch.doneBarAppend !== undefined) {
        const addition = textField(patch.doneBarAppend).trim()
        task.doneBar = task.doneBar?.trim() ? `${task.doneBar.trim()}\n${addition}` : addition
      }
      if (patch.constraints !== undefined) task.constraints = textField(patch.constraints)
      if (patch.form === "shared" || patch.form === "worktree") task.form = patch.form
      if (typeof patch.repo === "string" && patch.repo.trim()) {
        const repo = absPath(patch.repo)
        if (!samePath(repo, state.workspace) && !state.extraWorkspaces.some((p) => samePath(p, repo))) {
          return { ok: false, error: `Repository ${repo} is not part of this project.` }
        }
        task.repo = repo
      }
      if (patch.pr !== undefined) {
        if (patch.pr === null) task.pr = null
        else {
          const normalized = normalizePr(patch.pr)
          if (!normalized) return { ok: false, error: "pr must be a positive pull request number, URL, object with number/url, or null." }
          task.pr = { ...(task.pr ?? {}), ...normalized }
        }
      }
      if (patch.runtime !== undefined) {
        const parsedRuntime = this.parseWorkerRuntime(patch.runtime)
        if (!parsedRuntime.ok) return { ok: false, error: parsedRuntime.error }
        task.runtime = parsedRuntime.runtime
      }
      if (typeof patch.shipPr === "boolean") task.shipPr = patch.shipPr
      if (patch.doc !== undefined) task.doc = textField(patch.doc)
      if (Array.isArray(patch.joins)) task.joins = patch.joins.map(String)
      if (typeof patch.autoStart === "boolean") task.autoStart = patch.autoStart || undefined
      if (patch.tag !== undefined) task.tag = patch.tag === null || String(patch.tag).trim() === "" ? null : String(patch.tag).trim().toLowerCase()
      if (patch.parentId !== undefined) task.parentId = patch.parentId ? String(patch.parentId) : null
      if (patch.goalId !== undefined) task.goalId = patch.goalId ? String(patch.goalId) : null
      task.updatedAt = Date.now()
      await this.writeProjectDocs(store, state)
      return { ok: true, task: taskDisplay(task) }
    })
  }

  private async setTaskStatus(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const status = String(args.status ?? "")
    const allowed: TaskStatus[] = ["In Progress", "For Review", "Done", "Canceled"]
    if (!allowed.includes(status as TaskStatus)) return { ok: false, error: `Unsupported target status '${status}'.` }
    const toInterrupt: { sessionID: string; runtime?: WorkerRuntime }[] = []
    const warnings: string[] = []
    const result = await this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing task status." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing task status." }
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
      const now = Date.now()
      if (status === "For Review") {
        if (task.status !== "In Progress" && task.status !== "For Review") {
          return { ok: false, error: `Task ${task.id} is ${task.status}; only an In Progress task can move to For Review.` }
        }
        if (task.awaitingOwner) return { ok: false, error: `Task ${task.id} is waiting on the owner; answer it before moving it to For Review.` }
        if (workerIsActive(task.worker)) {
          return { ok: false, error: `Task ${task.id} still has an active worker; wait for its result or interrupt it before moving to For Review.` }
        }
        const untracked = await this.untrackedFilesInCheckout(task)
        task.untrackedFiles = untracked.length ? untracked : undefined
        task.status = "For Review"
        if (task.worker) {
          if (task.worker.status !== "cancelled") task.worker.status = "finished"
          task.worker.pending = null
          task.worker.notifyPending = null
        }
        task.updatedAt = now
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} moved to For Review.`)
        return {
          ok: true,
          task: taskDisplay(task),
          ...(untracked.length ? { warning: `Untracked files in ${task.id} checkout: ${untracked.join(", ")}. Commit or remove them before merging.` } : {}),
        }
      }
      if (status === "Done") {
        if (task.status === "Done") return { ok: true, already: true, task: taskDisplay(task) }
        if (task.status === "Queued") return { ok: false, error: `Task ${task.id} is Queued and has no work to accept.` }
        if (task.worker && (task.worker.status === "running" || task.worker.status === "starting" || task.worker.status === "finishing")) {
          task.worker.expectedCancel = true
          if (task.worker.sessionID) toInterrupt.push({ sessionID: task.worker.sessionID, runtime: workerRuntimeOf(task.worker) })
        }
        if (task.worker) {
          if (
            task.worker.status === "running" ||
            task.worker.status === "starting" ||
            task.worker.status === "finishing" ||
            task.worker.status === "paused"
          ) {
            task.worker.status = "cancelled"
          }
          task.worker.pending = null
          task.worker.notifyPending = null
        }
        task.status = "Done"
        task.awaitingOwner = false
        task.ownerQuestion = null
        task.archiveStopped = false
        task.stoppedByOwner = false
        task.checkoutBlocker = null
        if (task.goalId && (task.joins ?? []).length > 0) {
          state.completedJoins = [...new Set([...(state.completedJoins ?? []), task.goalId])]
        }
        task.updatedAt = now
        for (const w of state.watches) {
          if (isPrWatch(w) && w.taskId === task.id) {
            w.active = false
            ;(w as any).ended = true
          }
        }
        const hold = await this.releaseHoldBranchLocked(state, store, task)
        if (hold.message) warnings.push(hold.message)
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} accepted as Done.`)
        return { ok: true, task: taskDisplay(task), hold }
      }
      if (status === "Canceled") {
        if (task.status === "Done") return { ok: false, error: `Task ${task.id} is already Done.` }
        if (task.worker) {
          if (task.worker.status === "running" || task.worker.status === "starting" || task.worker.status === "finishing") {
            task.worker.expectedCancel = true
            if (task.worker.sessionID) toInterrupt.push({ sessionID: task.worker.sessionID, runtime: workerRuntimeOf(task.worker) })
          }
          const cur = await this.readDoneFile(task.worker.doneFile)
          if (cur) await fsp.rm(task.worker.doneFile, { force: true }).catch(() => {})
          task.worker.supersededLine = cur ?? task.worker.supersededLine
          task.worker.handledLine = null
          task.worker.pending = null
          task.worker.notifyPending = null
          task.worker.status = "cancelled"
          task.worker.expectedCancel = false
        }
        task.status = "Canceled"
        task.awaitingOwner = false
        task.ownerQuestion = null
        task.archiveStopped = false
        task.stoppedByOwner = false
        task.checkoutBlocker = null
        task.updatedAt = now
        for (const w of state.watches) {
          if (isPrWatch(w) && w.taskId === task.id) {
            w.active = false
            ;(w as any).ended = true
          }
        }
        const hold = await this.releaseHoldBranchLocked(state, store, task)
        if (hold.message) warnings.push(hold.message)
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} canceled.`)
        return { ok: true, task: taskDisplay(task), hold }
      }
      if (status === "In Progress") {
        if (task.status === "In Progress") return { ok: true, already: true, task: taskDisplay(task) }
        return { ok: false, error: "Use oc_lp_worker steer to move a task into In Progress with a worker instruction." }
      }
      return { ok: false, error: "Unsupported status." }
    })
    if (result?.ok && toInterrupt.length > 0) {
      for (const target of toInterrupt) {
        await this.interruptSessionTarget(target).catch(() => {})
      }
    }
    if (warnings.length && result?.ok) result.warnings = warnings
    if (result?.ok && status === "Done") {
      const autoStarted = await this.autoStartEligible(caller, slug)
      if (autoStarted.length) (result as any).autoStarted = autoStarted
    }
    return result
  }

  private async answerTask(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const taskId = String(args.taskId ?? "")
    const answer = String(args.answer ?? args.text ?? "").trim()
    if (!answer) return { ok: false, error: "answer is required." }
    const { state } = await this.currentState(slug)
    const task = this.taskById(state, taskId)
    if (!task) return { ok: false, error: `Task '${taskId}' was not found.` }
    if (task.worker) {
      return this.workerAction(caller, {
        action: "steer",
        slug,
        taskId,
        kind: "answer",
        message: `The owner answered your question: ${answer}\nContinue the task and write the done file when finished.`,
      })
    }
    return this.withProject(slug, async (st, store) => {
      if (st.archived) return { ok: false, error: "The project is archived. Unarchive it before answering." }
      if (st.ownerStop) return { ok: false, error: "The project is stopped. Continue it before answering." }
      const t = this.taskById(st, taskId)
      if (!t) return { ok: false, error: `Task '${taskId}' was not found.` }
      t.awaitingOwner = false
      t.ownerQuestion = null
      st.decisions = st.decisions ?? []
      st.decisions.push({ at: Date.now(), text: `${t.id}: ${answer}` })
      t.updatedAt = Date.now()
      await this.writeProjectDocs(store, st)
      return { ok: true, task: taskDisplay(t) }
    })
  }

  private async addTaskNote(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const text = String(args?.text ?? args?.note ?? "").trim()
    if (!text) return { ok: false, error: "note text is required." }
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before adding task notes." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before adding task notes." }
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
      const file = path.join(store.internal, `${task.id}-coordinator.md`)
      await ensureDir(store.internal)
      const existing = (await readText(file)) ?? ""
      const header = existing ? "" : `# Coordinator notes for ${task.id}\n\n`
      const line = `- ${new Date().toISOString()} ${text.replace(/\r?\n/g, " ")}\n`
      await fsp.writeFile(file, `${existing}${header}${line}`, "utf8")
      task.updatedAt = Date.now()
      await this.writeProjectDocs(store, state)
      return {
        ok: true,
        taskId: task.id,
        notesFile: toPosix(file),
        note: text,
        ...(text.length > 800 ? { warning: `Note is ${text.length} chars; coordinator notes are re-sent on full task get requests. Keep notes under ~800 chars.` } : {}),
      }
    })
  }

  private async addDecision(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const text = String(args.text ?? args.decision ?? "").trim()
    if (!text) return { ok: false, error: "text is required." }
    return this.withProject(slug, async (state, store) => {
      state.decisions = state.decisions ?? []
      state.decisions.push({ at: Date.now(), text })
      await this.writeProjectDocs(store, state)
      return { ok: true, decisions: state.decisions }
    })
  }

  private async archiveDoneTasks(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before archiving tasks." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before archiving tasks." }
      const requested: string[] | null = Array.isArray(args.taskIds) && args.taskIds.length > 0 ? args.taskIds.map(String) : null
      const movable = state.tasks.filter((t) => {
        if (t.status !== "Done") return false
        if (requested && !requested.some((id) => id.toLowerCase() === t.id.toLowerCase())) return false
        if (!requested) {
          // Default housekeeping only moves Done tasks with no checkout, no kept branches, and no attached watch.
          if (t.checkout) return false
          if ((t.remainingBranches ?? []).length > 0) return false
          if (state.watches.some((w) => (w as any).taskId === t.id && !(w as any).ended)) return false
        }
        return true
      })
      if (movable.length === 0) return { ok: true, moved: [], message: "No eligible Done tasks to archive." }
      for (const t of movable) {
        if (t.goalId && (t.joins ?? []).length > 0) {
          state.completedJoins = [...new Set([...(state.completedJoins ?? []), t.goalId])]
        }
      }
      const lines = movable.map((t) => {
        const bits = [`- ${dateString()} — ${t.id} ${t.title}`]
        if (t.worker) bits.push(`worker ${t.worker.name} attempt ${t.worker.attempt}`)
        if (t.mergedAt) bits.push(`merged ${new Date(t.mergedAt).toISOString()}`)
        if (t.mergeCommit) bits.push(`commit ${t.mergeCommit}`)
        if (t.pr?.url) bits.push(t.pr.url)
        return bits.join(" — ")
      })
      const existing = (await readText(store.archived)) ?? ""
      await fsp.writeFile(store.archived, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${lines.join("\n")}\n`, "utf8")
      const ids = new Set(movable.map((t) => t.id))
      state.tasks = state.tasks.filter((t) => !ids.has(t.id))
      await this.writeProjectDocs(store, state, `${dateString()} — archived ${movable.length} Done task row(s) to archived.md.`)
      return { ok: true, moved: [...ids], archivedFile: toPosix(store.archived), count: ids.size }
    })
  }

  // ---------------------------------------------------------------------
  // Worker actions
  // ---------------------------------------------------------------------

  async workerAction(caller: Caller, args: any): Promise<ToolResult> {
    const action = String(args?.action ?? "")
    const ref = await this.resolveProjectRef(args?.slug, caller)
    const slug = ref.slug
    if (action === "spawn") return this.spawnWorker(caller, slug, args ?? {}, { replacement: false })
    if (action === "steer") return this.steerWorker(caller, slug, args ?? {})
    if (action === "replace") return this.steerWorker(caller, slug, { ...(args ?? {}), replace: true })
    if (action === "pause" || action === "stop") return this.pauseWorker(caller, slug, args ?? {})
    if (action === "result" || action === "get") {
      return this.taskAction(caller, {
        action: "get",
        slug,
        taskId: args?.taskId,
        ...(args?.full ? { full: true } : {}),
        ...(args?.light ? { light: true } : {}),
      })
    }
    throw new Error(`Unknown worker action '${action}'.`)
  }

  private async autoStartEligible(caller: Caller, slug: string): Promise<any[]> {
    let state: ProjectState
    try {
      ;({ state } = await this.currentState(slug))
    } catch {
      return []
    }
    const done = new Set(state.tasks.filter((t) => t.status === "Done").map((t) => t.id))
    const eligible = state.tasks.filter(
      (t) => t.status === "Queued" && t.autoStart === true && Array.isArray(t.joins) && t.joins.length > 0 && t.joins.every((id) => done.has(id)),
    )
    const out: any[] = []
    for (const task of eligible.slice(0, 5)) {
      const res: any = await this.spawnWorker(caller, slug, { slug, taskId: task.id }, { replacement: false })
      out.push(
        res?.ok
          ? { taskId: task.id, ok: true, worker: res.worker?.name ?? null }
          : { taskId: task.id, ok: false, error: String(res?.error ?? "spawn failed") },
      )
    }
    return out
  }

  private async pauseWorker(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const taskId = String(args.taskId ?? "")
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before pausing a worker." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before pausing a worker." }
      const task = this.taskById(state, taskId)
      if (!task) return { ok: false, error: `Task '${taskId}' was not found.` }
      if (task.status === "Done" || task.status === "Canceled") return { ok: false, error: `Task ${task.id} is ${task.status}.` }
      const worker = task.worker
      if (!worker) return { ok: false, error: `Task ${task.id} has no worker to pause.` }
      if (worker.status === "paused") {
        return { ok: true, already: true, paused: true, taskId: task.id, worker: taskWorkerSummary(task), task: steerTaskSummary(task) }
      }
      if (worker.status === "finishing") {
        return { ok: false, error: `Task ${task.id} is finishing; wait for its result wake before pausing.` }
      }
      if (worker.status !== "starting" && worker.status !== "running") {
        return { ok: false, error: `Worker for task ${task.id} is ${worker.status}; only an active worker can be paused.` }
      }
      if (task.awaitingOwner) {
        return { ok: false, error: `Task ${task.id} is waiting on the owner; answer it instead of pausing the worker.` }
      }
      const now = Date.now()
      const previousStatus = worker.status
      const previousRunningSince = worker.runningSince
      // Persist the paused state before interrupting so a fast idle hook ignores the interruption.
      worker.status = "paused"
      worker.expectedCancel = false
      worker.pending = null
      worker.notifyPending = null
      worker.finishingSince = undefined
      worker.stoppedReason = "paused by coordinator"
      task.updatedAt = now
      await this.writeProjectDocs(store, state)
      let interrupted: { ok: boolean; error?: string }
      try {
        interrupted = await this.interruptBackendWorker(worker)
      } catch (err: any) {
        interrupted = { ok: false, error: String(err?.message ?? err) }
      }
      if (!interrupted.ok) {
        worker.status = previousStatus
        worker.runningSince = previousRunningSince
        worker.stoppedReason = undefined
        task.updatedAt = Date.now()
        await this.writeProjectDocs(store, state).catch(() => {})
        return { ok: false, error: `Could not pause worker for task ${task.id}: ${interrupted.error ?? "interrupt failed"}` }
      }
      await this.writeProjectDocs(store, state, `${dateString(now)} - ${task.id} worker paused (attempt ${worker.attempt}).`).catch(() => {})
      return { ok: true, paused: true, taskId: task.id, worker: taskWorkerSummary(task), task: steerTaskSummary(task) }
    })
  }

  private async spawnWorker(
    caller: Caller,
    slug: string,
    args: any,
    opts: { replacement: boolean; oldTask?: TaskRecord; taskIdOverride?: string; followUp?: string; token?: number; workerName?: string },
  ): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before spawning a worker." }
      const task = this.taskById(state, String(args.taskId ?? opts.taskIdOverride ?? ""))
      if (!task) return { ok: false, error: `Task '${args.taskId ?? opts.taskIdOverride}' was not found.` }
      let explicitRuntime: WorkerRuntime | null = null
      if (args.runtime !== undefined && args.runtime !== null && String(args.runtime).trim() !== "") {
        const parsedRuntime = this.parseWorkerRuntime(args.runtime)
        if (!parsedRuntime.ok) return { ok: false, error: parsedRuntime.error }
        explicitRuntime = parsedRuntime.runtime
      }

      // Validate task state before mutating the task or touching the repository.
      if (!opts.replacement) {
        if (task.worker && workerIsActive(task.worker)) return { ok: false, error: `Task ${task.id} already has an active worker; steer it instead.` }
        if (task.worker && (task.status === "In Progress" || task.status === "For Review")) {
          return { ok: false, error: `Task ${task.id} already has a worker; steer it instead of spawning another.` }
        }
        if (task.status === "Done" || task.status === "Canceled") return { ok: false, error: `Task ${task.id} is ${task.status}.` }
      }

      const form = args.form === "shared" || args.form === "worktree" ? args.form : task.form
      if (form !== "shared" && form !== "worktree") return { ok: false, error: `Unsupported form '${form}'.` }
      if (form === "shared" && args.startPr !== undefined && args.startPr !== null) {
        return { ok: false, code: "start_pr_not_supported", error: "startPr is only supported for worktree form; a shared-checkout worker commits on the branch already checked out." }
      }
      const repo = args.repo ? absPath(String(args.repo)) : task.repo || state.workspace
      if (!samePath(repo, state.workspace) && !state.extraWorkspaces.some((p) => samePath(p, repo))) {
        return { ok: false, error: `Repository ${repo} is not part of this project. Add it with oc_lp_project action add_workspace first.` }
      }
      if (!(await isGitCheckout(repo))) return { ok: false, code: "repo_not_git_checkout", error: `${repo} is not a git checkout yet; the task stays Queued until it is.` }

      const nextGoal = args.goal !== undefined ? textField(args.goal) : task.goal ?? task.title
      const nextDoneBar = args.doneBar !== undefined ? textField(args.doneBar) : task.doneBar ?? ""
      const nextConstraints = args.constraints !== undefined ? textField(args.constraints) : task.constraints ?? ""
      const nextTag =
        args.tag !== undefined
          ? args.tag === null || String(args.tag).trim() === ""
            ? null
            : String(args.tag).trim().toLowerCase()
          : task.tag ?? null
      const nextShipPr = typeof args.shipPr === "boolean" ? args.shipPr : Boolean(task.shipPr)
      let nextPr: PrRef | null = task.pr ?? null
      if (args.pr !== undefined) {
        if (args.pr === null) nextPr = null
        else {
          const np = normalizePr(args.pr)
          if (!np) return { ok: false, error: "pr must be a positive pull request number, URL, or object with number/url." }
          nextPr = { ...(nextPr ?? {}), ...np }
        }
      }
      let requestedModel: { providerID: string; id: string; variant?: string } | null = null
      if (args.model !== undefined && args.model !== null && args.model !== "") {
        requestedModel = this.parseModelAny(args.model)
        if (!requestedModel) {
          return { ok: false, error: explicitRuntime === "grok-build-cli" ? this.invalidGrokModelError(args.model) : this.invalidModelError(args.model) }
        }
      }
      const tagModel = this.resolveTagWorkerModel(state, task)
      const defaultModel = state.workerModel ? this.parseModelAny(state.workerModel) : null
      const scheduledRoute = !requestedModel && !explicitRuntime && !tagModel ? this.matchWorkerRoute(state, Date.now()) : null
      const projectModel = tagModel ?? scheduledRoute?.models[0] ?? defaultModel
      const scheduledChain = scheduledRoute ? scheduledRoute.chain : null
      const agent = String(args.agent || "opencode-local-project-worker")
      // Explicit runtime overrides auto-routing. Otherwise a resolved Grok model uses grok-build-cli and any other model uses opencode;
      // tag mapping > matching workerRouting window > project default wins according to the normal model precedence.
      let runtime: WorkerRuntime
      let effectiveModel: { providerID: string; id: string; variant?: string } | null
      const candidateModel = requestedModel ?? projectModel
      if (explicitRuntime) {
        runtime = explicitRuntime
        if (runtime === "grok-build-cli") {
          effectiveModel = candidateModel
          if (requestedModel && !this.isGrokCompatibleModel(requestedModel)) {
            return { ok: false, error: this.invalidGrokModelError(args.model) }
          }
          if (!requestedModel && projectModel && !this.isGrokCompatibleModel(projectModel)) {
            return {
              ok: false,
              error: `Project worker model ${this.formatModel(projectModel)} is not a Grok model. Set a Grok model with oc_lp_project action "set_worker_model" (for example "xai/grok-4.7#high") or pass model "grok/grok-4.7#high".`,
            }
          }
        } else {
          effectiveModel = candidateModel ?? (await this.resolveOpenCodeFallbackModel(agent, caller))
        }
      } else if (candidateModel) {
        runtime = this.runtimeForModel(candidateModel) ?? "opencode"
        effectiveModel = candidateModel
      } else {
        const defaultRuntime = task.runtime ?? state.workerRuntime ?? "opencode"
        if (defaultRuntime === "grok-build-cli") {
          runtime = "grok-build-cli"
          effectiveModel = null
        } else {
          const fallback = await this.resolveOpenCodeFallbackModel(agent, caller)
          if (fallback && this.isGrokCompatibleModel(fallback)) {
            runtime = "grok-build-cli"
            effectiveModel = fallback
          } else {
            runtime = "opencode"
            effectiveModel = fallback
          }
        }
      }

      // Git identity and initial commit precondition. This may touch git config/exclude, so only run for a valid task.
      const idRes = await ensureGitIdentity(repo, slug, { gitName: args.gitName, gitEmail: args.gitEmail })
      if (!idRes.ok) {
        if (idRes.needsApproval) {
          const pending = getPendingInitialCommit(state, repo)
          if (args.approveInitialCommit && pending) {
            const approved = await approveInitialCommit(repo, pending.files, pending.createdGitignore)
            if (!approved.ok) return { ok: false, code: "initial_commit_failed", error: approved.message, repo }
            setPendingInitialCommit(state, repo, null)
            // Persist the cleared approval immediately: a later failure in this spawn must not leave disk claiming
            // the files still await approval after the commit already exists.
            await this.writeProjectDocs(store, state)
          } else {
            const secretList = [...new Set([...(pending?.secrets ?? []), ...(idRes.secrets ?? [])])]
            const fileList = idRes.files ?? []
            const entry = {
              repo,
              files: fileList,
              secrets: secretList,
              createdGitignore: Boolean(idRes.createdGitignore) || Boolean(pending?.createdGitignore),
            }
            setPendingInitialCommit(state, repo, entry)
            await this.writeProjectDocs(store, state)
            return {
              ok: false,
              code: "needs_initial_commit_approval",
              error: idRes.message,
              repo,
              files: fileList,
              secrets: secretList,
              createdGitignore: entry.createdGitignore,
              identity: idRes.identity ?? null,
            }
          }
        } else {
          return { ok: false, code: "git_identity_failed", error: idRes.message ?? "git identity check failed", repo }
        }
      } else {
        setPendingInitialCommit(state, repo, null)
      }
      if (idRes.ok && idRes.identity && (idRes.identity.setName || idRes.identity.setEmail) && state.overnight?.inEffect) {
        await this.noteGitIdentityInPlan(store, state, idRes.identity, repo)
      }

      const startInfo = await this.prepareWorktreeStart(repo, args.startPr !== undefined ? Number(args.startPr) : undefined, args.start)
      if (!startInfo.ok) return { ok: false, code: "start_failed", error: startInfo.message }
      let sharedBranch = await currentBranch(repo)
      if (sharedBranch && (isHoldBranch(sharedBranch) || isCoordBranch(sharedBranch))) {
        if (form === "shared") {
          return {
            ok: false,
            code: "shared_temp_branch",
            error: `The shared checkout in ${repo} is on temporary branch ${sharedBranch}; switch it to the real base branch before spawning a shared-form worker.`,
          }
        }
        const recorded = task.sharedBranch
        const base = recorded && !isHoldBranch(recorded) && !isCoordBranch(recorded) ? recorded : await this.findBaseBranchForRepo(repo, task.id)
        if (base) sharedBranch = base
      }
      if (form === "shared" && !sharedBranch) {
        return { ok: false, code: "detached_head", error: `The shared checkout in ${repo} is on a detached HEAD; check out a branch before spawning a shared-form worker.` }
      }
      let checkout = repo
      let branch: string | null = sharedBranch
      if (form === "worktree") {
        const holdBefore = task.holdBranch
        let prep = await prepareWorktree(repo, task.id, startInfo.start)
        if (!prep.ok && prep.code === "branch_in_shared") {
          const recovery = await this.recoverSharedCheckout(state, task, repo)
          if (!recovery.ok) {
            if (recovery.paths) task.checkoutBlocker = recovery.paths
            task.updatedAt = Date.now()
            await this.writeProjectDocs(store, state)
            return {
              ok: false,
              code: "checkout_blocked",
              error: recovery.error,
              repo,
              paths: recovery.paths ?? [],
              holdBranch: null,
            }
          }
          sharedBranch = recovery.sharedBranch ?? sharedBranch
          prep = await prepareWorktree(repo, task.id, startInfo.start)
        }
        if (!prep.ok) {
          if (task.holdBranch && task.holdBranch !== holdBefore) {
            task.updatedAt = Date.now()
            await this.writeProjectDocs(store, state)
          }
          return { ok: false, code: prep.code ?? "worktree_failed", error: prep.message ?? "could not prepare worktree", repo }
        }
        checkout = prep.path!
        branch = prep.branch!
      }
      // Snapshot before task field edits and worker-name allocation so a failed spawn rolls all of them back.
      const snapshot = JSON.parse(JSON.stringify(state)) as ProjectState
      task.checkoutBlocker = null

      // Apply requested task updates only after validation and repo preconditions succeed.
      task.goal = nextGoal
      task.doneBar = nextDoneBar
      task.constraints = nextConstraints
      task.tag = nextTag
      task.shipPr = nextShipPr
      task.pr = nextPr
      task.form = form
      task.repo = repo
      task.runtime = runtime
      task.checkout = checkout
      task.branch = branch
      task.sharedBranch = sharedBranch
      task.relocationRequeued = false
      task.noDoneStops = 0
      task.issueHead = null
      task.issueTokens = []
      task.issueRedirects = 0
      task.conflictHead = null
      task.conflictRedirects = 0
      task.updatedAt = Date.now()

      const doneFile = this.doneFilePath(state.workspace, task.id)
      await ensureDir(path.dirname(doneFile))
      const oldWorker = task.worker
      const prevToken = opts.token ?? oldWorker?.attempt ?? null
      const previousStatus = task.status
      const workerName = opts.workerName ?? this.nextWorkerName(state, task, args.workerName)

      const archive = await this.archiveReport(store, task.id, oldWorker?.attempt ?? prevToken)
      const token = opts.token ?? (await this.allocateToken(store, task.id, prevToken))

      let sessionID = ""
      let createdChild: any = null
      try {
        if (runtime === "grok-build-cli") {
          const client = await this.startGrokClient({ cwd: checkout, model: effectiveModel })
          sessionID = client.sessionID
        } else {
          createdChild = await this.ctx.session.create({
            location: { directory: repo },
            agent,
            title: workerName,
            ...(effectiveModel ? { model: effectiveModel } : {}),
          })
          if (!createdChild?.id) throw new Error("session.create returned no session id")
          sessionID = createdChild.id
        }
      } catch (err: any) {
        await this.restoreReport(archive)
        await this.writeProjectDocs(store, snapshot)
        return {
          ok: false,
          code: "spawn_failed",
          error: runtime === "grok-build-cli" ? `could not start Grok worker: ${String(err?.message ?? err)}` : `could not create worker session: ${String(err?.message ?? err)}`,
        }
      }

      let kickoff: string
      try {
        kickoff = await buildKickoff({
          templatesDir: this.templatesDir,
          storeDir: store.dir,
          state,
          task,
          workerName,
          token,
          checkout,
          branch,
          doneFile,
          followUp: opts.followUp,
        })
      } catch (err: any) {
        await this.cleanupBackendSession(runtime, sessionID)
        await this.restoreReport(archive)
        await this.writeProjectDocs(store, snapshot)
        return { ok: false, code: "spawn_failed", error: `could not build kickoff: ${String(err?.message ?? err)}` }
      }

      const worker: WorkerRecord = {
        name: workerName,
        sessionID,
        ownerSessionID: caller.sessionID,
        agent,
        ...(runtime !== "opencode" ? { runtime } : {}),
        ...(runtime === "grok-build-cli" ? { runtimePid: process.pid, runtimeInstance: this.instanceId } : {}),
        model: effectiveModel ?? null,
        ...(scheduledChain ? { routeChain: scheduledChain, routeIndex: 0 } : {}),
        attempt: token,
        redirects: opts.replacement ? 0 : oldWorker?.redirects ?? 0,
        status: "starting",
        doneFile,
        handledLine: null,
        supersededLine: archive.moved ? oldWorker?.handledLine ?? oldWorker?.pending?.line ?? null : null,
        pending: null,
        notifyPending: null,
        startedAt: Date.now(),
      }
      task.worker = worker
      task.status = "In Progress"
      task.awaitingOwner = false
      task.ownerQuestion = null
      task.archiveStopped = false
      task.stoppedByOwner = false
      task.mergeCheck = undefined
      task.untrackedFiles = undefined
      await this.writeProjectDocs(store, state, `${dateString()} — ${task.id} worker ${workerName} started.`)

      // Remove any stale done line before delivering the kickoff, so a fast new result is never treated as stale.
      const staleDone = await this.readDoneFile(doneFile)
      if (staleDone) {
        await fsp.rm(doneFile, { force: true }).catch(() => {})
        worker.supersededLine = staleDone
      }
      worker.handledLine = null
      worker.pending = null
      try {
        if (runtime === "grok-build-cli") {
          const client = this.getGrokClient(sessionID)
          if (!client?.alive) throw new Error("Grok worker process is not running")
          this.startGrokPrompt(slug, task.id, sessionID, token, kickoff, client)
        } else {
          await this.ctx.session.prompt({ sessionID, text: kickoff, delivery: "steer" })
        }
      } catch (err: any) {
        await this.cleanupBackendSession(runtime, sessionID)
        if (staleDone) await writeFileEnsured(doneFile, staleDone.endsWith("\n") ? staleDone : staleDone + "\n").catch(() => {})
        await this.restoreReport(archive)
        await this.writeProjectDocs(store, snapshot)
        return { ok: false, code: "spawn_failed", error: `could not start worker: ${String(err?.message ?? err)}` }
      }
      worker.status = "running"
      worker.runningSince = Date.now()
      if (task.retargetPending) {
        task.retargetPending = false
        if (task.retargetBaseRef) task.pr = { ...(task.pr ?? {}), baseRef: task.retargetBaseRef }
        task.retargetBaseRef = null
        task.retargetRemote = null
      }
      task.updatedAt = Date.now()
      await this.writeProjectDocs(store, state, `${dateString()} — ${task.id} worker ${workerName} running.`)
      return {
        ok: true,
        taskId: task.id,
        worker: taskWorkerSummary(task),
        checkout,
        branch,
        ...(runtime !== "opencode" ? { runtime } : {}),
        attempt: token,
        replaced: opts.replacement,
        ...(idRes.identity
          ? {
              gitIdentity: {
                name: idRes.identity.name,
                email: idRes.identity.email,
                ...(idRes.identity.setName ? { setName: true } : {}),
                ...(idRes.identity.setEmail ? { setEmail: true } : {}),
              },
            }
          : {}),
        ...(idRes.secrets?.length ? { secretsLeftUntracked: idRes.secrets } : {}),
      }
    })
  }

  private parseModel(input: any): { providerID: string; id: string; variant?: string } | null {
    if (!input) return null
    if (typeof input === "object" && input.providerID && input.id) {
      let id = String(input.id).trim()
      let variant = input.variant ? String(input.variant).trim() : ""
      const hash = id.lastIndexOf("#")
      if (hash > 0) {
        if (!variant) variant = id.slice(hash + 1).trim()
        id = id.slice(0, hash).trim()
      }
      const out: { providerID: string; id: string; variant?: string } = {
        providerID: String(input.providerID).trim(),
        id,
      }
      if (variant) out.variant = variant
      return out
    }
    if (typeof input === "string" && input.includes("/")) {
      const raw = input.trim()
      const slash = raw.indexOf("/")
      if (slash <= 0) return null
      const providerID = raw.slice(0, slash).trim()
      let rest = raw.slice(slash + 1).trim()
      let variant: string | undefined
      const hash = rest.lastIndexOf("#")
      if (hash >= 0) {
        variant = rest.slice(hash + 1).trim() || undefined
        rest = rest.slice(0, hash).trim()
      }
      if (providerID && rest) return { providerID, id: rest, ...(variant ? { variant } : {}) }
    }
    return null
  }

  private formatModel(model: { providerID: string; id: string; variant?: string }): string {
    return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
  }

  private resolveTagWorkerModel(
    state: ProjectState,
    task: TaskRecord,
  ): { providerID: string; id: string; variant?: string } | null {
    const tag = task.tag ? String(task.tag).trim().toLowerCase() : ""
    if (tag && state.workerModels?.[tag]) {
      const mapped = this.parseModel(state.workerModels[tag])
      if (mapped) return mapped
    }
    return null
  }

  private resolveProjectWorkerModel(
    state: ProjectState,
    task: TaskRecord,
  ): { providerID: string; id: string; variant?: string } | null {
    return this.resolveTagWorkerModel(state, task) ?? (state.workerModel ? this.parseModel(state.workerModel) : null)
  }

  private matchWorkerRoute(
    state: ProjectState,
    now = Date.now(),
  ): { routeIndex: number; models: { providerID: string; id: string; variant?: string }[]; chain: string[] } | null {
    const routes = state.workerRouting
    if (!Array.isArray(routes)) return null
    for (let routeIndex = 0; routeIndex < routes.length; routeIndex++) {
      const route = routes[routeIndex]
      if (!workerRouteMatches(route, now)) continue
      const models: { providerID: string; id: string; variant?: string }[] = []
      for (const item of route.chain ?? []) {
        const parsed = this.parseModelAny(item)
        if (parsed) models.push(parsed)
      }
      if (models.length) return { routeIndex, models, chain: models.map((m) => this.formatModel(m)) }
    }
    return null
  }

  private async setWorkerRouting(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing worker routing." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing worker routing." }
      if (args.workerRouting === undefined) {
        return { ok: true, workerRouting: state.workerRouting ?? [] }
      }
      const raw = args.workerRouting
      if (raw === null || (Array.isArray(raw) && raw.length === 0)) {
        state.workerRouting = undefined
        await this.writeProjectDocs(store, state)
        return { ok: true, workerRouting: [], message: "Worker routing schedule cleared." }
      }
      if (!Array.isArray(raw)) return { ok: false, error: "workerRouting must be an array of routes {days?, start?, end?, tz?, chain}." }
      const routes: WorkerRoute[] = []
      for (let i = 0; i < raw.length; i++) {
        const item = raw[i]
        if (!item || typeof item !== "object") return { ok: false, error: `workerRouting[${i}] must be an object.` }
        if (!Array.isArray(item.chain) || item.chain.length === 0) {
          return { ok: false, error: `workerRouting[${i}].chain must be a non-empty array of models.` }
        }
        const chain: string[] = []
        for (const entry of item.chain) {
          const parsed = this.parseModelAny(entry)
          if (!parsed) return { ok: false, error: `workerRouting[${i}] has an invalid model '${String(entry)}'.` }
          chain.push(this.formatModel(parsed))
        }
        const days = item.days
        if (days !== undefined && parseWorkerRouteDays(days) === null) {
          return { ok: false, error: `workerRouting[${i}].days is invalid; use day names/ranges like "Mon-Fri" or ["Sat","Sun"].` }
        }
        const hasStart = item.start !== undefined && item.start !== null && String(item.start).trim() !== ""
        const hasEnd = item.end !== undefined && item.end !== null && String(item.end).trim() !== ""
        if (hasStart !== hasEnd) return { ok: false, error: `workerRouting[${i}] needs both start and end, or neither.` }
        if (hasStart && (parseRouteClock(item.start) === null || parseRouteClock(item.end) === null)) {
          return { ok: false, error: `workerRouting[${i}] start/end must be HH:MM.` }
        }
        let tz: string | undefined
        if (item.tz !== undefined && item.tz !== null && String(item.tz).trim() !== "") {
          tz = String(item.tz).trim()
          if (!isValidRouteTimeZone(tz)) return { ok: false, error: `workerRouting[${i}].tz '${tz}' is not a valid IANA time zone.` }
        }
        routes.push({
          ...(days !== undefined ? { days } : {}),
          ...(hasStart ? { start: String(item.start).trim(), end: String(item.end).trim() } : {}),
          ...(tz ? { tz } : {}),
          chain,
        })
      }
      state.workerRouting = routes
      await this.writeProjectDocs(store, state)
      return { ok: true, workerRouting: routes, message: `Worker routing set: ${routes.length} route(s).` }
    })
  }

  private async setWorkerModel(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing worker model settings." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing worker model settings." }
      const tag = args.tag !== undefined && args.tag !== null && String(args.tag).trim() ? String(args.tag).trim().toLowerCase() : ""
      let canonical: string | null = null
      const rawModel = args.model
      if (rawModel !== undefined && rawModel !== null && rawModel !== "") {
        const parsed = this.parseModelAny(rawModel)
        if (!parsed) return { ok: false, error: this.invalidModelError(rawModel) }
        canonical = this.formatModel(parsed)
      }
      if (tag) {
        state.workerModels = state.workerModels ?? {}
        if (canonical) state.workerModels[tag] = canonical
        else delete state.workerModels[tag]
      } else {
        state.workerModel = canonical
      }
      await this.writeProjectDocs(store, state, `${dateString()} — worker model setting updated.`)
      return {
        ok: true,
        workerModel: state.workerModel ?? null,
        workerModels: state.workerModels ?? {},
        message: tag
          ? canonical
            ? `Tag '${tag}' worker model set to ${canonical}.`
            : `Tag '${tag}' worker model mapping cleared.`
          : canonical
            ? `Project default worker model set to ${canonical}.`
            : "Project default worker model cleared.",
      }
    })
  }

  private async setWorkerRuntime(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing worker runtime settings." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing worker runtime settings." }
      const parsed = this.parseWorkerRuntime(args.runtime)
      if (!parsed.ok) return { ok: false, error: parsed.error }
      state.workerRuntime = parsed.runtime
      await this.writeProjectDocs(store, state, `${dateString()} ? worker runtime setting updated.`)
      return {
        ok: true,
        workerRuntime: state.workerRuntime ?? null,
        message: parsed.runtime
          ? `Project default worker runtime set to ${parsed.runtime}.`
          : "Project default worker runtime cleared (opencode).",
      }
    })
  }

  private async setWakePreview(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing wake preview settings." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing wake preview settings." }
      const raw = args.wakePreviewChars
      if (raw === undefined || raw === null || raw === "") {
        state.wakePreviewChars = undefined
        await this.writeProjectDocs(store, state)
        return { ok: true, wakePreviewChars: null, message: "Wake preview length reset to 250 characters." }
      }
      const chars = Number(raw)
      if (!Number.isFinite(chars) || chars < 50 || chars > 1000) {
        return { ok: false, error: "wakePreviewChars must be a number between 50 and 1000." }
      }
      state.wakePreviewChars = Math.round(chars)
      await this.writeProjectDocs(store, state)
      return { ok: true, wakePreviewChars: state.wakePreviewChars, message: `Wake preview length set to ${state.wakePreviewChars} characters.` }
    })
  }

  private async setGoalPreamble(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing the goal preamble." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing the goal preamble." }
      const raw = textField(args.text ?? args.preamble ?? "").trim()
      state.goalPreamble = raw || undefined
      await this.writeProjectDocs(store, state)
      return {
        ok: true,
        goalPreamble: state.goalPreamble ?? null,
        message: raw ? `Worker goal preamble set (${raw.length} chars); prepended to every new worker kickoff goal.` : "Worker goal preamble cleared.",
      }
    })
  }

  private async setVerifyCommand(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing the verify command." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing the verify command." }
      const raw = textField(args.command ?? args.text ?? "").trim()
      state.verifyCommand = raw || undefined
      await this.writeProjectDocs(store, state)
      return {
        ok: true,
        verifyCommand: state.verifyCommand ?? null,
        message: raw ? `Project verify command set (${raw.length} chars); used by oc_lp_pr verify and merge_local verify:true.` : "Project verify command cleared.",
      }
    })
  }

  private async setKnownFlakes(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before changing known flakes." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before changing known flakes." }
      if (args.knownFlakes === undefined) return { ok: true, knownFlakes: state.knownFlakes ?? [] }
      if (!Array.isArray(args.knownFlakes)) return { ok: false, error: "knownFlakes must be an array of test-name substrings." }
      const list = [...new Set(args.knownFlakes.map((x: any) => String(x).trim()).filter(Boolean))]
      state.knownFlakes = list.length ? list : undefined
      await this.writeProjectDocs(store, state)
      return { ok: true, knownFlakes: list, message: list.length ? `Known flakes set: ${list.join(", ")}.` : "Known flakes cleared." }
    })
  }

  private async runProjectVerify(state: ProjectState, repo: string): Promise<VerifyResult> {
    const command = String(state.verifyCommand ?? "").trim()
    if (!command) {
      return { ok: false, status: "fail", exitCode: null, seconds: 0, lines: [], error: "No project verify command is set. Use oc_lp_project action set_verify." }
    }
    const started = Date.now()
    let r: any
    try {
      r = await runShellCommand(command, repo, 600_000)
    } catch (err: any) {
      return { ok: false, status: "fail", exitCode: null, seconds: Number(((Date.now() - started) / 1000).toFixed(1)), lines: [], error: String(err?.message ?? err).slice(0, 240) }
    }
    const output = [r.stdout, r.stderr].filter(Boolean).join("\n")
    const seconds = Number(((Date.now() - started) / 1000).toFixed(1))
    const exitCode = typeof r.exitCode === "number" ? r.exitCode : r.ok ? 0 : Number.isFinite(Number(r.code)) ? Number(r.code) : null
    const lines = verifyEvidenceLines(output)
    if (r.timedOut) return { ok: false, status: "fail", exitCode, seconds, timedOut: true, lines, error: "verify command timed out" }
    if (r.ok || exitCode === 0) return { ok: true, status: "pass", exitCode: 0, seconds, lines }
    const failureLines = verifyFailureLines(output)
    const allow = (state.knownFlakes ?? []).map((s) => String(s).trim()).filter(Boolean)
    const matched: string[] = []
    const unallowed: string[] = []
    for (const line of failureLines) {
      const hit = allow.find((a) => line.includes(a))
      if (hit) {
        if (!matched.includes(hit)) matched.push(hit)
      } else {
        unallowed.push(line)
      }
    }
    if (allow.length && failureLines.length > 0 && unallowed.length === 0 && matched.length > 0) {
      return { ok: true, status: "pass-with-known-flake", exitCode, seconds, lines: lines.length ? lines : matched, flakes: matched }
    }
    return {
      ok: false,
      status: "fail",
      exitCode,
      seconds,
      lines: lines.length ? lines : output.trim() ? [output.trim().slice(-240)] : [],
      ...(r.error ? { error: String(r.error).slice(0, 200) } : {}),
    }
  }

  private async verifyActionUnlocked(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const { state } = await this.currentState(slug)
    let repo = state.workspace
    let taskId: string | undefined
    if (args?.taskId !== undefined && String(args.taskId).trim()) {
      const task = this.taskById(state, String(args.taskId))
      if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
      taskId = task.id
      repo = task.checkout || task.repo
    }
    const result = await this.runProjectVerify(state, repo)
    return { ...result, ...(taskId ? { taskId } : {}), repo: toPosix(repo) }
  }

  private async steerWorker(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withTaskOp(slug, String(args?.taskId ?? "_"), () => this.steerWorkerInner(caller, slug, args))
  }

  private async steerWorkerInner(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const taskId = String(args.taskId ?? "")
    const kind = ["corrective", "resume", "answer"].includes(String(args.kind)) ? String(args.kind) : "corrective"
    const forceReplace = Boolean(args.replace)
    let message = String(args.message ?? "").trim()
    if (!message && forceReplace) {
      message = "Continue the task from the current checkout, finish the remaining work, run the done-bar checks, and write the done file."
    }
    if (!message) return { ok: false, error: "message is required for a steer (optional when replace is true)." }

    const decision = await this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before steering a worker." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before steering a worker." }
      const task = this.taskById(state, taskId)
      if (!task) return { ok: false, error: `Task '${taskId}' was not found.` }
      if (task.status === "Done" || task.status === "Canceled") {
        return { ok: false, error: `Task ${task.id} is ${task.status} and cannot be steered.` }
      }
      if (!task.worker) return { ok: false, error: `Task ${task.id} has no worker to steer.` }
      if (task.worker.status === "finishing") {
        return { ok: false, error: `Task ${task.id} is finishing; wait for its result wake before steering.` }
      }
      if (task.awaitingOwner && kind !== "answer") {
        return { ok: false, error: `Task ${task.id} is waiting on the owner; answer it instead of steering.` }
      }
      let explicitRuntime: WorkerRuntime | null = null
      if (args.runtime !== undefined && args.runtime !== null && String(args.runtime).trim() !== "") {
        const parsedRuntime = this.parseWorkerRuntime(args.runtime)
        if (!parsedRuntime.ok) return { ok: false, error: parsedRuntime.error }
        explicitRuntime = parsedRuntime.runtime
      }
      const worker = task.worker
      if (worker.interruptingUntil && Date.now() < worker.interruptingUntil) {
        return { ok: false, error: `Task ${task.id} is still being interrupted; wait a moment and retry.` }
      }
      const shouldReplace = forceReplace || (kind === "corrective" && worker.redirects >= 2)
      if (explicitRuntime && !shouldReplace) {
        return { ok: false, error: "runtime can only be changed when replacing a worker; pass replace: true or use spawn." }
      }
      let modelOverride: { providerID: string; id: string; variant?: string } | null = null
      if (args.model !== undefined && args.model !== null && args.model !== "") {
        modelOverride = this.parseModelAny(args.model)
        if (!modelOverride) return { ok: false, error: this.invalidModelError(args.model) }
      }
      if (modelOverride && !shouldReplace) {
        return { ok: false, error: "model can only be changed when replacing a worker; pass replace: true or use spawn." }
      }
      const prevToken = worker.attempt
      const token = await this.allocateToken(store, task.id, prevToken)
      const oldHandled = worker.handledLine ?? worker.pending?.line ?? null
      const snapshot = JSON.parse(JSON.stringify(state)) as ProjectState
      const now = Date.now()
      const nextRedirects = kind === "corrective" ? (shouldReplace ? 0 : worker.redirects + 1) : shouldReplace ? 0 : worker.redirects
      const workerName = shouldReplace ? this.nextWorkerName(state, task, args.workerName) : worker.name
      const retargetBase = task.retargetBaseRef ?? null
      const retargetRemote = task.retargetRemote ?? null
      const retargetNote =
        task.retargetPending && retargetBase
          ? retargetRemote
            ? `\n\nParent task merged. Retarget this child branch to base branch \`${retargetBase}\`: run \`git fetch ${retargetRemote} "${retargetBase}"\`, merge \`FETCH_HEAD\` into your branch (resolve conflicts on your branch), rerun the checks, push${task.pr?.number ? `, and update the pull request base with \`gh pr edit ${task.pr.number} --base "${retargetBase}"\`` : task.shipPr ? `, and open the pull request against base branch \`${retargetBase}\`` : ""}. Work in your existing checkout; do not create another worktree.`
            : `\n\nParent task was merged locally. Retarget this child branch to base branch \`${retargetBase}\`: merge the local base branch \`${retargetBase}\` into your branch (for example \`git merge ${retargetBase}\`), resolve conflicts on your branch, rerun the checks, and commit${task.pr?.number ? `; push and update the pull request base with \`gh pr edit ${task.pr.number} --base "${retargetBase}"\`` : task.shipPr ? `, then open the pull request against base branch \`${retargetBase}\`` : ""}. Work in your existing checkout; do not create another worktree.`
          : ""
      let promptMessage = message + retargetNote

      if (shouldReplace) {
        // Archive the old report before interrupting the old worker, so an archive failure leaves both state and worker untouched.
        let archived: { moved: boolean; from: string; to: string }
        try {
          archived = await this.archiveReport(store, task.id, prevToken)
        } catch (err: any) {
          return { ok: false, error: `replacement failed before interrupting the old worker: could not archive report: ${String(err?.message ?? err)}` }
        }
        worker.expectedCancel = true
        worker.status = "cancelled"
        try {
          await this.interruptBackendWorker(worker)
        } catch {}
        const checkout = task.checkout || task.repo
        const doneFile = this.doneFilePath(state.workspace, task.id)
        const tagModel = this.resolveTagWorkerModel(state, task)
        const defaultModel = state.workerModel ? this.parseModelAny(state.workerModel) : null
        const scheduledRoute = !modelOverride && !explicitRuntime && !tagModel ? this.matchWorkerRoute(state, Date.now()) : null
        const projectModel = tagModel ?? scheduledRoute?.models[0] ?? defaultModel
        const replaceRouteChain =
          Array.isArray(args.routeChain) && args.routeChain.length
            ? args.routeChain.map((m: any) => String(m))
            : scheduledRoute
              ? scheduledRoute.chain
              : null
        const replaceRouteIndex = typeof args.routeIndex === "number" ? args.routeIndex : 0
        promptMessage = `${promptMessage}\n\n${await this.buildReplacementHandoff(task, worker, checkout)}`
        let replacementRuntime: WorkerRuntime
        let replacementModel: { providerID: string; id: string; variant?: string } | null
        if (explicitRuntime) {
          replacementRuntime = explicitRuntime
          if (replacementRuntime === "grok-build-cli") {
            if (modelOverride && !this.isGrokCompatibleModel(modelOverride)) {
              return { ok: false, error: this.invalidGrokModelError(args.model) }
            }
            replacementModel =
              modelOverride ??
              (this.isGrokCompatibleModel(projectModel) ? projectModel : null) ??
              (workerRuntimeOf(worker) === "grok-build-cli" ? this.grokModelForWorker(worker) : null) ??
              null
          } else {
            replacementModel =
              modelOverride ?? projectModel ?? (workerRuntimeOf(worker) === "opencode" ? (this.parseModel(worker.model) ?? worker.model ?? null) : null)
          }
        } else if (modelOverride) {
          replacementRuntime = this.runtimeForModel(modelOverride) ?? "opencode"
          replacementModel = modelOverride
        } else if (projectModel) {
          replacementRuntime = this.runtimeForModel(projectModel) ?? "opencode"
          replacementModel = projectModel
        } else if (this.isGrokCompatibleModel(worker.model)) {
          replacementRuntime = "grok-build-cli"
          replacementModel = worker.model ?? null
        } else if (workerRuntimeOf(worker) === "opencode" && worker.model) {
          replacementRuntime = "opencode"
          replacementModel = this.parseModel(worker.model) ?? worker.model ?? null
        } else {
          replacementRuntime = task.runtime ?? workerRuntimeOf(worker) ?? state.workerRuntime ?? "opencode"
          replacementModel = null
        }
        let newSessionID = ""
        try {
          if (replacementRuntime === "grok-build-cli") {
            const client = await this.startGrokClient({ cwd: checkout, model: replacementModel })
            newSessionID = client.sessionID
          } else {
            const child: any = await this.ctx.session.create({
              location: { directory: task.repo },
              agent: worker.agent,
              title: workerName,
              ...(replacementModel ? { model: replacementModel } : {}),
            })
            if (!child?.id) throw new Error("session.create returned no session id")
            newSessionID = child.id
          }
        } catch (err: any) {
          await this.restoreReport(archived)
          const snap = snapshot
          const oldSnap = snap.tasks.find((t) => t.id === task.id)?.worker
          if (oldSnap && (oldSnap.status === "running" || oldSnap.status === "starting")) {
            oldSnap.status = "stopped"
            oldSnap.expectedCancel = false
            oldSnap.stoppedReason = "replacement interrupted the previous worker before the new worker started"
          }
          await this.writeProjectDocs(store, snap)
          return {
            ok: false,
            error: `replacement failed: ${String(err?.message ?? err)}`,
            oldWorkerStopped: Boolean(oldSnap && oldSnap.status === "stopped"),
          }
        }
        const newWorker: WorkerRecord = {
          name: workerName,
          sessionID: newSessionID,
          ownerSessionID: caller.sessionID,
          agent: worker.agent,
          ...(replacementRuntime !== "opencode" ? { runtime: replacementRuntime } : {}),
          ...(replacementRuntime === "grok-build-cli" ? { runtimePid: process.pid, runtimeInstance: this.instanceId } : {}),
          model: replacementModel,
          ...(replaceRouteChain ? { routeChain: replaceRouteChain, routeIndex: replaceRouteIndex } : {}),
          attempt: token,
          redirects: 0,
          status: "starting",
          doneFile,
          handledLine: null,
          supersededLine: oldHandled ?? worker.supersededLine ?? null,
          pending: null,
          notifyPending: null,
          startedAt: now,
        }
        if (kind === "answer") {
          task.awaitingOwner = false
          task.ownerQuestion = null
          state.decisions = state.decisions ?? []
          state.decisions.push({ at: now, text: `${task.id}: ${message}` })
        }
        task.worker = newWorker
        task.runtime = replacementRuntime
        task.status = "In Progress"
        task.archiveStopped = false
        task.stoppedByOwner = false
        task.mergeCheck = undefined
        task.untrackedFiles = undefined
        task.noDoneStops = 0
        task.issueHead = null
        task.issueTokens = []
        task.issueRedirects = 0
        task.conflictHead = null
        task.conflictRedirects = 0
        if (task.retargetPending) {
          task.retargetPending = false
          if (task.retargetBaseRef) task.pr = { ...(task.pr ?? {}), baseRef: task.retargetBaseRef }
          task.retargetBaseRef = null
          task.retargetRemote = null
        }
        task.updatedAt = now
        let kickoff: string
        try {
          kickoff = await buildKickoff({
            templatesDir: this.templatesDir,
            storeDir: store.dir,
            state,
            task,
            workerName,
            token,
            checkout,
            branch: task.branch ?? null,
            doneFile,
            followUp: promptMessage,
          })
        } catch (err: any) {
          await this.cleanupBackendSession(replacementRuntime, newSessionID)
          await this.restoreReport(archived)
          const snap = snapshot
          const oldSnap = snap.tasks.find((t) => t.id === task.id)?.worker
          if (oldSnap && (oldSnap.status === "running" || oldSnap.status === "starting")) {
            oldSnap.status = "stopped"
            oldSnap.expectedCancel = false
            oldSnap.stoppedReason = "replacement interrupted the previous worker before the new worker started"
          }
          await this.writeProjectDocs(store, snap)
          return {
            ok: false,
            error: `replacement failed while building the kickoff: ${String(err?.message ?? err)}`,
            oldWorkerStopped: Boolean(oldSnap && oldSnap.status === "stopped"),
          }
        }
        // A fresh worker must never inherit the previous worker's done line: clear it before delivering the prompt.
        const staleDone = await this.readDoneFile(doneFile)
        if (staleDone) {
          await fsp.rm(doneFile, { force: true }).catch(() => {})
          newWorker.supersededLine = staleDone
        } else if (oldHandled && !newWorker.supersededLine) {
          newWorker.supersededLine = oldHandled
        }
        newWorker.handledLine = null
        newWorker.pending = null
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} worker replaced by ${workerName}.`)
        try {
          if (replacementRuntime === "grok-build-cli") {
            const client = this.getGrokClient(newSessionID)
            if (!client?.alive) throw new Error("Grok replacement process is not running")
            this.startGrokPrompt(slug, task.id, newSessionID, token, kickoff, client)
          } else {
            await this.ctx.session.prompt({ sessionID: newSessionID, text: kickoff, delivery: "steer" })
          }
        } catch (err: any) {
          await this.cleanupBackendSession(replacementRuntime, newSessionID)
          if (staleDone) await writeFileEnsured(doneFile, staleDone.endsWith("\n") ? staleDone : staleDone + "\n").catch(() => {})
          await this.restoreReport(archived)
          const snap = snapshot
          const oldSnap = snap.tasks.find((t) => t.id === task.id)?.worker
          if (oldSnap && (oldSnap.status === "running" || oldSnap.status === "starting")) {
            oldSnap.status = "stopped"
            oldSnap.expectedCancel = false
            oldSnap.stoppedReason = "replacement interrupted the previous worker before the new worker started"
          }
          await this.writeProjectDocs(store, snap)
          return {
            ok: false,
            error: `replacement worker could not be started: ${String(err?.message ?? err)}`,
            oldWorkerStopped: Boolean(oldSnap && oldSnap.status === "stopped"),
          }
        }
        newWorker.status = "running"
        newWorker.runningSince = Date.now()
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} replacement ${workerName} running.`)
        return {
          ok: true,
          replaced: true,
          taskId: task.id,
          worker: taskWorkerSummary(task),
          task: steerTaskSummary(task),
          checkout: task.checkout ?? task.repo,
          token,
          redirects: 0,
          kind,
          model: replacementModel,
          ...(replacementRuntime !== "opencode" ? { runtime: replacementRuntime } : {}),
        }
      }

      // Normal steer of the existing worker session. Archive the old report first so an archive failure
      // can be reported without having already delivered the prompt.
      const checkout = task.checkout || task.repo
      const doneFile = worker.doneFile || this.doneFilePath(state.workspace, task.id)
      const prompt = buildSteerPrompt({ task, workerName, token, checkout, doneFile, message: promptMessage })
      let archived: { moved: boolean; from: string; to: string }
      try {
        archived = await this.archiveReport(store, task.id, prevToken)
      } catch (err: any) {
        return { ok: false, error: `steer failed before delivery: could not archive old report: ${String(err?.message ?? err)}` }
      }
      // Supersede the old done line before delivery so a fast new result written during/after the prompt is kept.
      const scratch = { ...worker } as WorkerRecord
      const sup = await this.supersedeDoneFile(scratch, oldHandled)
      const workerRuntime = workerRuntimeOf(worker)
      let grokCancelledActive = false
      try {
        if (workerRuntime === "grok-build-cli") {
          let client = this.getGrokClient(worker.sessionID)
          if (!client?.alive) {
            client = await this.startGrokClient({ cwd: checkout, model: this.grokModelForWorker(worker), sessionID: worker.sessionID })
          }
          if (client.busy) {
            const settled = await client.cancelTurn(30_000)
            grokCancelledActive = true
            if (!settled) {
              await this.closeGrokClient(worker.sessionID, 0)
              client = await this.startGrokClient({ cwd: checkout, model: this.grokModelForWorker(worker), sessionID: worker.sessionID })
            }
          }
          this.startGrokPrompt(slug, task.id, worker.sessionID, token, prompt, client)
        } else {
          await this.ctx.session.prompt({ sessionID: worker.sessionID, text: prompt, delivery: "steer" })
        }
      } catch (err: any) {
        if (sup.deleted && sup.line) await writeFileEnsured(doneFile, `${sup.line}\n`).catch(() => {})
        await this.restoreReport(archived)
        if (workerRuntime === "grok-build-cli" && grokCancelledActive) {
          // The old turn was already cancelled before the new prompt failed; keep its late completion from waking a stale result.
          worker.expectedCancel = true
          await this.writeProjectDocs(store, state).catch(() => {})
        }
        if (kind !== "corrective") {
          // Unreachable worker on a resume/answer: fall back to a fresh worker.
          return { fallbackReplace: true, reason: String(err?.message ?? err) }
        }
        return { ok: false, error: `steer failed: ${String(err?.message ?? err)}` }
      }
      try {
        worker.handledLine = scratch.handledLine
        worker.supersededLine = scratch.supersededLine
        worker.pending = null
        if (workerRuntime === "grok-build-cli") {
          worker.runtimePid = process.pid
          worker.runtimeInstance = this.instanceId
        }
        worker.attempt = token
        worker.redirects = nextRedirects
        worker.status = "running"
        worker.runningSince = Date.now()
        worker.completedAt = undefined
        worker.stoppedReason = undefined
        worker.report = undefined
        worker.expectedCancel = false
        worker.notifyPending = null
        worker.transientResumes = 0
        worker.backgroundResumes = 0
        if (kind === "answer") {
          task.awaitingOwner = false
          task.ownerQuestion = null
          state.decisions = state.decisions ?? []
          state.decisions.push({ at: now, text: `${task.id}: ${message}` })
        }
        task.status = "In Progress"
        task.archiveStopped = false
        task.stoppedByOwner = false
        task.mergeCheck = undefined
        task.untrackedFiles = undefined
        if (task.retargetPending) {
          task.retargetPending = false
          if (task.retargetBaseRef) task.pr = { ...(task.pr ?? {}), baseRef: task.retargetBaseRef }
          task.retargetBaseRef = null
          task.retargetRemote = null
        }
        task.updatedAt = now
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} steered (attempt ${token}, redirects ${nextRedirects}).`)
        return {
          ok: true,
          replaced: false,
          taskId: task.id,
          worker: taskWorkerSummary(task),
          task: steerTaskSummary(task),
          checkout: task.checkout ?? task.repo,
          token,
          redirects: nextRedirects,
          kind,
          supersededDeleted: sup.deleted,
          ...(sup.line ? { supersededLine: sup.line } : {}),
          ...(workerRuntime !== "opencode" ? { runtime: workerRuntime } : {}),
        }
      } catch (err: any) {
        await this.restoreReport(archived).catch(() => {})
        return {
          ok: false,
          delivered: true,
          error: `the steer was delivered to the worker, but recording it failed: ${String(err?.message ?? err)}. Inspect the task and re-steer if needed.`,
        }
      }
    })

    if (decision && (decision as any).fallbackReplace) {
      return this.steerWorkerInner(caller, slug, { ...args, replace: true })
    }
    return decision as ToolResult
  }

  // ---------------------------------------------------------------------
  // Watch / subscription actions
  // ---------------------------------------------------------------------

  async watchAction(caller: Caller, args: any): Promise<ToolResult> {
    const action = String(args?.action ?? "list")
    const ref = await this.resolveProjectRef(args?.slug, caller)
    const slug = ref.slug
    if (action === "list") {
      const { state } = await this.currentState(slug)
      return { ok: true, watches: state.watches, overnight: state.overnight ?? null, project: projectSummary(state) }
    }
    if (action === "add_pr") return this.addPrWatch(caller, slug, args ?? {})
    if (action === "add_subscription") return this.addSubscription(caller, slug, args ?? {})
    if (action === "pause") return this.pauseWatch(caller, slug, args ?? {})
    if (action === "resume") return this.resumeWatch(caller, slug, args ?? {})
    if (action === "remove") return this.removeWatch(caller, slug, args ?? {})
    if (action === "set_report") return this.setReport(caller, slug, args ?? {})
    if (action === "clear_report") return this.clearReport(caller, slug, args ?? {})
    throw new Error(`Unknown watch action '${action}'.`)
  }

  private parseTimeArg(input: any, now = Date.now()): number | null {
    if (input === undefined || input === null || input === "") return null
    if (typeof input === "number" && Number.isFinite(input)) return input
    if (typeof input === "object" && input.at !== undefined) return this.parseTimeArg(input.at, now)
    const s = String(input).trim()
    if (!s) return null
    if (/^in\s+/i.test(s)) {
      const d = parseDurationMs(s.replace(/^in\s+/i, ""))
      return d ? now + d : null
    }
    const parsed = Date.parse(s)
    return Number.isFinite(parsed) ? parsed : null
  }

  private async addPrWatch(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before adding a PR watch." }
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
      if (task.status === "Done" || task.status === "Canceled") return { ok: false, error: `Task ${task.id} is ${task.status}.` }
      const pr = Number(args.pr ?? task.pr?.number)
      if (!Number.isInteger(pr) || pr <= 0) return { ok: false, error: "A positive pull request number (pr) is required." }
      const repo = args.repo ? absPath(String(args.repo)) : task.pr?.repo || task.repo || state.workspace
      const rawInterval = args.interval ?? "15 minutes"
      let ms = parseDurationMs(rawInterval)
      if (!ms) return { ok: false, error: "interval must be a duration such as '15 minutes' or a number of milliseconds." }
      if (ms < 30000) ms = 30000
      const intervalLabel =
        typeof rawInterval === "string" && /^every\s+/i.test(rawInterval.trim())
          ? rawInterval.trim()
          : `every ${formatDuration(ms)}`
      const now = Date.now()
      const existing = state.watches.find((w) => isPrWatch(w) && w.taskId === task.id && w.pr === pr && !(w as any).ended) as PrWatch | undefined
      if (existing) {
        existing.intervalMs = ms
        existing.intervalLabel = intervalLabel
        existing.repo = repo
        // Updating the interval of a watch paused manually must not silently unpause it.
        if (!existing.paused) existing.nextDueAt = now + ms
        existing.active = true
        await this.writeProjectDocs(store, state)
        return { ok: true, updated: true, watch: existing }
      }
      const watch: PrWatch = {
        id: randomToken("pr", 4),
        kind: "pr",
        taskId: task.id,
        repo,
        pr,
        intervalMs: ms,
        intervalLabel,
        nextDueAt: now + ms,
        paused: null,
        active: true,
        createdAt: now,
      }
      state.watches.push(watch)
      task.pr = { ...(task.pr ?? {}), number: pr, repo: task.pr?.repo || repo }
      task.updatedAt = now
      await this.writeProjectDocs(store, state, `${dateString(now)} — PR #${pr} keep-ready watch armed for ${task.id}.`)
      return { ok: true, watch, message: `PR #${pr} keep-ready watch is local and best effort while OpenCode runs.` }
    })
  }

  private async addSubscription(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before adding a subscription." }
      const label = String(args.label ?? "").trim() || "subscription"
      const name = String(args.name ?? "").trim() || `${state.slug}: ${label}`
      const prompt = String(args.prompt ?? "").trim()
      if (!prompt) return { ok: false, error: "A self-contained prompt is required." }
      if (state.watches.some((w) => isSubWatch(w) && w.name === name && !w.ended)) {
        return { ok: false, error: `An active subscription named '${name}' already exists.` }
      }
      let triggerInput = args.trigger
      if (!triggerInput) {
        if (args.every) triggerInput = { type: "every", every: args.every }
        else if (args.cron) triggerInput = { type: "cron", cron: args.cron, tz: args.tz }
        else if (args.at) triggerInput = { type: "at", at: args.at }
      }
      const now = Date.now()
      const parsed = normalizeTrigger(triggerInput, now, { minEveryMs: 60000, requireFutureAt: true })
      if (!parsed.ok) return { ok: false, error: parsed.error }
      let expiresAt: number | null = null
      if (args.expires !== undefined && args.expires !== null && args.expires !== "") {
        expiresAt = this.parseTimeArg(args.expires, now)
        if (!expiresAt) return { ok: false, error: "expires must be a timestamp or a duration such as 'in 2 hours'." }
        if (expiresAt <= now) return { ok: false, error: "expires must be in the future." }
      }
      let taskId: string | null = null
      if (args.taskId) {
        const task = this.taskById(state, String(args.taskId))
        if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
        taskId = task.id
      }
      const watch: SubscriptionWatch = {
        id: randomToken("sub", 4),
        kind: "subscription",
        name,
        label,
        taskId,
        pr: args.pr !== undefined ? Number(args.pr) : null,
        prompt,
        trigger: parsed.trigger,
        nextDueAt: parsed.nextDueAt,
        expiresAt,
        paused: null,
        ended: false,
        ownerSessionID: caller.sessionID,
        createdAt: now,
      }
      state.watches.push(watch)
      await this.writeProjectDocs(store, state, `${dateString(now)} — subscription ${name} added.`)
      return { ok: true, watch }
    })
  }

  private async pauseWatch(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const id = String(args.id ?? "")
    return this.withProject(slug, async (state, store) => {
      const w = state.watches.find((x) => x.id === id)
      if (!w) return { ok: false, error: `Watch '${id}' was not found.` }
      if (watchIsEnded(w)) return { ok: false, error: `Watch '${id}' has already ended.` }
      // Manual pause is always owner-intent. Lifecycle pauses (stop/archive) are set by the project actions only,
      // so a manual pause can never be mistaken for a project pause and auto-cleared by continue/unarchive.
      const by: PauseReason = "owner"
      w.paused = by
      ;(w as any).retryAt = null
      ;(w as any).pendingWake = null
      await this.writeProjectDocs(store, state)
      return { ok: true, watch: w }
    })
  }

  private async resumeWatch(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const id = String(args.id ?? "")
    return this.withProject(slug, async (state, store) => {
      const w = state.watches.find((x) => x.id === id)
      if (!w) return { ok: false, error: `Watch '${id}' was not found.` }
      if (watchIsEnded(w)) return { ok: false, error: `Watch '${id}' has already ended and cannot be resumed.` }
      if (w.paused === "archive" && state.archived) return { ok: false, error: "Unarchive the project before resuming this watch." }
      if (w.paused === "stop" && state.ownerStop) return { ok: false, error: "Continue the project before resuming this watch." }
      const now = Date.now()
      w.paused = null
      ;(w as any).retryAt = null
      ;(w as any).pendingWake = null
      if (isSubWatch(w)) {
        w.nextDueAt = nextSlotAfter(w.trigger, w.nextDueAt, now)
      } else if (isPrWatch(w)) {
        w.nextDueAt = now + w.intervalMs
        w.active = true
      } else if (isReportWatch(w)) {
        if (w.at <= now) w.at = now
      }
      await this.writeProjectDocs(store, state)
      return { ok: true, watch: w }
    })
  }

  private async removeWatch(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const id = String(args.id ?? "")
    return this.withProject(slug, async (state, store) => {
      const idx = state.watches.findIndex((x) => x.id === id)
      if (idx < 0) return { ok: false, error: `Watch '${id}' was not found.` }
      const [removed] = state.watches.splice(idx, 1)
      await this.writeProjectDocs(store, state)
      return { ok: true, removed }
    })
  }

  private async setReport(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before setting an overnight report." }
      const now = Date.now()
      const rawAt = args.at
      const atProvided = rawAt !== undefined && rawAt !== null && String(rawAt).trim() !== ""
      let at: number | null = null
      if (atProvided) {
        at = this.parseTimeArg(rawAt, now)
        if (at === null) return { ok: false, error: `Could not understand the report time '${String(rawAt)}'. Use a time such as 'in 20 minutes', an ISO timestamp, or omit at for a report on the next owner message.` }
      }
      state.watches = state.watches.filter((w) => !isReportWatch(w))
      state.overnight = state.overnight ?? { inEffect: true, planFile: null, reportDue: false }
      state.overnight.inEffect = true
      if (args.planFile) state.overnight.planFile = String(args.planFile)
      let watch: ReportWatch | null = null
      if (at && at > now) {
        watch = { id: randomToken("report", 4), kind: "report", at, paused: null, ended: false, createdAt: now }
        state.watches.push(watch)
        state.overnight.reportDue = false
      } else {
        state.overnight.reportDue = true
      }
      await this.writeProjectDocs(store, state, `${dateString(now)} — overnight report set.`)
      return {
        ok: true,
        watch,
        overnight: state.overnight,
        message: watch
          ? "The report timer is kept by the plugin while OpenCode runs; it is best effort and ends if the server stops."
          : "No future report time was set; the report is due on the owner's next message or now.",
      }
    })
  }

  private async clearReport(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      state.watches = state.watches.filter((w) => !isReportWatch(w))
      state.overnight = state.overnight ?? { inEffect: false, planFile: null, reportDue: false }
      state.overnight.inEffect = false
      state.overnight.reportDue = false
      await this.writeProjectDocs(store, state, `${dateString()} — overnight report given; overnight ended.`)
      return { ok: true, overnight: state.overnight }
    })
  }

  // ---------------------------------------------------------------------
  // Pull request checks and merge
  // ---------------------------------------------------------------------

  async prAction(caller: Caller, args: any): Promise<ToolResult> {
    const action = String(args?.action ?? "sync")
    const ref = await this.resolveProjectRef(args?.slug, caller)
    if (action === "sync") return this.syncPr(caller, ref.slug, args ?? {})
    if (action === "merge" || action === "merge_local") return this.mergePr(caller, ref.slug, args ?? {})
    if (action === "verify") return this.verifyActionUnlocked(caller, ref.slug, args ?? {})
    throw new Error(`Unknown PR action '${action}'.`)
  }

  private async syncPr(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withTaskOp(slug, String(args?.taskId ?? "_"), () => this.syncPrUnlocked(caller, slug, args))
  }

  private async mergePr(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withTaskOp(slug, String(args?.taskId ?? "_"), () => this.mergePrUnlocked(caller, slug, args))
  }

  private async ghPrView(repo: string, number: number): Promise<{ ok: true; data: any } | { ok: false; error: string }> {
    const r = await this.runGh(repo, [
      "pr",
      "view",
      String(number),
      "--json",
      "state,baseRefName,headRefOid,headRefName,isDraft,author,url,number,mergedAt,mergeable,mergeStateStatus,autoMergeRequest",
    ])
    if (!r.ok) return { ok: false, error: `gh pr view ${number} failed: ${(r.stderr || r.stdout || r.error || "").trim()}` }
    try {
      const data = JSON.parse(r.stdout.trim() || "{}")
      return { ok: true, data }
    } catch (err: any) {
      return { ok: false, error: `could not parse gh pr view output: ${String(err?.message ?? err)}` }
    }
  }

  private async ghPrChecks(repo: string, number: number): Promise<{ ok: true; checks: any[]; noChecksReported: boolean } | { ok: false; error: string }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.runGh(repo, ["pr", "checks", String(number), "--json", "bucket,state,name,workflow,link,event"])
      const text = r.stdout.trim()
      const combined = `${r.stderr}\n${r.stdout}${r.error ? `\n${r.error}` : ""}`
      if (text.startsWith("[")) {
        try {
          const checks = JSON.parse(text)
          if (Array.isArray(checks) && checks.length === 0) {
            if (attempt < 2) {
              await sleep(1500)
              continue
            }
            return { ok: true, checks: [], noChecksReported: true }
          }
          return { ok: true, checks: Array.isArray(checks) ? checks : [], noChecksReported: false }
        } catch (err: any) {
          return { ok: false, error: `could not parse gh pr checks output: ${String(err?.message ?? err)}` }
        }
      }
      if (/no checks reported/i.test(combined)) {
        if (attempt < 2) {
          await sleep(1500)
          continue
        }
        return { ok: true, checks: [], noChecksReported: true }
      }
      if (!r.ok) return { ok: false, error: `gh pr checks ${number} failed${r.timedOut ? " (timed out)" : ""}: ${combined.trim()}` }
      return { ok: false, error: `gh pr checks ${number} returned non-JSON output: ${(text || combined).trim().slice(0, 300)}` }
    }
    return { ok: true, checks: [], noChecksReported: true }
  }

  private async baseFailingJobs(
    repo: string,
    ownerName: string,
    baseRef: string,
    baseSha: string,
    items: { name: string; workflow: string; event?: string }[],
  ): Promise<{
    keys: Set<string>
    names: string[]
    unclassifiedWorkflows: Set<string>
    unclassifiedExternal: Set<string>
    error?: string
  }> {
    const keys = new Set<string>()
    const names: string[] = []
    const unclassifiedWorkflows = new Set<string>()
    const unclassifiedExternal = new Set<string>()
    let firstError: string | undefined
    const failedConclusions = new Set(["failure", "timed_out", "action_required", "startup_failure"])

    const byWorkflow = new Map<string, { workflow: string; events: Set<string> }>()
    for (const item of items) {
      const wf = String(item.workflow ?? "").trim()
      if (!wf) continue
      const key = wf.toLowerCase()
      const entry = byWorkflow.get(key) ?? { workflow: wf, events: new Set<string>() }
      if (item.event) entry.events.add(String(item.event))
      byWorkflow.set(key, entry)
    }

    for (const [wfKey, { workflow, events }] of byWorkflow.entries()) {
      try {
        const args = [
          "run",
          "list",
          "--branch",
          baseRef,
          "--workflow",
          workflow,
          "--commit",
          baseSha,
          "--status",
          "completed",
          "-a",
          "--limit",
          "100",
          "--json",
          "databaseId,status,conclusion,headSha,workflowName,event,createdAt",
        ]
        const list = await this.runGh(repo, args)
        if (!list.ok) {
          unclassifiedWorkflows.add(wfKey)
          firstError = firstError ?? `gh run list for workflow '${workflow}' failed: ${(list.stderr || list.stdout || list.error || "").trim()}`
          continue
        }
        let runs: any[]
        try {
          runs = JSON.parse(list.stdout.trim() || "[]")
        } catch {
          unclassifiedWorkflows.add(wfKey)
          firstError = firstError ?? `gh run list for workflow '${workflow}' returned non-JSON output`
          continue
        }
        if (!Array.isArray(runs)) {
          unclassifiedWorkflows.add(wfKey)
          firstError = firstError ?? `gh run list for workflow '${workflow}' returned a non-array JSON value`
          continue
        }
        const candidates = runs.filter(
          (r) =>
            String(r?.headSha ?? "").toLowerCase() === baseSha.toLowerCase() &&
            String(r?.status ?? "").toLowerCase() === "completed" &&
            !["cancelled", "skipped"].includes(String(r?.conclusion ?? "").toLowerCase()),
        )
        const inspected = candidates.slice(0, 25)
        if (candidates.length > inspected.length) {
          unclassifiedWorkflows.add(wfKey)
          firstError = firstError ?? `workflow '${workflow}' has ${candidates.length} completed runs on the base commit; only the first ${inspected.length} were inspected`
        }
        // Inspect every completed run of this workflow on the exact base commit (not just the latest one):
        // workflows with several triggers can have different job sets on the same commit.
        for (const run of inspected) {
          if (!run?.databaseId) continue
          const view = await this.runGh(repo, ["run", "view", String(run.databaseId), "--json", "jobs"])
          if (!view.ok) {
            unclassifiedWorkflows.add(wfKey)
            firstError = firstError ?? `gh run view ${run.databaseId} failed: ${(view.stderr || view.stdout || view.error || "").trim()}`
            continue
          }
          let data: any
          try {
            data = JSON.parse(view.stdout.trim() || "{}")
          } catch {
            unclassifiedWorkflows.add(wfKey)
            firstError = firstError ?? `gh run view ${run.databaseId} returned non-JSON output`
            continue
          }
          const jobs: any[] = Array.isArray(data.jobs) ? data.jobs : []
          for (const job of jobs) {
            if (!failedConclusions.has(String(job?.conclusion ?? "").toLowerCase())) continue
            const jobName = String(job?.name ?? "").trim()
            if (!jobName) continue
            keys.add(`${wfKey}::${jobName.toLowerCase()}`)
            names.push(jobName)
          }
        }
      } catch (err: any) {
        unclassifiedWorkflows.add(wfKey)
        firstError = firstError ?? String(err?.message ?? err)
      }
    }

    // Non-Actions checks (commit statuses and check runs with an empty workflow) are compared through the
    // commit check-runs/statuses APIs on the exact base commit.
    const externalNames = [...new Set(items.filter((i) => !String(i.workflow ?? "").trim()).map((i) => i.name))]
    if (externalNames.length > 0 && ownerName) {
      const wanted = new Set(externalNames.map((n) => n.toLowerCase()))
      try {
        const [owner, name] = ownerName.split("/")
        const flattenPages = (raw: any, key: string): any[] => {
          const out: any[] = []
          const visit = (x: any) => {
            if (Array.isArray(x)) {
              for (const item of x) visit(item)
            } else if (x && typeof x === "object") {
              if (Array.isArray(x[key])) out.push(...x[key])
              else out.push(x)
            }
          }
          visit(raw)
          return out
        }
        const runsRes = await this.runGh(repo, ["api", "--paginate", "--slurp", `repos/${owner}/${name}/commits/${baseSha}/check-runs?per_page=100`])
        if (!runsRes.ok) {
          for (const n of externalNames) unclassifiedExternal.add(n.toLowerCase())
          firstError = firstError ?? `base check-runs lookup failed: ${(runsRes.stderr || runsRes.stdout || runsRes.error || "").trim()}`
        } else {
          let parsed: any
          try {
            parsed = JSON.parse(runsRes.stdout.trim() || "[]")
          } catch (err: any) {
            parsed = null
            firstError = firstError ?? `base check-runs output was not JSON: ${String(err?.message ?? err)}`
          }
          if (parsed === null) {
            for (const n of externalNames) unclassifiedExternal.add(n.toLowerCase())
          } else {
            const latest = new Map<string, { item: any; ts: number; rank: number }>()
            let idx = 0
            for (const run of flattenPages(parsed, "check_runs")) {
              const n = String(run?.name ?? "").trim().toLowerCase()
              idx++
              if (!wanted.has(n)) continue
              const ts = Date.parse(String(run?.completed_at ?? run?.started_at ?? "")) || 0
              const rank = Number.isFinite(Number(run?.id)) ? Number(run?.id) : idx
              const prev = latest.get(n)
              if (!prev || ts > prev.ts || (ts === prev.ts && rank >= prev.rank)) latest.set(n, { item: run, ts, rank })
            }
            for (const [n, { item: run }] of latest.entries()) {
              if (failedConclusions.has(String(run?.conclusion ?? "").toLowerCase())) {
                keys.add(`::${n}`)
                names.push(String(run?.name ?? ""))
              }
            }
          }
        }
        const statusRes = await this.runGh(repo, ["api", "--paginate", "--slurp", `repos/${owner}/${name}/commits/${baseSha}/statuses?per_page=100`])
        if (statusRes.ok) {
          let statuses: any[] | null = null
          try {
            statuses = flattenPages(JSON.parse(statusRes.stdout.trim() || "[]"), "statuses")
          } catch (err: any) {
            firstError = firstError ?? `base commit statuses output was not JSON: ${String(err?.message ?? err)}`
          }
          if (statuses === null) {
            for (const n of externalNames) unclassifiedExternal.add(n.toLowerCase())
          } else {
            const latest = new Map<string, { item: any; ts: number; rank: number }>()
            let idx = 0
            for (const st of statuses) {
              const n = String(st?.context ?? "").trim().toLowerCase()
              idx++
              if (!wanted.has(n)) continue
              const ts = Date.parse(String(st?.updated_at ?? st?.created_at ?? "")) || 0
              const idNum = Number(st?.id)
              const rank = Number.isFinite(idNum) ? idNum : -idx
              const prev = latest.get(n)
              if (!prev || ts > prev.ts || (ts === prev.ts && rank > prev.rank)) latest.set(n, { item: st, ts, rank })
            }
            for (const [n, { item: st }] of latest.entries()) {
              if (["failure", "error"].includes(String(st?.state ?? "").toLowerCase())) {
                keys.add(`::${n}`)
                names.push(String(st?.context ?? ""))
              }
            }
          }
        } else {
          for (const n of externalNames) unclassifiedExternal.add(n.toLowerCase())
          firstError = firstError ?? `base commit statuses lookup failed: ${(statusRes.stderr || statusRes.stdout || statusRes.error || "").trim()}`
        }
      } catch (err: any) {
        for (const n of externalNames) unclassifiedExternal.add(n.toLowerCase())
        firstError = firstError ?? String(err?.message ?? err)
      }
    }
    return {
      keys,
      names: [...new Set(names)],
      unclassifiedWorkflows,
      unclassifiedExternal,
      ...(firstError ? { error: firstError } : {}),
    }
  }

  private async unresolvedThreads(
    repo: string,
    owner: string,
    name: string,
    number: number,
  ): Promise<{ ok: true; author: string; viewer: string; unresolved: { id: string; replied: boolean; commentCount: number; token: string }[] } | { ok: false; error: string }> {
    const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){ viewer{login} repository(owner:$owner,name:$name){ pullRequest(number:$number){ author{login} reviewThreads(first:100,after:$cursor){ pageInfo{hasNextPage endCursor} nodes{ id isResolved comments(first:100){ pageInfo{hasNextPage endCursor} nodes{ id author{login} } } } } } } }`
    const threads: any[] = []
    let author = ""
    let viewer = ""
    let cursor: string | null = null
    let guard = 0
    while (guard++ < 100) {
      const args = ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]
      if (cursor) args.push("-f", `cursor=${cursor}`)
      const r = await this.runGh(repo, args, { timeoutMs: 90000 })
      if (!r.ok) return { ok: false, error: `gh api graphql review threads failed: ${(r.stderr || r.stdout || r.error || "").trim()}` }
      let data: any
      try {
        data = JSON.parse(r.stdout.trim() || "{}")
        if (data.errors && data.errors.length) return { ok: false, error: `GitHub GraphQL error: ${data.errors.map((e: any) => e.message).join("; ")}` }
      } catch (err: any) {
        return { ok: false, error: `could not parse GraphQL output: ${String(err?.message ?? err)}` }
      }
      const pr = data?.data?.repository?.pullRequest
      if (!pr) return { ok: false, error: "GraphQL response did not contain the pull request" }
      if (pr.author?.login) author = String(pr.author.login)
      if (data?.data?.viewer?.login) viewer = String(data.data.viewer.login)
      const rt = pr.reviewThreads
      for (const node of rt?.nodes ?? []) {
        if (!node) continue
        threads.push(node)
      }
      if (rt?.pageInfo?.hasNextPage && rt?.pageInfo?.endCursor) cursor = String(rt.pageInfo.endCursor)
      else break
    }
    const unresolved: { id: string; replied: boolean; commentCount: number; token: string }[] = []
    const authorLogin = author.toLowerCase()
    const viewerLogin = viewer.toLowerCase()
    // The PR author or the authenticated viewer (the coordinator's own account) counts as "our" reply.
    const selfLogins = new Set([authorLogin, viewerLogin].filter(Boolean))
    for (const thread of threads) {
      if (!thread || thread.isResolved) continue
      const id = String(thread.id ?? "")
      const comments: any[] = Array.isArray(thread.comments?.nodes) ? thread.comments.nodes.slice() : []
      let pageInfo = thread.comments?.pageInfo
      let cguard = 0
      while (pageInfo?.hasNextPage && pageInfo?.endCursor && cguard++ < 100) {
        const tq = `query($threadId:ID!,$cursor:String){ node(id:$threadId){ ... on PullRequestReviewThread { comments(first:100,after:$cursor){ pageInfo{hasNextPage endCursor} nodes{ id author{login} } } } } }`
        const r = await this.runGh(
          repo,
          ["api", "graphql", "-f", `query=${tq}`, "-f", `threadId=${id}`, "-f", `cursor=${String(pageInfo.endCursor)}`],
          { timeoutMs: 90000 },
        )
        if (!r.ok) return { ok: false, error: `gh api graphql thread comments failed: ${(r.stderr || r.stdout || r.error || "").trim()}` }
        let d: any
        try {
          d = JSON.parse(r.stdout.trim() || "{}")
          if (d.errors && d.errors.length) return { ok: false, error: `GitHub GraphQL error: ${d.errors.map((e: any) => e.message).join("; ")}` }
        } catch (err: any) {
          return { ok: false, error: `could not parse GraphQL thread output: ${String(err?.message ?? err)}` }
        }
        const cc = d?.data?.node?.comments
        for (const c of cc?.nodes ?? []) if (c) comments.push(c)
        pageInfo = cc?.pageInfo
      }
      let lastSelfIndex = -1
      let lastNonSelfIndex = -1
      for (let i = 0; i < comments.length; i++) {
        const login = String(comments[i]?.author?.login ?? "").toLowerCase()
        if (login && selfLogins.has(login)) lastSelfIndex = i
        else lastNonSelfIndex = i
      }
      const replied = selfLogins.size > 0 && lastSelfIndex > lastNonSelfIndex
      const lastCommentId = String(comments[comments.length - 1]?.id ?? "0")
      unresolved.push({
        id,
        replied,
        commentCount: comments.length,
        token: `thread:${id}:${lastCommentId || "0"}`,
      })
    }
    return { ok: true, author, viewer, unresolved }
  }

  private ciSummary(checks: any[]): {
    passing: string[]
    failing: string[]
    pending: string[]
    skipping: string[]
    cancelled: string[]
    failingItems: { name: string; workflow: string; event?: string }[]
    all: any[]
  } {
    const passing: string[] = []
    const failing: string[] = []
    const pending: string[] = []
    const skipping: string[] = []
    const cancelled: string[] = []
    const failingItems: { name: string; workflow: string; event?: string }[] = []
    for (const c of checks) {
      const name = String(c?.name ?? c?.workflow ?? "check").trim() || "check"
      const workflow = String(c?.workflow ?? "").trim()
      const event = c?.event ? String(c.event) : undefined
      const bucket = String(c?.bucket ?? "").toLowerCase()
      const state = String(c?.state ?? "").toUpperCase()
      // gh treats cancelled checks as non-blocking (bucket "cancel", table "fail"); matrix fail-fast and
      // cancel-in-progress routinely leave cancelled siblings behind. Keep them visible but not blocking.
      if (bucket === "cancel" || state === "CANCELLED") {
        cancelled.push(name)
      } else if (bucket === "fail" || ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(state)) {
        failing.push(name)
        failingItems.push({ name, workflow, ...(event ? { event } : {}) })
      } else if (bucket === "pending" || ["PENDING", "IN_PROGRESS", "QUEUED", "EXPECTED", "WAITING", "REQUESTED"].includes(state)) pending.push(name)
      else if (bucket === "skipping" || state === "SKIPPED" || state === "NEUTRAL") skipping.push(name)
      else passing.push(name)
    }
    const uniq = (a: string[]) => [...new Set(a)]
    return { passing: uniq(passing), failing: uniq(failing), pending: uniq(pending), skipping: uniq(skipping), cancelled: uniq(cancelled), failingItems, all: checks }
  }

  private async removePrWatchesForTaskLocked(state: ProjectState, taskId: string): Promise<string[]> {
    const removed: string[] = []
    state.watches = state.watches.filter((w) => {
      if (isPrWatch(w) && w.taskId === taskId) {
        removed.push(w.id)
        return false
      }
      return true
    })
    return removed
  }

  private taskClosedResult(task: TaskRecord | undefined, taskId: string): string | null {
    if (!task) return `Task '${taskId}' was not found.`
    if (task.status === "Done" || task.status === "Canceled") return `Task ${task.id} is ${task.status}; it cannot be steered.`
    return null
  }

  private async syncPrUnlocked(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const initial = await this.currentState(slug)
    if (initial.state.archived) return { ok: false, error: "The project is archived. Unarchive it before syncing pull requests." }
    if (initial.state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before syncing pull requests." }
    const task0 = this.taskById(initial.state, String(args.taskId ?? ""))
    if (!task0) return { ok: false, error: `Task '${args.taskId}' was not found.` }
    const prNum = Number(args.pr ?? task0.pr?.number)
    if (!Number.isInteger(prNum) || prNum <= 0) return { ok: false, error: "A positive pull request number (pr) is required." }
    const repo = args.repo ? absPath(String(args.repo)) : task0.pr?.repo || task0.repo || initial.state.workspace
    if (task0.status === "Done" || task0.status === "Canceled") {
      const closedView = await this.ghPrView(repo, prNum)
      if (closedView.ok && String(closedView.data.state ?? "").toUpperCase() === "MERGED") {
        const closedBase = String(closedView.data.baseRefName ?? "")
        const post = await this.recordPrMerged(
          slug,
          task0.id,
          prNum,
          repo,
          closedBase,
          closedView.data.mergedAt,
          `PR #${prNum} is MERGED (observed for ${task0.status} task ${task0.id}).`,
        )
        return {
          ok: true,
          action: "merged",
          merged: true,
          alreadyMerged: post.alreadyMerged,
          prState: "MERGED",
          pr: prNum,
          taskId: task0.id,
          head: String(closedView.data.headRefOid ?? ""),
          baseRef: post.baseRef || closedBase || null,
          mergedAt: post.mergedAt,
          removedWatches: post.watches,
          childrenMarkedForRetarget: post.children,
          message: `PR #${prNum} is MERGED. Recorded the merge${post.children.length ? ` and marked child task(s) ${post.children.join(", ")} for retargeting` : ""}.`,
        }
      }
      const removed = await this.withProject(slug, async (state, store) => {
        const r = await this.removePrWatchesForTaskLocked(state, task0.id)
        if (r.length) await this.writeProjectDocs(store, state)
        return r
      })
      return { ok: true, action: "task_closed", taskId: task0.id, removedWatches: removed, message: `Task ${task0.id} is ${task0.status}; no checks or steers were run.` }
    }
    if (task0.awaitingOwner) {
      return { ok: true, action: "waiting_on_owner", taskId: task0.id, message: "The task is waiting on the owner; no checks or steers were run." }
    }
    const view = await this.ghPrView(repo, prNum)
    if (!view.ok) return { ok: false, error: view.error }
    const prState = String(view.data.state ?? "").toUpperCase()
    const baseRef = String(view.data.baseRefName ?? "")
    const viewHead = String(view.data.headRefOid ?? "")
    const isDraft = Boolean(view.data.isDraft)
    if (prState !== "OPEN") {
      if (prState === "MERGED") {
        // The PR may have landed after being queued, or been merged by the owner outside the plugin. Record the
        // merge and retarget children exactly as a plugin-driven merge would, then stop the watch.
        const post = await this.recordPrMerged(
          slug,
          task0.id,
          prNum,
          repo,
          baseRef,
          view.data.mergedAt,
          `PR #${prNum} is MERGED (observed during sync); task ${task0.id} recorded as merged.`,
        )
        return {
          ok: true,
          action: "merged",
          merged: true,
          alreadyMerged: post.alreadyMerged,
          prState,
          pr: prNum,
          taskId: task0.id,
          head: viewHead,
          baseRef: post.baseRef || baseRef || null,
          mergedAt: post.mergedAt,
          removedWatches: post.watches,
          childrenMarkedForRetarget: post.children,
          message: `PR #${prNum} is MERGED. Recorded the merge, removed keep-ready watches${post.children.length ? `, and marked child task(s) ${post.children.join(", ")} for retargeting` : ""}.`,
        }
      }
      const removed = await this.withProject(slug, async (state, store) => {
        const r = await this.removePrWatchesForTaskLocked(state, task0.id)
        if (r.length) await this.writeProjectDocs(store, state, `${dateString()} — PR #${prNum} is ${prState}; keep-ready watch stopped.`)
        return r
      })
      return {
        ok: true,
        action: "pr_closed",
        prState,
        taskId: task0.id,
        pr: prNum,
        removedWatches: removed,
        message: `PR #${prNum} is ${prState}. No checks or steers were run; keep-ready watches were removed.`,
      }
    }
    if (isDraft) {
      return {
        ok: true,
        ready: false,
        action: "draft",
        draft: true,
        prState,
        pr: prNum,
        taskId: task0.id,
        head: viewHead,
        message: `PR #${prNum} is still a draft. No checks or steers were run.`,
      }
    }
    if (!baseRef || !viewHead) return { ok: false, error: "gh pr view did not report the base branch and head commit." }
    const ownerName = await this.repoSlug(repo)
    if (!ownerName) {
      return { ok: false, error: "could not determine the repository owner and name with gh repo view; PR checks were not run" }
    }
    const remote = await resolveRemoteForOwner(repo, ownerName)
    if (!remote) {
      return { ok: false, error: `no local git remote in ${repo} matches GitHub repository ${ownerName}; add or rename a remote (for example origin or upstream) that points at it` }
    }
    const baseFetch = await fetchResolvedCommit(repo, remote, baseRef)
    if (!baseFetch.ok) return { ok: false, error: baseFetch.error }
    const base = baseFetch.sha
    const headFetch = await fetchResolvedCommit(repo, remote, `pull/${prNum}/head`)
    let head: string | null = headFetch.ok ? headFetch.sha : null
    if (!head) head = (await resolveCommit(repo, viewHead)) ?? null
    if (!head) {
      return { ok: false, error: `PR #${prNum} head ${viewHead} did not resolve locally after fetching from ${remote}: ${headFetch.ok ? "no commit resolved" : headFetch.error}` }
    }

    const mergeTree = await git(repo, ["merge-tree", "--write-tree", base, head], { timeoutMs: 120000 })
    const mergeOutput = `${mergeTree.stdout}\n${mergeTree.stderr}`
    let conflict = false
    if (mergeTree.ok) {
      conflict = false
    } else if (mergeTree.exitCode === 1 && !mergeTree.timedOut && !mergeTree.errorCode && !mergeTree.signal) {
      conflict = true
    } else {
      const reason = mergeTree.timedOut
        ? "timed out"
        : mergeTree.errorCode
          ? `failed to run (${mergeTree.errorCode})`
          : mergeTree.signal
            ? `terminated by signal ${mergeTree.signal}`
            : `exit ${mergeTree.exitCode ?? mergeTree.code}`
      return { ok: false, error: `git merge-tree ${reason}: ${mergeOutput.trim() || mergeTree.error || ""}` }
    }

    if (conflict) {
      const prep = await this.withProject(slug, async (state, store) => {
        const task = this.taskById(state, task0.id)
        const closed = this.taskClosedResult(task, task0.id)
        if (closed) return { error: closed }
        if (!task) return { error: "task disappeared" }
        if (task.awaitingOwner) return { waitingOwner: true }
        if (task.worker?.pending) return { needsFinish: true, message: "The worker has an unhandled result; handle it through the finish flow before syncing PR checks." }
        if (task.conflictHead === head && task.status === "In Progress") {
          return { noSteer: true, next: task.conflictRedirects ?? 0 }
        }
        // Count conflict redirects per worker across heads, not per head: a worker that pushes a new head which
        // still conflicts is still making no progress and is replaced after the second conflict steer.
        const prevConflict = Number(task.conflictRedirects ?? 0)
        const prevIssue = Number(task.issueRedirects ?? 0)
        const next = prevConflict + prevIssue + 1
        return { next, replace: next >= 2 }
      })
      if ((prep as any).error) return { ok: false, error: (prep as any).error }
      if ((prep as any).waitingOwner) return { ok: true, action: "waiting_on_owner", message: "The task is waiting on the owner; no steer was sent." }
      if ((prep as any).needsFinish) return { ok: false, code: "needs_finish", error: (prep as any).message, head, base, conflict: true }
      if ((prep as any).noSteer) {
        return {
          ok: true,
          ready: false,
          conflict: true,
          action: "waiting_in_progress",
          head,
          base,
          conflictRedirects: (prep as any).next,
          message: "The worker is still fixing this head; no steer or redirect count was added.",
        }
      }
      const next = (prep as any).next as number
      const replace = Boolean((prep as any).replace)
      let msg = "The pull request has a merge conflict with the fetched base. Merge the fetched base into your branch, regenerate generated files instead of hand-merging them, rerun the checks the merge touched, and push. Push the merge commit (or the updated head) after resolving the conflict."
      if (replace) msg = `${msg} This replaces the previous worker; continue on the same branch and finish the conflict fix.`
      const steerRes = await this.steerWorkerInner(caller, slug, { slug, taskId: task0.id, kind: "corrective", message: msg, replace, workerName: args.workerName })
      if (!steerRes.ok) return { ok: false, error: steerRes.error ?? "steer failed", conflict: true, head, base, steer: steerRes }
      const updated = await this.withProject(slug, async (state, store) => {
        const task = this.taskById(state, task0.id)
        if (!task) return { conflictRedirects: 0 }
        task.conflictHead = head
        task.conflictRedirects = (steerRes as any).replaced || replace ? 0 : next
        task.updatedAt = Date.now()
        await this.writeProjectDocs(store, state)
        return { conflictRedirects: task.conflictRedirects }
      })
      return {
        ok: true,
        ready: false,
        conflict: true,
        action: (steerRes as any).replaced ? "replaced" : "steered",
        replaced: Boolean((steerRes as any).replaced),
        head,
        base,
        conflictRedirects: updated.conflictRedirects,
        taskId: task0.id,
        pr: prNum,
        message: msg,
        steer: steerRes,
      }
    }

    const checksRes = await this.ghPrChecks(repo, prNum)
    if (!checksRes.ok) return { ok: false, error: checksRes.error }
    const ci = this.ciSummary(checksRes.checks)
    const baseRes =
      ci.failingItems.length > 0
        ? await this.baseFailingJobs(repo, ownerName, baseRef, base, ci.failingItems)
        : {
            keys: new Set<string>(),
            names: [] as string[],
            unclassifiedWorkflows: new Set<string>(),
            unclassifiedExternal: new Set<string>(),
          }
    const baseFailing: string[] = []
    const prOnlyFailing: string[] = []
    const unclassifiedFailing: string[] = []
    for (const item of ci.failingItems) {
      const wf = String(item.workflow ?? "").trim().toLowerCase()
      const key = `${wf}::${item.name.toLowerCase()}`
      if (baseRes.keys.has(key)) baseFailing.push(item.name)
      else if (wf && baseRes.unclassifiedWorkflows.has(wf)) unclassifiedFailing.push(item.name)
      else if (!wf && baseRes.unclassifiedExternal.has(item.name.toLowerCase())) unclassifiedFailing.push(item.name)
      else prOnlyFailing.push(item.name)
    }
    const unique = (a: string[]) => [...new Set(a)]
    const baseFailingU = unique(baseFailing)
    const prOnlyFailingU = unique(prOnlyFailing)
    const unclassifiedFailingU = unique(unclassifiedFailing)
    const noChecksReported = checksRes.noChecksReported

    const [owner, name] = ownerName.split("/")
    const threadsRes = await this.unresolvedThreads(repo, owner, name, prNum)
    if (!threadsRes.ok) {
      return { ok: false, error: threadsRes.error, head, base, ci: { ...ci, baseFailing: baseFailingU, prOnlyFailing: prOnlyFailingU, unclassifiedFailing: unclassifiedFailingU } }
    }
    const threads = {
      unresolved: threadsRes.unresolved,
      unresolvedNoReply: threadsRes.unresolved.filter((t) => !t.replied).map((t) => t.token),
      unresolvedWithReply: threadsRes.unresolved.filter((t) => t.replied).map((t) => t.id),
    }
    return this.finishPrSync(caller, slug, task0.id, prNum, repo, prState, baseRef, head, base, ci, baseFailingU, prOnlyFailingU, threads, ownerName, {
      baseWarning: baseRes.error,
      unclassifiedFailing: unclassifiedFailingU,
      noChecksReported,
      allowNoChecks: Boolean(args.allowNoChecks),
      workerName: args.workerName,
      githubMergeState: { mergeable: view.data.mergeable ?? null, mergeStateStatus: view.data.mergeStateStatus ?? null },
    })
  }

  private async finishPrSync(
    caller: Caller,
    slug: string,
    taskId: string,
    prNum: number,
    repo: string,
    prState: string,
    baseRef: string,
    head: string,
    base: string,
    ci: {
      passing: string[]
      failing: string[]
      pending: string[]
      skipping: string[]
      cancelled: string[]
      failingItems: { name: string; workflow: string; event?: string }[]
      all: any[]
    },
    baseFailing: string[],
    prOnlyFailing: string[],
    threads: { unresolved: { id: string; replied: boolean; commentCount: number; token: string }[]; unresolvedNoReply: string[]; unresolvedWithReply: string[] },
    ownerName: string,
    extra: {
      baseWarning?: string
      unclassifiedFailing?: string[]
      noChecksReported?: boolean
      allowNoChecks?: boolean
      workerName?: string
      githubMergeState?: { mergeable?: any; mergeStateStatus?: any }
    } = {},
  ): Promise<ToolResult> {
    const ciTokens = prOnlyFailing.map((n) => `ci:${n}`)
    const unclassifiedFailing = extra.unclassifiedFailing ?? []
    const threadTokens = threads.unresolvedNoReply
    const tokens = [...new Set([...ciTokens, ...threadTokens])]
    const noChecksReported = Boolean(extra.noChecksReported)
    const baseInfo = {
      prState,
      head,
      base,
      baseRef,
      repo,
      pr: prNum,
      mergeClean: true,
      noChecksReported,
      ci: {
        passing: ci.passing,
        failing: ci.failing,
        baseFailing,
        prOnlyFailing,
        unclassifiedFailing,
        pending: ci.pending,
        skipping: ci.skipping,
        cancelled: ci.cancelled ?? [],
      },
      ...(extra.githubMergeState ? { githubMergeState: extra.githubMergeState } : {}),
      threads,
      ...(extra.baseWarning ? { warnings: [`base branch check comparison failed: ${extra.baseWarning}`] } : {}),
    }
    const phase = await this.withProject(slug, async (state, store) => {
      const t = this.taskById(state, taskId)
      const closed = this.taskClosedResult(t, taskId)
      if (closed) return { error: closed }
      if (!t) return { error: "task disappeared" }
      if (t.awaitingOwner) return { waitingOwner: true }
      if (t.worker?.pending) return { needsFinish: true, error: "The worker has an unhandled result; handle it before syncing PR checks." }
      const sameHead = t.issueHead === head
      const seen = sameHead ? (t.issueTokens ?? []) : []
      // Redirects count per worker across heads: a new failing head does not wipe the redirect history, only the
      // seen-token set. A replacement resets issueRedirects to 0 when it is written after the steer.
      const redirects = (t.issueRedirects ?? 0) + (t.conflictRedirects ?? 0)
      if (tokens.length > 0) {
        const newTokens = tokens.filter((x) => !seen.includes(x))
        if (newTokens.length > 0) {
          const next = redirects + 1
          return { mode: "steer_new", seen, redirects, tokens, next, replace: next >= 2 }
        }
        if (t.status === "In Progress") {
          t.updatedAt = Date.now()
          await this.writeProjectDocs(store, state)
          return { mode: "no_steer", seen, redirects, tokens, message: "The worker is still handling the failures already sent for this head; no repeat steer was sent." }
        }
        const next = redirects + 1
        return { mode: "steer_repeat", seen, redirects, tokens, next, replace: next >= 2 }
      }
      if (noChecksReported && !extra.allowNoChecks) {
        t.updatedAt = Date.now()
        await this.writeProjectDocs(store, state)
        return { mode: "no_checks" }
      }
      if (unclassifiedFailing.length > 0) {
        t.updatedAt = Date.now()
        await this.writeProjectDocs(store, state)
        return { mode: "unclassified" }
      }
      const ready = ci.pending.length === 0 && prOnlyFailing.length === 0 && threads.unresolvedNoReply.length === 0 && unclassifiedFailing.length === 0
      if (ready) {
        t.issueHead = null
        t.issueTokens = []
        t.conflictHead = null
        if (t.pr) t.pr = { ...t.pr, number: prNum, baseRef }
        else t.pr = { number: prNum, baseRef }
        t.updatedAt = Date.now()
        await this.writeProjectDocs(store, state, `${dateString()} — PR #${prNum} ready for ${taskId}.`)
        return { mode: "ready" }
      }
      t.updatedAt = Date.now()
      await this.writeProjectDocs(store, state)
      return { mode: "pending", pending: ci.pending }
    })
    if ((phase as any).error) return { ok: false, error: (phase as any).error }
    if ((phase as any).waitingOwner) return { ok: true, ...baseInfo, ready: false, action: "waiting_on_owner", message: "The task is waiting on the owner; no steer was sent." }
    if ((phase as any).needsFinish) return { ok: false, code: "needs_finish", error: (phase as any).error, ...baseInfo }
    if ((phase as any).mode === "no_checks") {
      return {
        ok: true,
        ...baseInfo,
        ready: false,
        action: "no_checks",
        message:
          "GitHub reported no checks for this head yet. Wait for CI to register, or pass allowNoChecks: true only when the repository has no CI configured.",
      }
    }
    if ((phase as any).mode === "unclassified") {
      return {
        ok: true,
        ...baseInfo,
        ready: false,
        action: "unclassified_ci",
        message: `Could not compare these failing checks with the base branch, so no steer was sent: ${unclassifiedFailing.join(", ")}. Fix the base comparison error (see warnings) or check the base branch manually.`,
      }
    }
    if ((phase as any).mode === "ready") return { ok: true, ...baseInfo, ready: true, action: "ready", ownerName }
    if ((phase as any).mode === "pending") {
      return {
        ok: true,
        ...baseInfo,
        ready: false,
        action: "pending",
        pending: (phase as any).pending,
        message: "The merge is clean and no PR-only failures remain, but some checks are still pending.",
      }
    }
    if ((phase as any).mode === "no_steer") {
      return { ok: true, ...baseInfo, ready: false, action: "waiting_in_progress", tokens, message: (phase as any).message }
    }
    const mode = (phase as any).mode as "steer_new" | "steer_repeat"
    const replace = Boolean((phase as any).replace)
    const pieces: string[] = []
    if (prOnlyFailing.length > 0) pieces.push(`Failing pull-request checks: ${prOnlyFailing.join(", ")}.`)
    if (threads.unresolvedNoReply.length > 0) pieces.push(`Unresolved review threads without a reply from the PR author or the authenticated account since the last non-author comment: ${threads.unresolvedNoReply.join(", ")}.`)
    const message =
      `The pull request checks are not ready. ${pieces.join(" ")} Fix the failures, push the update, and reply on the unresolved review threads as the PR author or the authenticated account where appropriate.` +
      (replace ? " This replaces the previous worker; continue on the same branch and finish the fix." : "")
    const steerRes = await this.steerWorkerInner(caller, slug, { slug, taskId, kind: "corrective", message, replace, workerName: extra.workerName })
    if (!steerRes.ok) return { ok: false, error: steerRes.error ?? "steer failed", ...baseInfo, tokens, steer: steerRes }
    const nextCount = Number((phase as any).next ?? 1)
    const updated = await this.withProject(slug, async (state, store) => {
      const t = this.taskById(state, taskId)
      if (!t) return { issueRedirects: 0 }
      t.issueHead = head
      t.issueTokens = (phase as any).tokens
      t.issueRedirects = (steerRes as any).replaced ? 0 : nextCount
      t.conflictHead = null
      t.conflictRedirects = 0
      t.updatedAt = Date.now()
      await this.writeProjectDocs(store, state)
      return { issueRedirects: t.issueRedirects }
    })
    return {
      ok: true,
      ...baseInfo,
      ready: false,
      action: (steerRes as any).replaced ? "replaced" : "steered",
      replaced: Boolean((steerRes as any).replaced),
      tokens,
      issueRedirects: updated.issueRedirects,
      message,
      steer: steerRes,
      ownerName,
    }
  }

  private async mergeLocal(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const raw = await this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, merged: false, error: "The project is archived." }
      if (state.ownerStop) return { ok: false, merged: false, error: "The project is stopped. Continue it before merging." }
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { ok: false, merged: false, error: `Task '${args.taskId}' was not found.` }
      const verifyConfig = args.verify && state.verifyCommand?.trim() ? { command: state.verifyCommand.trim(), flakes: state.knownFlakes ?? [] } : null
      const now = Date.now()
      const applyMarkDone = async (): Promise<Record<string, any>> => {
        if (!args.markDone) return {}
        if (task.status !== "Done") {
          task.status = "Done"
          task.awaitingOwner = false
          task.ownerQuestion = null
          task.archiveStopped = false
          task.stoppedByOwner = false
          task.checkoutBlocker = null
          if (task.goalId && (task.joins ?? []).length > 0) {
            state.completedJoins = [...new Set([...(state.completedJoins ?? []), task.goalId])]
          }
          for (const w of state.watches) {
            if (isPrWatch(w) && w.taskId === task.id) {
              w.active = false
              ;(w as any).ended = true
            }
          }
        }
        return { done: true }
      }
      if (task.pr?.number || task.pr?.url) {
        const label = task.pr.number ? `#${task.pr.number}` : task.pr.url
        return {
          ok: false,
          merged: false,
          error: `Task ${task.id} has a recorded pull request (${label}); use oc_lp_pr action merge for it instead of a local merge.`,
        }
      }
      if (task.mergedAt) {
        const doneInfo = await applyMarkDone()
        if (doneInfo.done) {
          task.updatedAt = now
          await this.writeProjectDocs(store, state)
        }
        return {
          ok: true,
          merged: true,
          alreadyMerged: true,
          local: true,
          taskId: task.id,
          baseBranch: task.mergeBaseBranch ?? null,
          commit: task.mergeCommit ?? null,
          childrenMarkedForRetarget: [],
          message: `Task ${task.id} was already recorded as merged.`,
          ...doneInfo,
          ...(verifyConfig ? { verifyContext: { ...verifyConfig, repo: task.form === "shared" ? task.checkout || task.repo : task.repo } } : {}),
        }
      }
      if (task.status !== "For Review") {
        return { ok: false, merged: false, error: `Task ${task.id} is ${task.status}; move it to For Review after the checks pass before merging.` }
      }
      const untracked = task.form === "shared" ? [] : await this.untrackedFilesInCheckout(task)
      const untrackedWarning = untracked.length
        ? { untrackedFiles: untracked, warning: `Task ${task.id} checkout has untracked files not in this merge: ${untracked.join(", ")}` }
        : {}
      const markChildren = (baseRef: string | null) => this.markChildrenForRetargetLocked(state, task, baseRef, null, now)
      if (task.form === "shared") {
        const sharedRepo = task.checkout || task.repo
        if (!(await isGitCheckout(sharedRepo))) return { ok: false, merged: false, error: `${sharedRepo} is not a git checkout.` }
        const commit = await headSha(sharedRepo)
        if (!commit) return { ok: false, merged: false, error: `could not read HEAD in ${sharedRepo}.` }
        task.mergedAt = now
        task.mergeCommit = commit
        task.mergeBaseBranch = task.sharedBranch || (await currentBranch(task.repo)) || null
        task.updatedAt = now
        const children = markChildren(task.mergeBaseBranch)
        const doneInfo = await applyMarkDone()
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} shared-checkout work accepted as merged.`)
        return {
          ok: true,
          merged: true,
          local: true,
          method: "shared-checkout",
          taskId: task.id,
          commit,
          childrenMarkedForRetarget: children,
          next: children.length ? "Child tasks will get local retarget instructions on their next steer." : undefined,
          ...doneInfo,
          ...(verifyConfig ? { verifyContext: { ...verifyConfig, repo: sharedRepo } } : {}),
        }
      }
      const repo = task.repo
      const branch = task.branch || taskBranchName(task.id)
      if (!(await isGitCheckout(repo))) return { ok: false, merged: false, error: `${repo} is not a git checkout.` }
      const current = await currentBranch(repo)
      const originalHead = current ? null : await headSha(repo)
      const requestedBase = args.baseBranch ? String(args.baseBranch).trim() : null
      const baseBranch = requestedBase || current
      if (!baseBranch) return { ok: false, merged: false, error: `The shared checkout in ${repo} is not on a branch.` }
      if (isCoordBranch(baseBranch) || isHoldBranch(baseBranch)) {
        return { ok: false, merged: false, error: `Base branch '${baseBranch}' is a coord/hold branch; choose the real base branch before merging.` }
      }
      if (!(await localBranchExists(repo, baseBranch))) return { ok: false, merged: false, error: `Base branch '${baseBranch}' does not exist locally.` }
      if (baseBranch === branch) return { ok: false, merged: false, error: `Task branch ${branch} is already the shared checkout's branch.` }
      if (!(await localBranchExists(repo, branch))) return { ok: false, merged: false, error: `Task branch '${branch}' does not exist locally.` }
      const activeShared = state.tasks.find((t) => {
        if (t.id === task.id) return false
        if (t.status !== "In Progress" && t.status !== "For Review") return false
        if (t.form !== "shared") return false
        if (!samePath(t.repo, repo)) return false
        const branches = [t.branch, t.sharedBranch].filter(Boolean) as string[]
        return branches.some((b) => b === baseBranch || (current !== null && b === current))
      })
      if (activeShared) {
        return {
          ok: false,
          merged: false,
          error: `The shared checkout or base branch is in use by active shared-form task ${activeShared.id}; wait for it to finish or cancel it before a local merge.`,
        }
      }

      return this.withRepoOp(repo, async () => {
        const st = await statusPorcelain(repo)
        if (!st.ok) return { ok: false, merged: false, error: `git status failed in ${repo}: ${st.error ?? "unknown error"}` }
        if (st.paths.length > 0) {
          return { ok: false, merged: false, error: `The shared checkout in ${repo} has uncommitted changes: ${st.paths.join(", ")}. Only a clean shared checkout can be merged into.` }
        }
        // Preflight against explicit refs before touching the shared checkout's checked-out branch.
        const tree = await git(repo, ["merge-tree", "--write-tree", baseBranch, branch], { timeoutMs: 120000 })
        if (!tree.ok) {
          if (tree.exitCode === 1 && !tree.timedOut && !tree.errorCode && !tree.signal) {
            return {
              ok: false,
              merged: false,
              conflict: true,
              taskId: task.id,
              branch,
              baseBranch,
              error: `Merging ${branch} into ${baseBranch} has conflicts. Steer the worker to merge ${baseBranch} into its branch, resolve the conflicts, run the checks, and commit.`,
              ...untrackedWarning,
              conflictOutput: (tree.stdout || tree.stderr || "").slice(0, 2000),
            }
          }
          return { ok: false, merged: false, error: `git merge-tree failed: ${(tree.stdout || tree.stderr || tree.error || "").trim()}` }
        }
        let switched = false
        if (current !== baseBranch) {
          const sw = await switchBranch(repo, baseBranch)
          if (!sw.ok) return { ok: false, merged: false, error: `Could not switch the shared checkout to ${baseBranch}: ${sw.message}` }
          switched = true
        }
        const preMergeHead = await headSha(repo)
        const merge = await git(repo, ["merge", "--no-edit", "--no-ff", branch], { timeoutMs: 120000 })
        if (!merge.ok) {
          await git(repo, ["merge", "--abort"]).catch(() => {})
          if (switched && current) await switchBranch(repo, current).catch(() => {})
          else if (switched && originalHead) await git(repo, ["switch", "--detach", originalHead]).catch(() => {})
          return { ok: false, merged: false, error: `git merge ${branch} failed: ${(merge.stderr || merge.stdout || merge.error || "").trim()}` }
        }
        const commit = await headSha(repo)
        let switchedBack = false
        let switchBackWarning: string | undefined
        if (switched && current && current !== baseBranch) {
          const back = await switchBranch(repo, current)
          if (back.ok) switchedBack = true
          else switchBackWarning = `Merged into ${baseBranch}, but the shared checkout could not switch back to ${current}: ${back.message}`
        } else if (switched && !current && originalHead) {
          const back = await git(repo, ["switch", "--detach", originalHead], { timeoutMs: 60000 })
          if (back.ok) switchedBack = true
          else switchBackWarning = `Merged into ${baseBranch}, but the shared checkout could not return to detached HEAD ${originalHead}: ${(back.stderr || back.stdout || back.error || "").trim()}`
        }
        task.mergedAt = now
        task.mergeCommit = commit
        task.mergeBaseBranch = baseBranch
        task.updatedAt = now
        let summary = ""
        if (preMergeHead && commit) {
          const stat = await git(repo, ["diff", "--shortstat", preMergeHead, commit], { timeoutMs: 30_000 })
          summary = (stat.stdout || stat.stderr || "").trim()
        }
        const children = markChildren(baseBranch)
        const doneInfo = await applyMarkDone()
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} merged ${branch} into ${baseBranch} locally.`)
        return {
          ok: true,
          merged: true,
          local: true,
          method: "merge",
          taskId: task.id,
          branch,
          baseBranch,
          commit,
          ...(summary ? { summary } : {}),
          switchedBack,
          ...(switchBackWarning ? { warnings: [switchBackWarning] } : {}),
          ...untrackedWarning,
          childrenMarkedForRetarget: children,
          ...doneInfo,
          ...(verifyConfig
            ? {
                verifyContext: switchedBack
                  ? { ...verifyConfig, repo: null, skipReason: `shared checkout switched back to ${current ?? "detached HEAD"}; check out ${baseBranch} and run oc_lp_pr verify` }
                  : { ...verifyConfig, repo },
              }
            : {}),
          ...(args.verbose ? { output: (merge.stdout || merge.stderr || "").trim() } : {}),
        }
      })
    })
    if (!raw || typeof raw !== "object") return raw as ToolResult
    const { verifyContext, ...result } = raw as any
    let out: any = result
    if (result.ok && result.merged && args.verify) {
      if (!verifyContext) {
        out = {
          ...out,
          verify: { ok: false, status: "fail", exitCode: null, seconds: 0, lines: [], error: "No project verify command is set. Use oc_lp_project action set_verify." },
        }
      } else if (!verifyContext.repo) {
        out = {
          ...out,
          verify: { ok: false, status: "fail", exitCode: null, seconds: 0, lines: [], error: verifyContext.skipReason || "verify could not run in the shared checkout" },
        }
      } else {
        const verify = await this.runProjectVerify({ verifyCommand: verifyContext.command, knownFlakes: verifyContext.flakes } as ProjectState, verifyContext.repo)
        out = { ...out, verify }
      }
    }
    if (result.ok && result.merged && args.markDone) {
      const autoStarted = await this.autoStartEligible(caller, slug)
      if (autoStarted.length) out = { ...out, autoStarted }
    }
    return out
  }

  private async mergePrUnlocked(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    if (String(args?.action ?? "merge") === "merge_local") return this.mergeLocal(caller, slug, args)
    const early = await this.withProject(slug, async (state) => {
      if (state.archived) return { error: "The project is archived. Unarchive it before merging." }
      if (state.ownerStop) return { error: "The project is stopped. Continue it before merging." }
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { error: `Task '${args.taskId}' was not found.` }
      if (task.status !== "For Review") {
        return { error: `Task ${task.id} is ${task.status}; move it to For Review after the checks pass before merging.` }
      }
      return { ok: true }
    })
    if ((early as any).error) return { ok: false, merged: false, error: (early as any).error }
    const sync = await this.syncPrUnlocked(caller, slug, args)
    if (!sync.ok) return { ok: false, merged: false, error: sync.error ?? "PR sync failed", sync }
    if (sync.action === "merged" || (sync.merged === true && sync.ready !== true)) {
      return { ...sync, ok: true, merged: true, alreadyMerged: true, sync }
    }
    if (!sync.ready) return { ok: false, merged: false, error: sync.message ?? "The pull request is not ready to merge.", sync }
    const pre = await this.withProject(slug, async (state) => {
      if (state.archived) return { error: "The project is archived." }
      if (state.ownerStop) return { error: "The project is stopped. Continue it before merging." }
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { error: `Task '${args.taskId}' was not found.` }
      if (task.status !== "For Review") {
        return { error: `Task ${task.id} is ${task.status}; move it to For Review after the checks pass before merging.` }
      }
      return { ok: true }
    })
    if ((pre as any).error) return { ok: false, merged: false, error: (pre as any).error, sync }
    const repo = sync.repo as string
    const prNum = sync.pr as number
    const method = ["merge", "squash", "rebase"].includes(String(args.method)) ? String(args.method) : "merge"
    const nameWithOwner = await this.repoSlug(repo)
    if (!nameWithOwner) return { ok: false, merged: false, error: "could not determine the repository owner and name for gh pr merge", sync }
    const remoteName = await resolveRemoteForOwner(repo, nameWithOwner)
    const liveView = await this.ghPrView(repo, prNum)
    if (!liveView.ok) return { ok: false, merged: false, error: liveView.error, sync }
    const liveState = String(liveView.data.state ?? "").toUpperCase()
    if (liveState !== "OPEN") {
      if (liveState === "MERGED") {
        const post = await this.recordPrMerged(
          slug,
          String(args.taskId ?? ""),
          prNum,
          repo,
          String(liveView.data.baseRefName ?? sync.baseRef ?? ""),
          liveView.data.mergedAt,
          `PR #${prNum} merged.`,
          remoteName,
        )
        return {
          ok: true,
          merged: true,
          alreadyMerged: true,
          pr: prNum,
          repo,
          nameWithOwner,
          baseRef: post.baseRef,
          mergedAt: post.mergedAt,
          head: sync.head,
          removedWatches: post.watches,
          childrenMarkedForRetarget: post.children,
          message: `PR #${prNum} was already merged on GitHub; recorded the merge.`,
          sync,
        }
      }
      return { ok: false, merged: false, error: `PR #${prNum} is no longer open (${liveState}).`, sync }
    }
    if (Boolean(liveView.data.isDraft)) return { ok: false, merged: false, error: `PR #${prNum} is a draft.`, sync }
    const liveHead = String(liveView.data.headRefOid ?? "")
    if (liveHead !== sync.head) {
      return { ok: false, merged: false, error: `PR #${prNum} head moved from ${sync.head} to ${liveHead}; run sync again before merging.`, sync }
    }
    const res = await this.runGh(
      repo,
      ["pr", "merge", String(prNum), "--repo", nameWithOwner, `--${method}`, "--match-head-commit", String(sync.head)],
      { timeoutMs: 120000 },
    )
    if (!res.ok) {
      return { ok: false, merged: false, error: `gh pr merge failed: ${(res.stderr || res.stdout || res.error || "").trim()}`, sync }
    }
    // gh exits 0 when the repository uses a merge queue (or auto-merge is enabled): it only enabled/queued the
    // merge, which can still fail. Confirm the PR actually reached MERGED before recording a merge.
    const afterMergeView = await this.ghPrView(repo, prNum)
    if (!afterMergeView.ok) {
      return {
        ok: false,
        merged: false,
        error: `gh pr merge exited successfully but re-reading PR #${prNum} failed: ${afterMergeView.error}`,
        pr: prNum,
        repo,
        nameWithOwner,
        head: sync.head,
        output: (res.stdout || res.stderr || "").trim(),
        sync,
      }
    }
    const afterState = String(afterMergeView.data.state ?? "").toUpperCase()
    if (afterState !== "MERGED") {
      const autoMerge = Boolean(afterMergeView.data.autoMergeRequest)
      return {
        ok: true,
        merged: false,
        queued: true,
        autoMerge,
        prState: afterState,
        mergeStateStatus: afterMergeView.data.mergeStateStatus ?? null,
        message: `gh pr merge was accepted but PR #${prNum} is still ${afterState}${autoMerge ? " with auto-merge/merge-queue enabled" : ""}; it is not merged yet. Keep watching it and confirm MERGED before treating it as landed.`,
        pr: prNum,
        repo,
        nameWithOwner,
        head: sync.head,
        output: (res.stdout || res.stderr || "").trim(),
        sync,
      }
    }
    const mergedAtRaw = afterMergeView.data.mergedAt ? Date.parse(String(afterMergeView.data.mergedAt)) : NaN
    const now = Number.isFinite(mergedAtRaw) ? mergedAtRaw : Date.now()
    const post = await this.recordPrMerged(
      slug,
      String(args.taskId ?? ""),
      prNum,
      repo,
      sync.baseRef || "",
      new Date(now).toISOString(),
      `PR #${prNum} merged.`,
      remoteName,
    )
    return {
      ok: true,
      merged: true,
      method,
      pr: prNum,
      repo,
      nameWithOwner,
      baseRef: post.baseRef,
      head: sync.head,
      removedWatches: post.watches,
      childrenMarkedForRetarget: post.children,
      mergedAt: post.mergedAt,
      output: (res.stdout || res.stderr || "").trim(),
      sync,
    }
  }

  // ---------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------

  async cleanupAction(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args?.slug, caller)
    return this.cleanupProject(caller, ref.slug, args ?? {})
  }

  private branchTaskId(state: ProjectState, branch: string): { task?: TaskRecord; kind: "coord" | "hold" | "other" } {
    if (branch.startsWith("coord/")) {
      const id = branch.slice("coord/".length)
      return { task: this.taskById(state, id), kind: "coord" }
    }
    if (branch.startsWith("hold/")) {
      const rest = branch.slice("hold/".length)
      const exact = this.taskById(state, rest)
      if (exact) return { task: exact, kind: "hold" }
      // hold/<TASK-ID>-<n> where TASK-ID itself can contain hyphens
      const candidates = state.tasks
        .filter((t) => rest.startsWith(`${t.id}-`))
        .sort((a, b) => b.id.length - a.id.length)
      for (const t of candidates) {
        const suffix = rest.slice(t.id.length + 1)
        if (/^\d+$/.test(suffix)) return { task: t, kind: "hold" }
      }
      return { kind: "hold" }
    }
    return { kind: "other" }
  }

  private async cleanupProject(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const forceWorktrees = Boolean(args.forceWorktrees)
    const confirmBranches = Boolean(args.confirmBranches)
    const agreedStale: string[] = (Array.isArray(args.staleDirs) ? args.staleDirs : []).map((p: string) => absPath(p))
    const explicitRemoveWorkspaces: string[] = (
      Array.isArray(args.removeWorkspaces) ? args.removeWorkspaces : args.removeWorkspace ? [args.removeWorkspace] : []
    ).map((p: string) => absPath(p))
    const summary: any = {
      ok: true,
      removedWorktrees: [],
      keptWorktrees: [],
      removedBranches: [],
      keptBranches: [],
      staleDirs: [],
      removedStaleDirs: [],
      extraWorkspacesRemoved: [],
      messages: [],
      warnings: [],
    }

    const result = await this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before cleaning up." }
      const allRepos = [state.workspace, ...state.extraWorkspaces]
      const activeTasks = state.tasks.filter((t) => taskIsActive(t.status))
      const taskUsesRepo = (t: TaskRecord, repo: string): boolean => samePath(t.repo, repo)
      const pathInUseByActive = (repo: string, p: string): boolean =>
        activeTasks.some((t) => {
          if (!taskUsesRepo(t, repo)) return false
          if (t.checkout && samePath(t.checkout, p)) return true
          if (t.form === "worktree" && samePath(path.join(repo, ".opencode", "worktrees", t.id), p)) return true
          return false
        })

      // Work out which repositories are safe to touch in steps 1-5.
      const included: { repo: string; workspace: boolean }[] = []
      const skippedForeign: string[] = []
      for (const repo of allRepos) {
        const isPrimary = samePath(repo, state.workspace)
        if (!(await isDirectory(repo))) {
          skippedForeign.push(repo)
          summary.messages.push(`Skipped ${repo}: the directory does not exist; only extra-workspace cleanup (step 6) applies.`)
          continue
        }
        const content = await readText(bindingPath(repo))
        if (content === null || !bindingNamesStore(content, store.dir, slug)) {
          skippedForeign.push(repo)
          summary.messages.push(`Skipped ${repo}: its binding file is missing or names another store.`)
          continue
        }
        included.push({ repo, workspace: isPrimary })
      }

      for (const { repo } of included) {
        await this.withRepoOp(repo, async () => {
        const repoRecord: any = { repo, worktreesRemoved: [], branchesRemoved: [], kept: [] }
        summary.repositories = summary.repositories ?? []
        summary.repositories.push(repoRecord)

        // Step 2: remove worktrees for Done/Canceled tasks that no active task uses.
        let wts = await worktreeList(repo)
        for (const task of state.tasks) {
          if (task.status !== "Done" && task.status !== "Canceled") continue
          if (!taskUsesRepo(task, repo)) continue
          const candidates = new Set<string>()
          // Always look for the default worktree path, even if the task's form was later changed to shared,
          // so a stranded worktree is still removed and its branch can be deleted.
          if (task.checkout && !samePath(task.checkout, repo)) candidates.add(absPath(task.checkout))
          candidates.add(absPath(path.join(repo, ".opencode", "worktrees", task.id)))
          for (const candidate of candidates) {
            const entry = wts.find((e) => samePath(e.path, candidate))
            if (!entry) continue
            if (pathInUseByActive(repo, candidate)) {
              summary.keptWorktrees.push({ repo, taskId: task.id, path: candidate, reason: "an active task uses this worktree" })
              continue
            }
            if (!(await isDirectory(candidate))) {
              // Missing registration: unlock and prune later.
              if (entry.locked) await git(repo, ["worktree", "unlock", entry.path])
              continue
            }
            let force = false
            if (forceWorktrees) {
              const st = await statusPorcelain(candidate)
              if (st.ok && st.paths.length === 0) force = true
              else summary.keptWorktrees.push({ repo, taskId: task.id, path: candidate, reason: "uncommitted work is present; not forced" })
            }
            if (!force && forceWorktrees && summary.keptWorktrees.some((x: any) => x.path === candidate)) continue
            const rm = await removeWorktree(repo, candidate, force)
            if (rm.ok) {
              summary.removedWorktrees.push({ repo, taskId: task.id, path: candidate })
              repoRecord.worktreesRemoved.push(candidate)
              if (task.checkout && samePath(task.checkout, candidate)) task.checkout = null
              task.updatedAt = Date.now()
              wts = wts.filter((e) => !samePath(e.path, candidate))
            } else {
              summary.keptWorktrees.push({ repo, taskId: task.id, path: candidate, reason: rm.message ?? "git worktree remove failed" })
            }
          }
        }

        // Step 4a: unlock and prune missing registrations for Done/Canceled tasks.
        wts = await worktreeList(repo)
        let pruned = false
        for (const entry of wts) {
          if (await isDirectory(entry.path)) continue
          const branch = entry.branch ?? ""
          const match = branch ? this.branchTaskId(state, branch) : { kind: "other" as const }
          if (match.task && (match.task.status === "Done" || match.task.status === "Canceled")) {
            if (entry.locked) {
              const u = await git(repo, ["worktree", "unlock", entry.path])
              if (!u.ok) summary.warnings.push(`could not unlock missing worktree ${entry.path}: ${(u.stderr || u.stdout || u.error || "").trim()}`)
            }
            pruned = true
          } else if (match.task) {
            summary.messages.push(`Kept missing worktree registration ${entry.path} for active task ${match.task.id}.`)
          }
        }
        if (pruned) await git(repo, ["worktree", "prune"])
        wts = await worktreeList(repo)

        // Step 3: choose a base branch and put the shared checkout on it when safe.
        const cleanedTasks = state.tasks.filter((t) => (t.status === "Done" || t.status === "Canceled") && taskUsesRepo(t, repo))
        const cur = await currentBranch(repo)
        const sharedStatus = await statusPorcelain(repo)
        const curActiveUse = activeTasks.find((t) => {
          if (!taskUsesRepo(t, repo)) return false
          if (t.form === "shared" && cur && (t.sharedBranch === cur || t.branch === cur)) return true
          if (t.checkout && cur && samePath(t.checkout, repo) && t.branch === cur) return true
          return false
        })
        const validBase = async (b: string | null | undefined): Promise<boolean> =>
          Boolean(b && !isHoldBranch(b) && !isCoordBranch(b) && (await localBranchExists(repo, b)))
        let base: string | null = null
        let baseSource = ""
        if (typeof args.baseBranch === "string" && args.baseBranch.trim()) {
          const b = args.baseBranch.trim()
          if (await validBase(b)) {
            base = b
            baseSource = "owner-named base branch"
          } else {
            summary.messages.push(`Base branch '${b}' is not a local non-hold, non-coord branch; ignoring it.`)
          }
        }
        if (!base && (await validBase(cur))) {
          base = cur
          baseSource = "current shared checkout branch"
        }
        if (!base) {
          const recorded = [
            ...new Set(
              cleanedTasks
                .map((t) => t.sharedBranch)
                .filter((b): b is string => Boolean(b))
                .filter((b) => !isHoldBranch(b) && !isCoordBranch(b)),
            ),
          ]
          const validRecorded: string[] = []
          for (const b of recorded) if (await validBase(b)) validRecorded.push(b)
          if (validRecorded.length === 1) {
            base = validRecorded[0]
            baseSource = "recorded shared branch"
          } else if (validRecorded.length > 1) {
            summary.messages.push(`Skipped branch deletion in ${repo}: cleaned tasks recorded several shared branches (${validRecorded.join(", ")}). Pass baseBranch to choose one.`)
          }
        }
        if (!base) {
          if (!summary.messages.some((m: string) => m.includes("Skipped branch deletion"))) {
            summary.messages.push(`Skipped branch deletion in ${repo}: no valid base branch was found.`)
          }
        } else if (curActiveUse && cur !== base) {
          summary.messages.push(`Skipped switching ${repo} from ${cur}: active task ${curActiveUse.id} is using that branch. Kept branch cleanup for a later run.`)
          base = null
        } else if (curActiveUse && cur === base) {
          // Already on the base branch; deletion can proceed, but do not disturb the active task's branch.
        }
        if (base) {
          if (!sharedStatus.ok) {
            summary.messages.push(`Skipped branch deletion in ${repo}: git status failed (${sharedStatus.error ?? "unknown error"}).`)
            base = null
          } else if (wts.some((e) => e.branch === base && !samePath(e.path, repo))) {
            summary.messages.push(`Skipped branch deletion in ${repo}: base branch ${base} is checked out in another worktree.`)
            base = null
          } else if (sharedStatus.paths.length > 0) {
            summary.messages.push(`Skipped branch deletion in ${repo}: shared checkout is dirty.`)
            base = null
          } else if (cur !== base) {
            const sw = await switchBranch(repo, base)
            if (!sw.ok) {
              summary.messages.push(`Skipped branch deletion in ${repo}: could not switch shared checkout to ${base}: ${sw.message}`)
              base = null
            } else {
              summary.messages.push(`Switched ${repo} shared checkout to base branch ${base} (${baseSource}).`)
            }
          }
        }

        // Step 4b: delete merged (or owner-confirmed) coord/hold branches for Done/Canceled tasks.
        const branchRes = base ? await git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/coord", "refs/heads/hold"]) : { ok: true, stdout: "", stderr: "", code: 0 }
        wts = await worktreeList(repo)
        const keptBranchesByTask = new Map<string, string[]>()
        if (base && branchRes.ok) {
          for (const branch of branchRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
            const match = this.branchTaskId(state, branch)
            if (!match.task) {
              summary.keptBranches.push({ repo, branch, reason: "no task matches this branch" })
              continue
            }
            if (match.task.status !== "Done" && match.task.status !== "Canceled") {
              summary.keptBranches.push({ repo, branch, reason: `task ${match.task.id} is ${match.task.status}` })
              if (!samePath(match.task.repo, repo) === false) {
                const arr = keptBranchesByTask.get(match.task.id) ?? []
                arr.push(branch)
                keptBranchesByTask.set(match.task.id, arr)
              }
              continue
            }
            if (wts.some((e) => e.branch === branch)) {
              summary.keptBranches.push({ repo, branch, reason: "checked out in a worktree" })
              const arr = keptBranchesByTask.get(match.task.id) ?? []
              arr.push(branch)
              keptBranchesByTask.set(match.task.id, arr)
              continue
            }
            const merged = await isAncestor(repo, branch, base)
            if (!merged && !confirmBranches) {
              summary.keptBranches.push({ repo, branch, reason: `not merged into ${base}; pass confirmBranches to delete` })
              const arr = keptBranchesByTask.get(match.task.id) ?? []
              arr.push(branch)
              keptBranchesByTask.set(match.task.id, arr)
              continue
            }
            const del = await deleteBranch(repo, branch, !merged && confirmBranches)
            if (del.ok) {
              summary.removedBranches.push({ repo, branch, merged })
              repoRecord.branchesRemoved.push(branch)
              if (match.kind === "hold" && match.task.holdBranch === branch) {
                match.task.holdBranch = null
                match.task.updatedAt = Date.now()
              }
            } else {
              summary.keptBranches.push({ repo, branch, reason: del.message ?? "git branch delete failed" })
              const arr = keptBranchesByTask.get(match.task.id) ?? []
              arr.push(branch)
              keptBranchesByTask.set(match.task.id, arr)
            }
          }
        }

        // Refresh remaining branch lists and stale directories.
        const afterRef = await git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/coord", "refs/heads/hold"])
        if (!afterRef.ok) {
          summary.warnings.push(`Could not list remaining branches in ${repo}: ${(afterRef.stderr || afterRef.stdout || afterRef.error || "").trim()}`)
        }
        const afterBranches = afterRef.ok
          ? afterRef.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
          : null
        for (const task of state.tasks) {
          if (task.status !== "Done" && task.status !== "Canceled") continue
          if (!taskUsesRepo(task, repo)) continue
          const wtEntry = wts.find((e) => e.branch === taskBranchName(task.id) || (task.checkout && samePath(e.path, task.checkout)))
          // A shared-form task's checkout is the shared repository itself, not a worktree that cleanup has to remove.
          if (task.form === "shared" && task.checkout && samePath(task.checkout, repo)) task.checkout = null
          else if (task.checkout && !(await isDirectory(task.checkout))) task.checkout = null
          const wtStillExists = Boolean(wtEntry && (await isDirectory(wtEntry.path)))
          if (afterBranches === null) {
            task.cleanedAt = null
            task.updatedAt = Date.now()
            continue
          }
          const remaining = afterBranches.filter((b) => {
            const m = this.branchTaskId(state, b)
            return m.task?.id === task.id
          })
          task.remainingBranches = remaining
          if (task.holdBranch && !afterBranches.includes(task.holdBranch) && !wtStillExists) {
            task.holdBranch = null
          }
          const attachedSub = state.watches.some((w) => isSubWatch(w) && w.taskId === task.id && !w.ended)
          if (remaining.length === 0 && !attachedSub && !wtStillExists && !task.checkout) {
            task.cleanedAt = task.cleanedAt ?? Date.now()
          } else {
            task.cleanedAt = null
          }
          task.updatedAt = Date.now()
        }

        // Stale recovery directories under .opencode/worktrees.
        const worktreesDir = path.join(repo, ".opencode", "worktrees")
        try {
          const entries = await fsp.readdir(worktreesDir, { withFileTypes: true })
          for (const ent of entries) {
            if (!ent.isDirectory()) continue
            if (!/\.stale(?:-\d+)?$/.test(ent.name)) continue
            const full = absPath(path.join(worktreesDir, ent.name))
            if (pathInUseByActive(repo, full)) {
              summary.staleDirs.push({ repo, path: full, removed: false, reason: "used by an active task" })
              continue
            }
            if (pathInList(agreedStale, full)) {
              await fsp.rm(full, { recursive: true, force: true }).catch(() => {})
              if (await exists(full)) {
                summary.staleDirs.push({ repo, path: full, removed: false, reason: "could not remove directory" })
              } else {
                summary.staleDirs.push({ repo, path: full, removed: true })
                summary.removedStaleDirs.push(full)
              }
            } else {
              summary.staleDirs.push({ repo, path: full, removed: false, reason: "owner agreement required; pass staleDirs to remove" })
            }
          }
        } catch {}
        })
      }

      // Step 6: extra workspaces that are missing, foreign, or explicitly removed.
      for (const extra of [...state.extraWorkspaces]) {
        const extraPath = absPath(extra)
        const existsDir = await isDirectory(extraPath)
        let namesStore = false
        if (existsDir) {
          const content = await readText(bindingPath(extraPath))
          namesStore = content !== null && bindingNamesStore(content, store.dir, slug)
        }
        const explicitlyRemoved = pathInList(explicitRemoveWorkspaces, extraPath)
        const shouldRemove = !existsDir || !namesStore || explicitlyRemoved
        if (!shouldRemove) continue
        const active = activeTasks.find((t) => taskUsesRepo(t, extraPath))
        if (active) {
          summary.messages.push(`Kept extra workspace ${extraPath}: active task ${active.id} uses it.`)
          continue
        }
        if (existsDir && namesStore) {
          await fsp.rm(bindingPath(extraPath), { force: true }).catch(() => {})
        }
        const idx = state.extraWorkspaces.findIndex((p) => samePath(p, extraPath))
        if (idx >= 0) state.extraWorkspaces.splice(idx, 1)
        clearPendingInitialCommitsUnder(state, extraPath)
        summary.extraWorkspacesRemoved.push(extraPath)
        const reason = !existsDir ? "directory is missing" : !namesStore ? "binding is missing or names another store" : "owner asked to remove it"
        summary.messages.push(`Removed extra workspace ${extraPath} (${reason}).`)
      }

      await this.writeProjectDocs(store, state, `${dateString()} — cleanup ran.`)
      return summary
    })
    return result
  }

  // ---------------------------------------------------------------------
  // Worker completion hook and timers
  // ---------------------------------------------------------------------

  async onIdle(sessionID: string, background?: any[], options?: { verifyIdle?: boolean }): Promise<ToolResult> {
    if (!sessionID) return { ok: true, handled: false }
    if (options?.verifyIdle) {
      // Hook delivery and retries verify the session is genuinely idle; a test/direct call may skip the lookup.
      try {
        const info = await this.ctx.session.get({ sessionID })
        const idleAt = info?.time?.idle
        const busyAt = info?.time?.busy
        const isIdle = Boolean(info) && idleAt !== undefined && idleAt !== null && (!busyAt || idleAt >= busyAt)
        if (!isIdle) return { ok: true, handled: false, reschedule: true, reason: "worker session is still busy or unavailable" }
      } catch {
        return { ok: true, handled: false, reschedule: true, reason: "worker session is still busy or unavailable" }
      }
    }
    const all = await loadAllStates(this.dataDir)
    const candidate = all.find((x) => x.state.tasks.some((t) => t.worker?.sessionID === sessionID && workerRuntimeOf(t.worker) === "opencode"))
    if (!candidate) return { ok: true, handled: false }
    const slug = candidate.slug

    // Phase 1: claim the idle event under the state lock, then release it before reading session transcript.
    const phase1 = await this.withProject(slug, async (state, store) => {
      const task = state.tasks.find((t) => t.worker?.sessionID === sessionID && workerRuntimeOf(t.worker) === "opencode")
      if (!task || !task.worker) return { done: true as const, result: { ok: true, handled: false } }
      const worker = task.worker
      const now = Date.now()
      if (worker.status === "finishing") {
        const staleClaim = !worker.finishingSince || now - worker.finishingSince > 60_000
        if (!staleClaim) return { done: true as const, result: { ok: true, handled: false, reason: "worker result is already being processed" } }
      }
      if (worker.status !== "starting" && worker.status !== "running" && worker.status !== "finishing") {
        return { done: true as const, result: { ok: true, handled: false, reason: `worker status is ${worker.status}` } }
      }
      if (worker.status === "starting" || worker.status === "running") {
        // A freshly created/steered worker can emit an early idle before its kickoff/steer is delivered.
        // Ask the caller to re-check shortly instead of declaring "no done line".
        const earlyLine = await this.readDoneFile(worker.doneFile)
        if (!earlyLine && !(Array.isArray(background) && background.length > 0)) {
          const startingGrace = worker.status === "starting" && now - worker.startedAt < 15_000
          const runningGrace = Boolean(worker.runningSince && now - worker.runningSince < 10_000)
          if (startingGrace || runningGrace) {
            return { done: true as const, result: { ok: true, handled: false, reschedule: true, reason: "worker is still starting" } }
          }
        }
      }
      if (worker.expectedCancel) {
        worker.status = "cancelled"
        worker.expectedCancel = false
        worker.pending = null
        worker.notifyPending = null
        worker.completedAt = now
        task.updatedAt = now
        await this.writeProjectDocs(store, state)
        return { done: true as const, result: { ok: true, handled: true, cancelled: true, taskId: task.id } }
      }
      if (state.archived || state.ownerStop) {
        worker.status = "stopped"
        worker.expectedCancel = false
        worker.pending = null
        worker.notifyPending = null
        worker.stoppedReason = state.archived ? "project archived" : "owner stop"
        task.updatedAt = now
        await this.writeProjectDocs(store, state)
        return { done: true as const, result: { ok: true, handled: true, suppressed: true, taskId: task.id } }
      }
      if (Array.isArray(background) && background.length > 0) {
        const doneLine = await this.tidyDoneFileArtifacts(task, worker, await this.readDoneFile(worker.doneFile))
        if (!doneLine) {
          // The session still owns background work. Nudge it once to wait in the foreground instead of
          // ending its turn; after that, let the background work report and the idle hook fire again.
          if ((worker.backgroundResumes ?? 0) < 1) {
            const plan = this.planAutoResume(task, worker, state, "background")
            await this.writeProjectDocs(store, state)
            return { done: true as const, result: { ok: true, handled: false, autoResume: plan, reason: "background work outstanding" } }
          }
          return { done: true as const, result: { ok: true, handled: false, backgroundOutstanding: true, reason: "background work outstanding" } }
        }
      }
      worker.status = "finishing"
      worker.finishingSince = now
      task.updatedAt = now
      await this.writeProjectDocs(store, state)
      return {
        done: false as const,
        taskId: task.id,
        attempt: worker.attempt,
        doneFile: worker.doneFile,
        storeInternal: store.internal,
      }
    })
    if (phase1.done) {
      const result = phase1.result as any
      if (result?.autoResume) return this.executeAutoResume(slug, sessionID, result.autoResume)
      if (result?.quotaFallback) return this.executeRouteFallback(slug, result.quotaFallback)
      return phase1.result
    }

    // Slow reads happen outside the lock.
    let reply = ""
    const convoMessages = await this.sessionMessages(sessionID)
    reply = lastAssistantText(convoMessages)
    const sessionError = lastSessionError(convoMessages) || this.lastExecutionError.get(sessionID) || ""
    const runningBackground = runningBackgroundFromMessages(convoMessages)

    // Phase 2: record the result and a durable notification outbox entry, then release the lock before notifying.
    let phase2: any
    try {
      phase2 = await this.withProject(slug, async (state, store) => {
      const task = state.tasks.find((t) => t.id === phase1.taskId)
      const worker = task?.worker
      if (!task || !worker || worker.sessionID !== sessionID || worker.status !== "finishing" || worker.attempt !== phase1.attempt) {
        return { done: true as const, result: { ok: true, handled: false, reason: "worker was replaced or cancelled while its result was being read" } }
      }
      const now = Date.now()
      const reportFile = this.reportPath(store, task.id)
      const existingReport = await readText(reportFile)
      const doneLine = await this.tidyDoneFileArtifacts(task, worker, await this.readDoneFile(worker.doneFile))
      if (!doneLine && runningBackground.length > 0) {
        // The worker's turn ended while its own background work is still running; let it wake again
        // when that work reports instead of finalizing it as a missing done file.
        if ((worker.backgroundResumes ?? 0) < 1) {
          const plan = this.planAutoResume(task, worker, state, "background")
          await this.writeProjectDocs(store, state)
          return {
            done: true as const,
            result: { ok: true, handled: false, autoResume: plan, reason: "background work outstanding", background: runningBackground },
          }
        }
        worker.status = "running"
        worker.finishingSince = undefined
        worker.runningSince = Date.now()
        task.updatedAt = Date.now()
        await this.writeProjectDocs(store, state)
        return {
          done: true as const,
          result: { ok: true, handled: false, backgroundOutstanding: true, reason: "background work outstanding", background: runningBackground },
        }
      }
      if (!doneLine && sessionError && isTransientSessionError(sessionError) && (worker.transientResumes ?? 0) < 1) {
        // A single transient interruption gets one automatic continuation before the coordinator is bothered.
        const plan = this.planAutoResume(task, worker, state, "transient", sessionError)
        await this.writeProjectDocs(store, state)
        return { done: true as const, result: { ok: true, handled: false, autoResume: plan, reason: "transient session error" } }
      }
      worker.report = reply || worker.report || existingReport || (sessionError ? `Session error: ${sessionError}` : "")
      if (!existingReport && worker.report) {
        await writeFileEnsured(reportFile, worker.report.endsWith("\n") ? worker.report : worker.report + "\n")
      }
      recordWorkerCompletion(task, worker, doneLine, sessionError, now)
      task.mergeCheck = worker.status === "finished" && isCommitHashLine(doneLine) ? await this.completionMergeCheck(task) : undefined
      const quotaPlan = this.planRouteFallback(task, worker, state, doneLine, sessionError)
      if (quotaPlan) {
        worker.notifyPending = null
        task.updatedAt = now
        await this.writeProjectDocs(store, state)
        return { done: true as const, result: { ok: true, handled: false, quotaFallback: quotaPlan } }
      }
      const triage = worker.status === "stopped" && !doneLine ? await this.worktreeTriage(task) : ""
      // Lease the direct delivery for 30 seconds; retryPendingNotifications delivers it if this call crashes or fails.
      const claimNextAt = now + 150_000
      worker.notifyPending = { attempts: 0, nextAt: claimNextAt }
      task.updatedAt = now
      await this.writeProjectDocs(store, state)
      return {
        done: false as const,
        taskId: task.id,
        workerStatus: worker.status,
        doneLine: doneLine ?? null,
        awaitingOwner: Boolean(task.awaitingOwner),
        text: workerWakeText(state, task, worker, doneLine, triage),
        description: "opencode-local-project worker result",
        claimNextAt,
        coordinatorSessionID: state.coordinatorSessionID ?? null,
        ownerSessionID: worker.ownerSessionID ?? null,
      }
      })
    } catch (err) {
      // A phase-2 failure (report write, save, lock timeout) must not leave the worker stuck in "finishing".
      await this.withProject(slug, async (state, store) => {
        const task = state.tasks.find((t) => t.id === phase1.taskId)
        const worker = task?.worker
        if (task && worker && worker.sessionID === sessionID && worker.attempt === phase1.attempt && worker.status === "finishing") {
          worker.status = "running"
          worker.finishingSince = undefined
          worker.runningSince = Date.now() - 15_000
          task.updatedAt = Date.now()
          await this.writeProjectDocs(store, state)
        }
      }).catch(() => {})
      throw err
    }
    if (phase2.done) {
      const result = phase2.result as any
      if (result?.autoResume) return this.executeAutoResume(slug, sessionID, result.autoResume)
      if (result?.quotaFallback) return this.executeRouteFallback(slug, result.quotaFallback)
      return phase2.result
    }

    return this.deliverWorkerWake(slug, phase2.taskId, sessionID, phase1.attempt, phase2.claimNextAt, phase2)
  }

  private async deliverWorkerWake(
    slug: string,
    taskId: string,
    sessionID: string,
    attempt: number,
    claimNextAt: number,
    phase: {
      workerStatus: string
      doneLine: string | null
      awaitingOwner: boolean
      text: string
      description: string
      coordinatorSessionID: string | null
      ownerSessionID: string | null
    },
  ): Promise<ToolResult> {
    const sent = await this.notifyCoordinator(
      { coordinatorSessionID: phase.coordinatorSessionID } as ProjectState,
      { worker: { ownerSessionID: phase.ownerSessionID } } as TaskRecord,
      phase.text,
      phase.description,
    )
    await this.withProject(slug, async (state, store) => {
      const task = state.tasks.find((t) => t.id === taskId)
      const worker = task?.worker
      if (!worker || worker.sessionID !== sessionID || worker.attempt !== attempt) return
      if (!worker.notifyPending || worker.notifyPending.nextAt !== claimNextAt) return
      if (sent.ok) {
        worker.notifyPending = null
        worker.lastNotifyError = undefined
      } else {
        worker.lastNotifyError = sent.error
        worker.notifyPending = { attempts: 1, nextAt: Date.now() + 60_000, lastError: sent.error }
      }
      await this.writeProjectDocs(store, state)
    }).catch(() => {})
    return {
      ok: true,
      handled: true,
      taskId,
      workerStatus: phase.workerStatus,
      doneLine: phase.doneLine,
      awaitingOwner: phase.awaitingOwner,
      notified: sent.ok,
      notifyError: sent.error,
    }
  }

  private async finalizeGrokTurn(
    sessionID: string,
    attempt: number,
    input: { reply?: string; sessionError?: string },
    options?: { lost?: boolean },
  ): Promise<ToolResult> {
    const all = await loadAllStates(this.dataDir)
    const candidate = all.find((x) => x.state.tasks.some((t) => t.worker?.sessionID === sessionID && workerRuntimeOf(t.worker) === "grok-build-cli"))
    if (!candidate) return { ok: true, handled: false }
    const slug = candidate.slug
    const phase = await this.withProject(slug, async (state, store) => {
      const task = state.tasks.find((t) => t.worker?.sessionID === sessionID && workerRuntimeOf(t.worker) === "grok-build-cli")
      if (!task || !task.worker) return { done: true as const, result: { ok: true, handled: false } }
      const worker = task.worker
      const now = Date.now()
      if (worker.attempt !== attempt) return { done: true as const, result: { ok: true, handled: false, reason: "stale attempt" } }
      if (worker.status !== "starting" && worker.status !== "running" && worker.status !== "finishing") {
        return { done: true as const, result: { ok: true, handled: false, reason: `worker status is ${worker.status}` } }
      }
      if (options?.lost) {
        const shared = this.sharedGrok()
        const key = this.grokKey(sessionID)
        if (shared.clients.get(key)?.client.alive || shared.pendingTurns.get(key)?.attempt === attempt) {
          return { done: true as const, result: { ok: true, handled: false, reason: "Grok worker is running" } }
        }
        if (worker.runtimePid && worker.runtimePid !== process.pid && isProcessAlive(worker.runtimePid)) {
          return { done: true as const, result: { ok: true, handled: false, reason: "Grok worker is owned by another live runtime" } }
        }
      }
      if (worker.expectedCancel) {
        worker.status = "cancelled"
        worker.expectedCancel = false
        worker.pending = null
        worker.notifyPending = null
        worker.completedAt = now
        task.updatedAt = now
        await this.writeProjectDocs(store, state)
        return { done: true as const, result: { ok: true, handled: true, cancelled: true, taskId: task.id } }
      }
      if (state.archived || state.ownerStop) {
        worker.status = "stopped"
        worker.expectedCancel = false
        worker.pending = null
        worker.notifyPending = null
        worker.stoppedReason = state.archived ? "project archived" : "owner stop"
        task.updatedAt = now
        await this.writeProjectDocs(store, state)
        return { done: true as const, result: { ok: true, handled: true, suppressed: true, taskId: task.id } }
      }
      const reportFile = this.reportPath(store, task.id)
      const existingReport = await readText(reportFile)
      const doneLine = await this.tidyDoneFileArtifacts(task, worker, await this.readDoneFile(worker.doneFile))
      const reply = String(input.reply ?? "").trim()
      const sessionError = String(input.sessionError ?? "").trim()
      if (!doneLine && sessionError && isTransientSessionError(sessionError) && (worker.transientResumes ?? 0) < 1) {
        const plan = this.planAutoResume(task, worker, state, "transient", sessionError)
        await this.writeProjectDocs(store, state)
        return { done: true as const, result: { ok: true, handled: false, autoResume: plan, reason: "transient session error", taskId: task.id } }
      }
      worker.report = reply || worker.report || existingReport || (sessionError ? `Session error: ${sessionError}` : "")
      if (!existingReport && worker.report) {
        await writeFileEnsured(reportFile, worker.report.endsWith("\n") ? worker.report : worker.report + "\n")
      }
      recordWorkerCompletion(task, worker, doneLine, sessionError, now)
      task.mergeCheck = worker.status === "finished" && isCommitHashLine(doneLine) ? await this.completionMergeCheck(task) : undefined
      const quotaPlan = this.planRouteFallback(task, worker, state, doneLine, sessionError)
      if (quotaPlan) {
        worker.notifyPending = null
        task.updatedAt = now
        await this.writeProjectDocs(store, state)
        return { done: true as const, result: { ok: true, handled: false, quotaFallback: quotaPlan } }
      }
      const triage = worker.status === "stopped" && !doneLine ? await this.worktreeTriage(task) : ""
      const claimNextAt = now + 150_000
      worker.notifyPending = { attempts: 0, nextAt: claimNextAt }
      task.updatedAt = now
      await this.writeProjectDocs(store, state)
      return {
        done: false as const,
        taskId: task.id,
        workerStatus: worker.status,
        doneLine: doneLine ?? null,
        awaitingOwner: Boolean(task.awaitingOwner),
        text: workerWakeText(state, task, worker, doneLine, triage),
        description: "opencode-local-project worker result",
        claimNextAt,
        coordinatorSessionID: state.coordinatorSessionID ?? null,
        ownerSessionID: worker.ownerSessionID ?? null,
      }
    })
    if (phase.done) {
      const result = phase.result as any
      if (result?.autoResume) return this.executeAutoResume(slug, sessionID, result.autoResume)
      if (result?.quotaFallback) return this.executeRouteFallback(slug, result.quotaFallback)
      return phase.result
    }
    return this.deliverWorkerWake(slug, phase.taskId, sessionID, attempt, phase.claimNextAt, phase)
  }

  async retryPendingNotifications(): Promise<ToolResult> {
    const all = await loadAllStates(this.dataDir)
    let sent = 0
    let failed = 0
    for (const { slug } of all) {
      for (let iter = 0; iter < 10; iter++) {
        const claim = await this.withProject(slug, async (state, store) => {
          if (state.archived || state.ownerStop) return null
          const now = Date.now()
          const task = state.tasks.find((t) => {
            const w = t.worker
            return Boolean(
              w &&
                w.notifyPending &&
                w.status !== "starting" &&
                w.status !== "running" &&
                w.status !== "finishing" &&
                w.notifyPending.nextAt <= now,
            )
          })
          if (!task || !task.worker) return null
          const worker = task.worker
          const leaseNextAt = now + 150_000
          worker.notifyPending = { attempts: worker.notifyPending!.attempts, nextAt: leaseNextAt, ...(worker.notifyPending!.lastError ? { lastError: worker.notifyPending!.lastError } : {}) }
          await this.writeProjectDocs(store, state)
          const doneLine = worker.pending?.line || worker.handledLine || null
          return {
            taskId: task.id,
            sessionID: worker.sessionID,
            attempt: worker.attempt,
            leaseNextAt,
            text: workerWakeText(state, task, worker, doneLine),
            description: "opencode-local-project worker result",
            coordinatorSessionID: state.coordinatorSessionID ?? null,
            ownerSessionID: worker.ownerSessionID ?? null,
          }
        })
        if (!claim) break
        const result = await this.notifyCoordinator(
          { coordinatorSessionID: claim.coordinatorSessionID } as ProjectState,
          { worker: { ownerSessionID: claim.ownerSessionID } } as TaskRecord,
          claim.text,
          claim.description,
        )
        await this.withProject(slug, async (state, store) => {
          const task = state.tasks.find((t) => t.id === claim.taskId)
          const worker = task?.worker
          if (!worker || worker.sessionID !== claim.sessionID || worker.attempt !== claim.attempt) return
          if (!worker.notifyPending || worker.notifyPending.nextAt !== claim.leaseNextAt) return
          if (result.ok) {
            worker.notifyPending = null
            worker.lastNotifyError = undefined
          } else {
            const attempts = worker.notifyPending.attempts + 1
            const backoff = Math.min(10 * 60_000, 60_000 * attempts)
            worker.lastNotifyError = result.error
            worker.notifyPending = { attempts, nextAt: Date.now() + backoff, lastError: result.error }
          }
          await this.writeProjectDocs(store, state)
        }).catch(() => {})
        if (result.ok) sent++
        else {
          failed++
          break
        }
      }
    }
    return { ok: true, sent, failed }
  }

  async upcomingWatches(): Promise<{ slug: string; id: string; kind: string; dueAt: number }[]> {
    const all = await loadAllStates(this.dataDir)
    const out: { slug: string; id: string; kind: string; dueAt: number }[] = []
    for (const { slug, state } of all) {
      if (state.archived || state.ownerStop) continue
      for (const w of state.watches) {
        if (watchIsPaused(w)) continue
        if (w.retryAt !== null && w.retryAt !== undefined) {
          if (isPrWatch(w)) {
            const t = this.taskById(state, w.taskId)
            if (!w.active || watchIsEnded(w) || !t || t.status === "Done" || t.status === "Canceled") continue
          }
          // A pending wake carries a delivery lease: do not re-arm before it expires while a send is in flight.
          const pending = (w as any).pendingWake as { leaseUntil?: number | null } | null | undefined
          const due = pending ? Math.max(w.retryAt, pending.leaseUntil ?? 0) : w.retryAt
          out.push({ slug, id: w.id, kind: w.kind, dueAt: due })
          continue
        }
        if (watchIsEnded(w)) continue
        if (isPrWatch(w)) {
          if (!w.active) continue
          const t = this.taskById(state, w.taskId)
          if (!t || t.status === "Done" || t.status === "Canceled") continue
          if (w.nextDueAt !== null && w.nextDueAt !== undefined) out.push({ slug, id: w.id, kind: w.kind, dueAt: w.nextDueAt })
        } else if (isSubWatch(w)) {
          let due: number | null = w.nextDueAt
          if (w.expiresAt !== undefined && w.expiresAt !== null && (due === null || w.expiresAt < due)) due = w.expiresAt
          if (due !== null) out.push({ slug, id: w.id, kind: w.kind, dueAt: due })
        } else if (isReportWatch(w)) {
          if (w.at !== null && w.at !== undefined) out.push({ slug, id: w.id, kind: w.kind, dueAt: w.at })
        }
      }
    }
    return out
  }

  async fireTimer(slug: string, watchId: string, dueAt: number): Promise<ToolResult> {
    const RETRY_DELAY_MS = 60_000
    // Claim the tick and persist the exact wake text with a retry deadline before sending. If the process dies
    // or the state save fails after this claim, the next sweep re-delivers the same wake instead of losing it or
    // recomputing a different one.
    const claim = await this.withProject(slug, async (state, store) => {
      if (state.archived || state.ownerStop) return { kind: "skip" as const, skipped: state.archived ? "archived" : "owner stop" }
      const watch = state.watches.find((w) => w.id === watchId)
      if (!watch) return { kind: "skip" as const, skipped: "watch missing" }
      if (watchIsPaused(watch)) return { kind: "skip" as const, skipped: "not armed" }
      const now = Date.now()
      const retrying = Boolean(watch.pendingWake) && watch.retryAt !== null && watch.retryAt !== undefined
      if (retrying) {
        if (watch.retryAt !== dueAt) return { kind: "skip" as const, skipped: "stale timer" }
        if (isPrWatch(watch)) {
          const t = this.taskById(state, watch.taskId)
          if (!watch.active || watchIsEnded(watch) || !t || t.status === "Done" || t.status === "Canceled") {
            return { kind: "skip" as const, skipped: "pr watch closed" }
          }
        }
        const pending = watch.pendingWake!
        if (pending.leaseUntil && pending.leaseUntil > now) {
          return { kind: "skip" as const, skipped: "delivery in flight", nextDueAt: pending.leaseUntil }
        }
        const leaseUntil = now + 150_000
        watch.pendingWake = { ...pending, leaseUntil }
        watch.retryAt = leaseUntil
        await this.writeProjectDocs(store, state)
        return {
          kind: "send" as const,
          watchId: watch.id,
          watchKind: watch.kind,
          text: pending.text,
          description: pending.description,
          transition: pending.transition ?? "retry",
          retryAt: leaseUntil,
          coordinatorSessionID: state.coordinatorSessionID ?? null,
          ownerSessionID: isSubWatch(watch) ? watch.ownerSessionID ?? null : null,
          ownerSessionForTask: state.tasks.find((t) => t.worker?.sessionID && isPrWatch(watch) && t.id === watch.taskId)?.worker?.ownerSessionID ?? null,
        }
      }
      if (watchIsEnded(watch)) return { kind: "skip" as const, skipped: "not armed" }

      let text: string
      let description: string
      let transition: string
      let ownerSessionID: string | null = null
      let ownerSessionForTask: string | null = null

      if (isPrWatch(watch)) {
        if (!watch.active) return { kind: "skip" as const, skipped: "not armed" }
        const expected = watch.retryAt ?? watch.nextDueAt
        if (expected !== dueAt) return { kind: "skip" as const, skipped: "stale timer" }
        const task = this.taskById(state, watch.taskId)
        if (!task || task.status === "Done" || task.status === "Canceled") {
          watch.active = false
          watch.ended = true
          watch.retryAt = null
          watch.pendingWake = null
          await this.writeProjectDocs(store, state)
          return { kind: "skip" as const, skipped: "task closed" }
        }
        if (task.awaitingOwner) {
          watch.retryAt = null
          watch.pendingWake = null
          watch.nextDueAt = now + watch.intervalMs
          watch.lastTickAt = now
          await this.writeProjectDocs(store, state)
          return { kind: "skip" as const, skipped: "task waiting on owner", nextDueAt: watch.nextDueAt }
        }
        text = `opencode-local-project wake: PR keep-ready watch is due for task ${task.id} (PR #${watch.pr}). Call oc_lp_project({ "action": "attach", "slug": "${slug}", "wake": true }) then oc_lp_pr({ "action": "sync", "slug": "${slug}", "taskId": "${task.id}", "pr": ${watch.pr} }) and follow the skill.`
        description = "opencode-local-project watch"
        transition = "pr"
        watch.nextDueAt = now + watch.intervalMs
        watch.lastTickAt = now
        ownerSessionForTask = task.worker?.ownerSessionID ?? null
      } else if (isSubWatch(watch)) {
        const expiry = watch.expiresAt ?? null
        const normalDue = expiry !== null && (watch.nextDueAt === null || expiry < watch.nextDueAt) ? expiry : watch.nextDueAt
        const expected = watch.retryAt ?? normalDue
        if (expected !== dueAt) return { kind: "skip" as const, skipped: "stale timer" }
        // Decide expiry by which event this timer represents, not wall-clock now: a prompt due before
        // expiry must still fire once late (after server downtime or lock wait), then the expiry timer ends it.
        const expired = expiry !== null && dueAt >= expiry
        if (expired) {
          text = `opencode-local-project wake: subscription "${watch.name}" expired and ended. Tell the owner it ended; no workflow runs.`
          description = "opencode-local-project subscription ended"
          transition = "expired"
          watch.ended = true
          watch.nextDueAt = null
        } else if (watch.trigger.type === "at") {
          text = `opencode-local-project wake: subscription "${watch.name}" is due.\n\n${watch.prompt}`
          description = `opencode-local-project subscription: ${watch.name}`
          transition = "at"
          watch.ended = true
          watch.nextDueAt = null
          watch.lastFiredAt = now
        } else {
          text = `opencode-local-project wake: subscription "${watch.name}" is due.\n\n${watch.prompt}`
          description = `opencode-local-project subscription: ${watch.name}`
          transition = "recurring"
          watch.nextDueAt = nextDueFromTrigger(watch.trigger, watch.nextDueAt, now)
          watch.lastFiredAt = now
        }
        ownerSessionID = watch.ownerSessionID ?? null
      } else if (isReportWatch(watch)) {
        const expected = watch.retryAt ?? watch.at
        if (expected !== dueAt) return { kind: "skip" as const, skipped: "stale timer" }
        text = `opencode-local-project wake: the overnight report time is due. Give the owner the report, then call oc_lp_watch({ "action": "clear_report", "slug": "${slug}" }).`
        description = "opencode-local-project report"
        transition = "report"
        watch.ended = true
        state.overnight = state.overnight ?? { inEffect: true, planFile: null, reportDue: false }
        state.overnight.inEffect = true
        state.overnight.reportDue = true
      } else {
        return { kind: "skip" as const, skipped: "unsupported watch" }
      }

      const claimRetryAt = now + 150_000
      watch.pendingWake = { text, description, transition, leaseUntil: claimRetryAt }
      watch.retryAt = claimRetryAt
      watch.lastError = null
      await this.writeProjectDocs(store, state)
      return {
        kind: "send" as const,
        watchId: watch.id,
        watchKind: watch.kind,
        text,
        description,
        transition,
        retryAt: claimRetryAt,
        coordinatorSessionID: state.coordinatorSessionID ?? null,
        ownerSessionID,
        ownerSessionForTask,
      }
    })

    if (claim.kind === "skip") {
      const { kind: _kind, ...rest } = claim
      return { ok: true, ...rest }
    }

    const sent = await this.notifyCoordinator(
      { coordinatorSessionID: claim.coordinatorSessionID } as ProjectState,
      claim.ownerSessionForTask ? ({ worker: { ownerSessionID: claim.ownerSessionForTask } } as TaskRecord) : null,
      claim.text,
      claim.description,
      claim.ownerSessionID,
    )
    const finalized = await this.withProject(slug, async (state, store) => {
      const watch = state.watches.find((w) => w.id === claim.watchId)
      if (!watch || !watch.pendingWake || watch.retryAt !== claim.retryAt) {
        return { ok: true, fired: sent.ok, staleClaim: true, kind: claim.watchKind, watchId: claim.watchId, notified: sent.ok }
      }
      if (sent.ok) {
        watch.pendingWake = null
        watch.retryAt = null
        watch.lastError = null
        await this.writeProjectDocs(store, state)
        return { ok: true, fired: true, kind: claim.watchKind, watchId: claim.watchId, notified: true, transition: claim.transition }
      }
      watch.lastError = sent.error
      watch.pendingWake = { ...watch.pendingWake, leaseUntil: null }
      watch.retryAt = Date.now() + RETRY_DELAY_MS
      await this.writeProjectDocs(store, state)
      return {
        ok: true,
        fired: false,
        deliveryFailed: true,
        kind: claim.watchKind,
        watchId: claim.watchId,
        error: sent.error,
        retryAt: watch.retryAt,
        transition: claim.transition,
      }
    })
    return finalized
  }
}
