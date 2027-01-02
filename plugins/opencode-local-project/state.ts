import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { type NormalizedTrigger, triggerText } from "./schedule"
import { isGitCheckout, ensureExclude, gitToplevel } from "./gitops"
import {
  absPath,
  atomicWrite,
  dateString,
  ensureDir,
  exists,
  isDirectory,
  projectsRoot,
  readJson,
  readText,
  samePath,
  storeDirFor,
  timestampText,
  toPosix,
} from "./util"

export type TaskStatus = "Queued" | "In Progress" | "For Review" | "Done" | "Canceled"
export type TaskForm = "worktree" | "shared"
export type PauseReason = "owner" | "stop" | "archive"
export type WorkerRuntime = "opencode" | "grok-build-cli"

export interface WorkerPending {
  line: string
  report: string
  receivedAt: number
  reason?: string
}

export interface WorkerRecord {
  name: string
  sessionID: string
  ownerSessionID: string
  agent: string
  runtime?: WorkerRuntime
  model?: { providerID: string; id: string; variant?: string } | null
  runtimePid?: number
  runtimeInstance?: string
  attempt: number
  redirects: number
  status: "starting" | "running" | "finishing" | "paused" | "finished" | "stopped" | "cancelled" | "replaced"
  doneFile: string
  handledLine: string | null
  supersededLine: string | null
  pending: WorkerPending | null
  report?: string
  stoppedReason?: string
  expectedCancel?: boolean
  interruptingUntil?: number
  startedAt: number
  runningSince?: number
  finishingSince?: number
  completedAt?: number
  transientResumes?: number
  backgroundResumes?: number
  routeChain?: string[]
  routeIndex?: number
  lastNotifyError?: string
  notifyPending?: { attempts: number; nextAt: number; lastError?: string } | null
}

export interface PendingWake {
  text: string
  description: string
  transition?: string
  leaseUntil?: number | null
}

export interface PrRef {
  number?: number
  url?: string
  repo?: string
  baseRef?: string
  mergedAt?: number | null
}

export interface TaskRecord {
  id: string
  title: string
  goal?: string
  doneBar?: string
  constraints?: string
  status: TaskStatus
  form: TaskForm
  repo: string
  runtime?: WorkerRuntime | null
  checkout?: string | null
  branch?: string | null
  sharedBranch?: string | null
  worker?: WorkerRecord | null
  pr?: PrRef | null
  shipPr?: boolean
  doc?: string | null
  relocationRequeued?: boolean
  parentId?: string | null
  joins?: string[]
  tag?: string | null
  noDoneStops?: number
  awaitingOwner?: boolean
  ownerQuestion?: string | null
  archiveStopped?: boolean
  stoppedByOwner?: boolean
  untrackedFiles?: string[]
  mergeCheck?: { baseBranch: string; behind: number; conflict: boolean; conflictFiles?: string[] }
  autoStart?: boolean
  conflictHead?: string | null
  conflictRedirects?: number
  issueHead?: string | null
  issueTokens?: string[]
  issueRedirects?: number
  createdAt: number
  updatedAt: number
  cleanedAt?: number | null
  remainingBranches?: string[]
  holdBranch?: string | null
  checkoutBlocker?: string[] | null
  goalId?: string | null
  retargetPending?: boolean
  retargetBaseRef?: string | null
  retargetRemote?: string | null
  mergedAt?: number | null
  mergeCommit?: string | null
  mergeBaseBranch?: string | null
}

export interface PrWatch {
  id: string
  kind: "pr"
  taskId: string
  repo: string
  pr: number
  intervalMs: number
  intervalLabel: string
  nextDueAt: number
  paused?: PauseReason | null
  active: boolean
  ended?: boolean
  lastTickAt?: number | null
  lastError?: string | null
  retryAt?: number | null
  pendingWake?: PendingWake | null
  createdAt: number
}

export interface SubscriptionWatch {
  id: string
  kind: "subscription"
  name: string
  label: string
  taskId?: string | null
  pr?: number | null
  prompt: string
  trigger: NormalizedTrigger
  nextDueAt: number | null
  expiresAt?: number | null
  paused?: PauseReason | null
  ended?: boolean
  ownerSessionID?: string | null
  lastFiredAt?: number | null
  lastError?: string | null
  retryAt?: number | null
  pendingWake?: PendingWake | null
  createdAt: number
}

export interface ReportWatch {
  id: string
  kind: "report"
  at: number
  paused?: PauseReason | null
  ended?: boolean
  retryAt?: number | null
  lastError?: string | null
  pendingWake?: PendingWake | null
  createdAt: number
}

export type WatchRecord = PrWatch | SubscriptionWatch | ReportWatch

export interface WorkerRoute {
  days?: string | string[]
  start?: string
  end?: string
  tz?: string
  chain: string[]
}

export interface ProjectState {
  version: 1
  slug: string
  name: string
  prefix: string
  workspace: string
  completedJoins?: string[]
  extraWorkspaces: string[]
  archived: boolean
  ownerStop: boolean
  nextId: number
  nextWorker: number
  createdAt: string
  coordinatorSessionID?: string | null
  workerRuntime?: WorkerRuntime | null
  workerModel?: string | null
  workerModels?: Record<string, string>
  workerRouting?: WorkerRoute[]
  verifyCommand?: string | null
  knownFlakes?: string[]
  wakePreviewChars?: number
  goalPreamble?: string | null
  tasks: TaskRecord[]
  watches: WatchRecord[]
  decisions?: { at: number; text: string }[]
  overnight?: {
    inEffect: boolean
    planFile?: string | null
    reportDue?: boolean
  }
  pendingInitialCommit?: {
    repo: string
    files: string[]
    secrets?: string[]
    createdGitignore: boolean
  } | null
  pendingInitialCommits?: Record<string, { repo: string; files: string[]; secrets?: string[]; createdGitignore: boolean }>
  gitError?: string | null
  lastUpdate?: string
  updatedAt: number
}

export interface StorePaths {
  dir: string
  state: string
  project: string
  notes: string
  handoff: string
  preferences: string
  docs: string
  internal: string
  media: string
  archived: string
  lock: string
}

export function storePaths(dataDir: string, slug: string): StorePaths {
  const dir = storeDirFor(dataDir, slug)
  return {
    dir,
    state: path.join(dir, "state.json"),
    project: path.join(dir, "project.json"),
    notes: path.join(dir, "notes.md"),
    handoff: path.join(dir, "handoff.md"),
    preferences: path.join(dir, "preferences.md"),
    docs: path.join(dir, "docs"),
    internal: path.join(dir, "internal"),
    media: path.join(dir, "media"),
    archived: path.join(dir, "archived.md"),
    lock: path.join(dir, ".lock"),
  }
}

export function emptyState(input: {
  slug: string
  prefix: string
  workspace: string
  coordinatorSessionID?: string | null
  now?: number
}): ProjectState {
  const now = input.now ?? Date.now()
  return {
    version: 1,
    slug: input.slug,
    name: input.slug,
    prefix: input.prefix,
    workspace: absPath(input.workspace),
    extraWorkspaces: [],
    archived: false,
    ownerStop: false,
    nextId: 1,
    nextWorker: 1,
    createdAt: dateString(now),
    coordinatorSessionID: input.coordinatorSessionID ?? null,
    tasks: [],
    watches: [],
    decisions: [],
    overnight: { inEffect: false, planFile: null, reportDue: false },
    pendingInitialCommit: null,
    lastUpdate: `${dateString(now)} — store created.`,
    updatedAt: now,
  }
}

export async function loadState(storeDir: string): Promise<ProjectState | null> {
  const state = await readJson<ProjectState | null>(path.join(storeDir, "state.json"), null)
  if (!state || typeof state !== "object") return null
  state.tasks = Array.isArray(state.tasks) ? state.tasks : []
  state.watches = Array.isArray(state.watches) ? state.watches : []
  state.extraWorkspaces = Array.isArray(state.extraWorkspaces) ? state.extraWorkspaces : []
  state.decisions = Array.isArray(state.decisions) ? state.decisions : []
  if (!state.overnight) state.overnight = { inEffect: false, planFile: null, reportDue: false }
  const normRuntime = (v: any) => (v === "grok-cli" || v === "grok" ? "grok-build-cli" : v)
  if (state.workerRuntime) state.workerRuntime = normRuntime(state.workerRuntime)
  for (const task of state.tasks) {
    if (task.runtime) task.runtime = normRuntime(task.runtime)
    if (task.worker?.runtime) task.worker.runtime = normRuntime(task.worker.runtime)
    if (task.worker?.agent === "oc-local-project-worker") task.worker.agent = "opencode-local-project-worker"
  }
  return state
}

export async function listProjectSlugs(dataDir: string): Promise<string[]> {
  const root = projectsRoot(dataDir)
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true })
    const slugs: string[] = []
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "_user" || e.name.startsWith(".")) continue
      if (await exists(path.join(root, e.name, "state.json"))) slugs.push(e.name)
    }
    return slugs.sort()
  } catch {
    return []
  }
}

export async function loadAllStates(dataDir: string): Promise<{ slug: string; store: StorePaths; state: ProjectState }[]> {
  const slugs = await listProjectSlugs(dataDir)
  const out: { slug: string; store: StorePaths; state: ProjectState }[] = []
  for (const slug of slugs) {
    const store = storePaths(dataDir, slug)
    const state = await loadState(store.dir)
    if (state) out.push({ slug, store, state })
  }
  return out
}

export function taskBranchName(taskId: string): string {
  return `coord/${taskId}`
}

export function taskStatusBlocksWorker(status: TaskStatus): boolean {
  return status === "Done" || status === "Canceled"
}

export function taskIsActive(status: TaskStatus): boolean {
  return status === "Queued" || status === "In Progress" || status === "For Review"
}

function watchStateText(w: WatchRecord): string {
  if (w.kind === "subscription") {
    if (w.ended) return "ended"
    return w.paused ? `paused by ${w.paused === "owner" ? "owner" : w.paused === "stop" ? "owner stop" : "archive"}` : "active"
  }
  if (w.kind === "report") {
    if (w.ended) return "ended"
    return w.paused ? `paused by ${w.paused}` : "armed"
  }
  return w.paused ? `paused by ${w.paused}` : w.active ? "active" : "stopped"
}

export function renderNotes(state: ProjectState): string {
  const lines: string[] = []
  lines.push(`# ${state.name}`, "", `Workspace: \`${state.workspace}\``, "")
  if (state.archived) lines.push("> Archived.", "")
  if (state.ownerStop) lines.push("> Owner stop is in effect. Work resumes when the owner says continue.", "")

  const section = (title: string, tasks: TaskRecord[], format: (t: TaskRecord) => string) => {
    lines.push(`## ${title}`, "")
    if (tasks.length === 0) lines.push("_None._", "")
    else {
      for (const t of tasks) lines.push(format(t))
      lines.push("")
    }
  }

  const taskLine = (t: TaskRecord) => {
    const parts: string[] = [`- ${t.id} ${t.title}`]
    if (t.worker) parts.push(`worker: ${t.worker.name} \`${t.worker.sessionID}\``)
    if (t.runtime && t.runtime !== "opencode") parts.push(`runtime: ${t.runtime}`)
    parts.push(`form: ${t.form}`)
    if (t.checkout) parts.push(`checkout: \`${t.checkout}\``)
    if (t.pr?.number || t.pr?.url) {
      const label = t.pr.number ? `#${t.pr.number}` : "PR"
      parts.push(`pr: ${t.pr.url ? `[${label}](${t.pr.url})` : label}`)
    }
    if (t.doc) parts.push(`doc: ${t.doc}`)
    if (t.form === "shared") parts.push(`shared branch: ${t.sharedBranch ?? "—"}`)
    if (t.worker) parts.push(`attempt: ${t.worker.attempt}, redirects: ${t.worker.redirects}`)
    if (t.joins?.length) parts.push(`joins ${t.joins.join(" ")}`)
    if (t.archiveStopped) parts.push("— archive-stopped")
    if (t.awaitingOwner) parts.push("— waiting on owner")
    if (t.parentId) parts.push(`^ ${t.parentId}`)
    return parts.join(" — ")
  }

  section("For Review", state.tasks.filter((t) => t.status === "For Review"), taskLine)
  section("In Progress", state.tasks.filter((t) => t.status === "In Progress"), taskLine)
  section("Queued", state.tasks.filter((t) => t.status === "Queued"), taskLine)
  section("Done", state.tasks.filter((t) => t.status === "Done"), taskLine)
  section("Canceled", state.tasks.filter((t) => t.status === "Canceled"), taskLine)

  lines.push("## Watching", "")
  const watching: string[] = []
  for (const t of state.tasks) {
    if (t.status === "Done" || t.status === "Canceled") {
      const attached = state.watches.some((w) => w.taskId === t.id && !(w as any).ended)
      const branches = t.remainingBranches?.length ?? 0
      if (!attached && !t.checkout && branches === 0) continue
    }
    if (!t.worker && !state.watches.some((w) => w.taskId === t.id) && !(t.remainingBranches?.length)) continue
    const bits: string[] = [`task: ${t.id}`]
    if (t.repo) bits.push(`repo: ${t.repo}`)
    if (t.sharedBranch) bits.push(`shared branch: ${t.sharedBranch}`)
    bits.push(`form: ${t.form}`)
    if (t.worker) {
      bits.push(
        `attempt: ${t.worker.attempt}`,
        `redirects: ${t.worker.redirects}`,
        `worker owner: ${t.worker.ownerSessionID}`,
        `done file: ${t.worker.doneFile}`,
        `handled: ${t.worker.handledLine ?? "—"}`,
        `superseded: ${t.worker.supersededLine ?? "—"}`,
      )
    }
    if (t.holdBranch) bits.push(`hold branch: ${t.holdBranch}`)
    if (t.remainingBranches?.length) bits.push(`branches kept: ${t.remainingBranches.join(", ")}`)
    if (t.conflictHead) bits.push(`conflict head: ${t.conflictHead}`)
    if (t.conflictRedirects !== undefined) bits.push(`conflict redirects: ${t.conflictRedirects}`)
    if (t.issueHead) bits.push(`issue head: ${t.issueHead}`)
    if (t.issueTokens?.length) bits.push(`issue tokens: ${t.issueTokens.join(", ")}`)
    if (t.issueRedirects !== undefined) bits.push(`issue redirects: ${t.issueRedirects}`)
    watching.push(`- ${bits.join(" — ")}`)
  }
  for (const w of state.watches) {
    if (w.kind === "pr") {
      watching.push(
        `- pr watch ${w.id}: PR #${w.pr} for ${w.taskId} — ${w.intervalLabel} — next due ${timestampText(w.nextDueAt)} — ${watchStateText(w)}`,
      )
    } else if (w.kind === "subscription") {
      watching.push(
        `- subscription ${w.id}: ${w.name} — ${w.taskId ? `task ${w.taskId} — ` : ""}${triggerText(w.trigger)} — next due ${w.nextDueAt ? timestampText(w.nextDueAt) : "—"} — ${watchStateText(w)}${w.expiresAt ? ` — expires ${timestampText(w.expiresAt)}` : ""}`,
      )
    } else {
      watching.push(`- report ${w.id}: due ${timestampText(w.at)} — ${watchStateText(w)}`)
    }
  }
  if (watching.length === 0) watching.push("_None._")
  lines.push(...watching, "")

  lines.push("## Open Questions", "")
  const questions = state.tasks.filter((t) => t.awaitingOwner && t.ownerQuestion)
  const blockers = state.tasks.filter((t) => t.checkoutBlocker && t.checkoutBlocker.length > 0)
  if (questions.length === 0 && blockers.length === 0) lines.push("_None._")
  else {
    for (const t of questions) lines.push(`- ${t.id} owner question${t.worker ? ` (${t.worker.name})` : ""}: ${t.ownerQuestion}`)
    for (const t of blockers) lines.push(`- ${t.id} checkout blocker: ${t.checkoutBlocker!.join(", ")}`)
  }
  lines.push("", "## Decisions", "")
  if (!state.decisions || state.decisions.length === 0) lines.push("_None._")
  else for (const d of state.decisions) lines.push(`- ${dateString(d.at)}: ${d.text}`)
  lines.push("")
  return lines.join("\n")
}

export function renderHandoff(state: ProjectState): string {
  const lines: string[] = []
  lines.push(`# Handoff ? ${state.name}`, "")
  lines.push("The coordinator's structured state lives in `state.json`; this file is a readable summary generated by the `opencode-local-project` plugin. Follow `preferences.md`.")
  lines.push("", "## Who", "")
  lines.push(`- Store slug: \`${state.slug}\``, `- Id prefix: \`${state.prefix}\``, `- Workspace: \`${state.workspace}\``, `- Opened: \`${state.createdAt}\``)
  if (state.archived) lines.push("- Status: archived")
  if (state.ownerStop) lines.push("- Status: owner stop")
  if (state.overnight?.inEffect) lines.push("- overnight is in effect")
  lines.push("", "## Workers", "")
  const workers = state.tasks.filter((t) => t.worker && t.status !== "Done" && t.status !== "Canceled")
  if (workers.length === 0) lines.push("_None._")
  else {
    lines.push("| Worker | Session id | Task | Status | Attempt | Redirects |", "| --- | --- | --- | --- | --- | --- |")
    for (const t of workers) {
      const w = t.worker!
      lines.push(`| ${w.name} | \`${w.sessionID}\` | ${t.id} | ${w.status} | ${w.attempt} | ${w.redirects} |`)
    }
  }
  lines.push("", "## Waiting on the owner", "")
  const qs = state.tasks.filter((t) => t.awaitingOwner && t.ownerQuestion)
  if (qs.length === 0) lines.push("_None._")
  else for (const t of qs) lines.push(`- ${t.id}: ${t.ownerQuestion}`)
  lines.push("", "## Due watches", "")
  const watches = state.watches.filter((w) => !(w as any).ended)
  if (watches.length === 0) lines.push("_None._")
  else {
    for (const w of watches) {
      if (w.kind === "pr") lines.push(`- ${w.id}: PR #${w.pr} for ${w.taskId}; next due ${timestampText(w.nextDueAt)}; ${watchStateText(w)}`)
      else if (w.kind === "subscription") lines.push(`- ${w.id}: ${w.name}; next due ${w.nextDueAt ? timestampText(w.nextDueAt) : "—"}; ${watchStateText(w)}`)
      else lines.push(`- ${w.id}: report due ${timestampText(w.at)}; ${watchStateText(w)}`)
    }
  }
  lines.push("", "## Extra workspaces", "")
  if (state.extraWorkspaces.length === 0) lines.push("_None._")
  else for (const p of state.extraWorkspaces) lines.push(`- \`${p}\``)
  lines.push("", "## Last update", "", state.lastUpdate || `${state.createdAt} — store created.`, "")
  return lines.join("\n")
}

export function renderProjectJson(state: ProjectState): string {
  return (
    JSON.stringify(
      {
        name: state.name,
        slug: state.slug,
        prefix: state.prefix,
        workspace: state.workspace,
        extraWorkspaces: state.extraWorkspaces,
        archived: state.archived,
        ownerStop: state.ownerStop,
        nextId: state.nextId,
        nextWorker: state.nextWorker,
        created: state.createdAt,
        updatedAt: state.updatedAt,
      },
      null,
      2,
    ) + "\n"
  )
}

export async function saveState(storeDir: string, state: ProjectState): Promise<void> {
  const paths = storePathsFromDir(storeDir)
  await ensureDir(storeDir)
  state.updatedAt = Date.now()
  await atomicWrite(paths.state, JSON.stringify(state, null, 2) + "\n")
  await atomicWrite(paths.project, renderProjectJson(state))
  await atomicWrite(paths.notes, renderNotes(state))
  await atomicWrite(paths.handoff, renderHandoff(state))
}

function storePathsFromDir(dir: string): StorePaths {
  return {
    dir,
    state: path.join(dir, "state.json"),
    project: path.join(dir, "project.json"),
    notes: path.join(dir, "notes.md"),
    handoff: path.join(dir, "handoff.md"),
    preferences: path.join(dir, "preferences.md"),
    docs: path.join(dir, "docs"),
    internal: path.join(dir, "internal"),
    media: path.join(dir, "media"),
    archived: path.join(dir, "archived.md"),
    lock: path.join(dir, ".lock"),
  }
}

export function bindingPath(dir: string): string {
  return path.join(dir, ".opencode", "opencode-local-project.md")
}

export function legacyBindingPath(dir: string): string {
  return path.join(dir, ".opencode", "oc-local-project.md")
}

export function renderBinding(state: ProjectState, storeDir: string): string {
  const store = toPosix(storeDir)
  return `# Local project coordinator

This workspace is bound to the local project **${state.name}** (\`${state.slug}\`).

- Store: \`${store}\`
- Slug: \`${state.slug}\`

If your prompt says you are a worker or a subagent, follow that task or kickoff. Do not coordinate, and do not use the project tools.

Otherwise, load the \`opencode-local-project\` skill with the skill tool if it is not already loaded, then call \`oc_lp_project({ "action": "attach", "slug": "${state.slug}", "wake": false })\` at the start of the turn. When the message is a synthetic \`opencode-local-project wake\` notice, call it with \`"wake": true\`. Follow the returned state, the skill, and \`${store}/preferences.md\`.
`
}

export function bindingNamesStore(content: string, storeDir: string, slug: string): boolean {
  const parsed = bindingSlugFromContent(content)
  if (parsed.store) return samePath(parsed.store, storeDir)
  const backtickedPaths = [...content.matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1].trim())
    .filter((p) => /[\\/]local-projects[\\/][^\\/`]+[\\/]?$/i.test(p))
  if (backtickedPaths.length > 0) return backtickedPaths.some((p) => samePath(p, storeDir))
  if (parsed.slug) return parsed.slug.toLowerCase() === slug.toLowerCase()
  return false
}

export async function writeBinding(dirInput: string, storeDir: string, state: ProjectState): Promise<{ path: string; written: boolean; reason?: string }> {
  const dir = absPath(dirInput)
  const target = bindingPath(dir)
  if (samePath(dir, os.homedir())) return { path: target, written: false, reason: "workspace is the home directory" }
  if (!(await isDirectory(dir))) return { path: target, written: false, reason: "workspace directory does not exist" }
  const existing = await readText(target)
  if (existing !== null && !bindingNamesStore(existing, storeDir, state.slug)) {
    return { path: target, written: false, reason: "binding file names another store" }
  }
  const legacy = legacyBindingPath(dir)
  const legacyContent = await readText(legacy)
  if (existing === null && legacyContent !== null && !bindingNamesStore(legacyContent, storeDir, state.slug)) {
    return { path: target, written: false, reason: "legacy binding file names another store" }
  }
  const content = renderBinding(state, storeDir)
  if (existing !== content) {
    await ensureDir(path.dirname(target))
    await atomicWrite(target, content)
    if (await isGitCheckout(dir)) {
      const top = await gitToplevel(dir)
      if (top) await ensureExclude(top)
    }
  }
  if (legacyContent !== null && bindingNamesStore(legacyContent, storeDir, state.slug)) {
    await fsp.rm(legacy, { force: true }).catch(() => {})
  }
  return { path: target, written: true }
}

export async function writeAllBindings(storeDir: string, state: ProjectState): Promise<{ path: string; written: boolean; reason?: string }[]> {
  const out: { path: string; written: boolean; reason?: string }[] = []
  out.push(await writeBinding(state.workspace, storeDir, state))
  for (const extra of state.extraWorkspaces) {
    out.push(await writeBinding(extra, storeDir, state))
  }
  return out
}

export async function removeBindings(storeDir: string, state: ProjectState): Promise<string[]> {
  const removed: string[] = []
  const paths = [state.workspace, ...state.extraWorkspaces]
  for (const dir of paths) {
    if (samePath(dir, os.homedir())) continue
    for (const target of [bindingPath(absPath(dir)), legacyBindingPath(absPath(dir))]) {
      const content = await readText(target)
      if (content === null) continue
      if (!bindingNamesStore(content, storeDir, state.slug)) continue
      await fsp.rm(target, { force: true }).catch(() => {})
      removed.push(target)
    }
  }
  return removed
}

export function bindingSlugFromContent(content: string): { slug?: string; store?: string } {
  const slugMatch = /^\s*-\s*Slug:\s*`?([^`\s]+)`?/im.exec(content)
  const storeMatch = /^\s*-\s*Store:\s*`?([^`\n]+)`?/im.exec(content)
  return { slug: slugMatch?.[1]?.trim(), store: storeMatch?.[1]?.trim() }
}

export async function readBindingAt(dir: string): Promise<{ slug?: string; store?: string; content: string } | null> {
  const content = (await readText(bindingPath(dir))) ?? (await readText(legacyBindingPath(dir)))
  if (content === null) return null
  return { ...bindingSlugFromContent(content), content }
}

export function projectBrief(state: ProjectState): any {
  return {
    slug: state.slug,
    name: state.name,
    prefix: state.prefix,
    workspace: state.workspace,
    ...(state.extraWorkspaces.length ? { extraWorkspaces: state.extraWorkspaces } : {}),
    ...(state.workerRuntime && state.workerRuntime !== "opencode" ? { workerRuntime: state.workerRuntime } : {}),
    ...(state.workerModel ? { workerModel: state.workerModel } : {}),
    ...(state.workerModels && Object.keys(state.workerModels).length ? { workerModels: state.workerModels } : {}),
    ...(state.wakePreviewChars ? { wakePreviewChars: state.wakePreviewChars } : {}),
  }
}

export function taskBrief(task: TaskRecord, options: { includeNullBlocker?: boolean } = {}): any {
  const out: any = { id: task.id, title: task.title, status: task.status }
  if (task.goalId) out.goalId = task.goalId
  if (task.parentId) out.parentId = task.parentId
  if (task.tag) out.tag = task.tag
  if (task.runtime && task.runtime !== "opencode") out.runtime = task.runtime
  if (task.form !== "worktree") out.form = task.form
  if (task.checkout) out.checkout = task.checkout
  if (task.pr) out.pr = task.pr
  if (task.joins?.length) out.joins = task.joins
  if (task.doc) out.doc = task.doc
  if (task.awaitingOwner) out.awaitingOwner = true
  if (task.ownerQuestion) out.ownerQuestion = task.ownerQuestion
  if (task.checkoutBlocker?.length) out.checkoutBlocker = task.checkoutBlocker
  else if (options.includeNullBlocker) out.checkoutBlocker = null
  if (task.holdBranch) out.holdBranch = task.holdBranch
  if (task.archiveStopped) out.archiveStopped = true
  if (task.stoppedByOwner) out.stoppedByOwner = true
  if (task.untrackedFiles?.length) out.untrackedFiles = task.untrackedFiles.slice(0, 20)
  if (task.mergeCheck) out.mergeCheck = task.mergeCheck
  if (task.autoStart) out.autoStart = true
  if (task.retargetPending) out.retargetPending = true
  if (task.worker) {
    const w = task.worker
    out.worker = {
      name: w.name,
      ...(w.runtime && w.runtime !== "opencode" ? { runtime: w.runtime } : {}),
      status: w.status,
      attempt: w.attempt,
      redirects: w.redirects,
      ...(w.model ? { model: w.model } : {}),
      ...(w.stoppedReason ? { stoppedReason: w.stoppedReason } : {}),
      ...(w.pending ? { pending: true } : {}),
    }
  }
  return out
}

export function workerDisplay(w: WorkerRecord | null | undefined): any {
  if (!w) return null
  const pending = w.pending ? { line: w.pending.line, report: w.pending.report, ...(w.pending.reason ? { reason: w.pending.reason } : {}) } : null
  return {
    name: w.name,
    sessionID: w.sessionID,
    ...(w.ownerSessionID ? { ownerSessionID: w.ownerSessionID } : {}),
    ...(w.runtime && w.runtime !== "opencode" ? { runtime: w.runtime } : {}),
    ...(w.model ? { model: w.model } : {}),
    ...(w.routeChain?.length ? { route: { index: w.routeIndex ?? 0, chain: w.routeChain } } : {}),
    attempt: w.attempt,
    redirects: w.redirects,
    status: w.status,
    doneFile: w.doneFile,
    handledLine: w.handledLine ?? null,
    ...(w.supersededLine ? { supersededLine: w.supersededLine } : {}),
    pending,
    ...(w.report && !(pending && pending.report === w.report) ? { report: w.report } : {}),
    ...(w.stoppedReason ? { stoppedReason: w.stoppedReason } : {}),
    ...(w.expectedCancel ? { expectedCancel: true } : {}),
  }
}

export function taskDisplay(task: TaskRecord): any {
  const out: any = {
    id: task.id,
    title: task.title,
    status: task.status,
    form: task.form,
    repo: task.repo,
    awaitingOwner: Boolean(task.awaitingOwner),
    worker: workerDisplay(task.worker),
  }
  if (task.goal) out.goal = task.goal
  if (task.doneBar) out.doneBar = task.doneBar
  if (task.constraints) out.constraints = task.constraints
  if (task.runtime) out.runtime = task.runtime
  if (task.tag) out.tag = task.tag
  if (task.goalId) out.goalId = task.goalId
  if (task.parentId) out.parentId = task.parentId
  if (task.pr) out.pr = task.pr
  if (task.shipPr) out.shipPr = true
  if (task.joins?.length) out.joins = task.joins
  if (task.doc) out.doc = task.doc
  if (task.checkout) out.checkout = task.checkout
  if (task.branch) out.branch = task.branch
  if (task.sharedBranch) out.sharedBranch = task.sharedBranch
  if (task.ownerQuestion) out.ownerQuestion = task.ownerQuestion
  if (task.checkoutBlocker?.length) out.checkoutBlocker = task.checkoutBlocker
  if (task.holdBranch !== undefined) out.holdBranch = task.holdBranch
  if (task.archiveStopped) out.archiveStopped = true
  if (task.stoppedByOwner) out.stoppedByOwner = true
  if (task.untrackedFiles?.length) out.untrackedFiles = task.untrackedFiles.slice(0, 20)
  if (task.mergeCheck) out.mergeCheck = task.mergeCheck
  if (task.autoStart) out.autoStart = true
  if (task.retargetPending) out.retargetPending = true
  if (task.retargetBaseRef) out.retargetBaseRef = task.retargetBaseRef
  if (task.remainingBranches?.length) out.remainingBranches = task.remainingBranches
  if (task.mergedAt) out.mergedAt = task.mergedAt
  if (task.mergeCommit) out.mergeCommit = task.mergeCommit
  if (task.cleanedAt) out.cleanedAt = task.cleanedAt
  return out
}

export function projectSummary(state: ProjectState): any {
  return {
    slug: state.slug,
    name: state.name,
    prefix: state.prefix,
    workspace: state.workspace,
    ...(state.extraWorkspaces.length ? { extraWorkspaces: state.extraWorkspaces } : {}),
    archived: state.archived,
    ownerStop: state.ownerStop,
    ...(state.coordinatorSessionID ? { coordinatorSessionID: state.coordinatorSessionID } : {}),
    ...(state.workerRuntime && state.workerRuntime !== "opencode" ? { workerRuntime: state.workerRuntime } : {}),
    ...(state.workerModel ? { workerModel: state.workerModel } : {}),
    ...(state.workerModels && Object.keys(state.workerModels).length ? { workerModels: state.workerModels } : {}),
    ...(state.wakePreviewChars ? { wakePreviewChars: state.wakePreviewChars } : {}),
    inProgress: state.tasks.filter((t) => t.status === "In Progress").map((t) => ({ id: t.id, title: t.title, worker: t.worker?.name ?? null, status: t.worker?.status ?? null })),
    forReview: state.tasks.filter((t) => t.status === "For Review").map((t) => ({ id: t.id, title: t.title })),
    queued: state.tasks.filter((t) => t.status === "Queued").map((t) => ({ id: t.id, title: t.title })),
    awaitingOwner: state.tasks.filter((t) => t.awaitingOwner && t.ownerQuestion).map((t) => ({ id: t.id, question: t.ownerQuestion })),
    dueWatches: state.watches
      .filter((w) => !(w as any).ended && !(w as any).paused)
      .map((w) => ({
        id: w.id,
        kind: w.kind,
        taskId: (w as any).taskId ?? null,
        nextDueAt: w.kind === "report" ? w.at : (w as any).nextDueAt,
      })),
    ...(state.overnight && (state.overnight.inEffect || state.overnight.reportDue || state.overnight.planFile) ? { overnight: state.overnight } : {}),
  }
}
