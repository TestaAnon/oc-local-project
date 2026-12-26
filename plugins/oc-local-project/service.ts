import fsp from "node:fs/promises"
import path from "node:path"
import os from "node:os"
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
  bindingNamesStore,
  bindingPath,
  emptyState,
  listProjectSlugs,
  loadAllStates,
  loadState,
  projectSummary,
  readBindingAt,
  removeBindings,
  renderBinding,
  saveState,
  storePaths,
  taskBranchName,
  taskDisplay,
  taskIsActive,
  taskStatusBlocksWorker,
  writeAllBindings,
  writeBinding,
} from "./state"
import { buildKickoff, buildSteerPrompt, loadTemplate } from "./kickoff"
import { legacySummary, parseLegacyStore } from "./legacy"

export interface Caller {
  sessionID: string
  location: string
}

export interface ServiceConfig {
  dataDir: string
  templatesDir: string
}

type ToolResult = Record<string, any>

const BINDING_EXCLUDE_LINES = [".opencode/oc-local-project.md", ".opencode/worktrees/", ".opencode/local-project-done/"]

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
    if (input.mergedAt !== undefined) out.mergedAt = input.mergedAt
    return Object.keys(out).length > 0 ? out : null
  }
  return null
}

function pathInList(list: string[], p: string): boolean {
  return list.some((x) => samePath(x, p))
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

function workerIsActive(worker: WorkerRecord | null | undefined): boolean {
  return !!worker && (worker.status === "starting" || worker.status === "running")
}

function taskWorkerSummary(task: TaskRecord): any {
  const w = task.worker
  if (!w) return null
  return {
    name: w.name,
    sessionID: w.sessionID,
    ownerSessionID: w.ownerSessionID,
    agent: w.agent,
    attempt: w.attempt,
    redirects: w.redirects,
    status: w.status,
    doneFile: w.doneFile,
    handledLine: w.handledLine,
    supersededLine: w.supersededLine,
    pending: w.pending,
    report: w.report ?? null,
    stoppedReason: w.stoppedReason ?? null,
    expectedCancel: w.expectedCancel ?? false,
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

export class ProjectService {
  public readonly dataDir: string
  public readonly templatesDir: string

  constructor(
    public readonly ctx: any,
    config?: Partial<ServiceConfig>,
  ) {
    this.dataDir = absPath(config?.dataDir ?? defaultDataDir())
    this.templatesDir = absPath(config?.templatesDir ?? path.join(import.meta.dir, "templates"))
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
    const base = { sessionID, text, description }
    try {
      await this.ctx.session.synthetic({ ...base, delivery: "queue" })
      return { ok: true }
    } catch (firstErr: any) {
      try {
        await this.ctx.session.synthetic(base)
        return { ok: true }
      } catch (err: any) {
        return { ok: false, error: String(err?.message ?? firstErr?.message ?? err) }
      }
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
      const match = all.find((x) => x.slug === raw.toLowerCase() || x.slug === normalized || x.state.name.toLowerCase() === raw.toLowerCase())
      if (!match) {
        const existing = all.map((x) => x.slug).sort()
        throw new Error(`No local project matches '${raw}'. Existing projects: ${existing.length ? existing.join(", ") : "(none)"}.`)
      }
      const store = storePaths(this.dataDir, match.slug)
      const state = await loadState(store.dir)
      if (!state) throw new Error(`Project '${match.slug}' has no readable state.json.`)
      return { slug: match.slug, store, state }
    }
    const binding = await readBindingAt(caller.location)
    if (!binding) {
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
    const state = await this.withProject(slug, async (s) => s)
    return { state, store }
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

  private async readDoneFile(file: string): Promise<string | null> {
    const text = await readText(file)
    return firstLine(text)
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
      const m = /^W-(\d+)\b/.exec(requested.trim())
      if (m) state.nextWorker = Math.max(state.nextWorker, Number(m[1]) + 1)
      return requested.trim()
    }
    const n = state.nextWorker
    state.nextWorker = n + 1
    const words = task.title
      .replace(/[^A-Za-z0-9 ]+/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 4)
      .join(" ")
    return `W-${n} ${task.id} ${words || "task"}`.trim()
  }

  private async branchForTask(repo: string, taskId: string): Promise<string | null> {
    const list = await worktreeList(repo)
    const e = list.find((x) => x.branch === taskBranchName(taskId))
    return e ? e.path : null
  }

  private async releaseHoldBranchLocked(state: ProjectState, store: StorePaths, task: TaskRecord): Promise<{ released: boolean; message?: string }> {
    if (!task.holdBranch) return { released: false }
    const repo = task.repo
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
      const fetched = await fetchRef(repo, `pull/${startPr}/head`)
      if (!fetched.ok) return { ok: false, message: `fetching PR #${startPr} head failed: ${fetched.stderr || fetched.stdout || fetched.error}` }
      const sha = await resolveCommit(repo, "FETCH_HEAD")
      if (!sha) return { ok: false, message: `PR #${startPr} head did not resolve to a commit` }
      return { ok: true, start: sha }
    }
    return { ok: true, start: start || "HEAD" }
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

      const state = emptyState({ slug, prefix, workspace, coordinatorSessionID: caller.sessionID })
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
          createdAt: now,
          updatedAt: now,
        })
      }
      state.lastUpdate = `${date} — store created.`

      let gitIdentity: any = null
      let needsApproval = false
      if (args.initGit !== false) {
        const idRes = await ensureGitIdentity(workspace, slug, { gitName: args.gitName, gitEmail: args.gitEmail })
        gitIdentity = idRes
        if (!idRes.ok && idRes.needsApproval) {
          needsApproval = true
          state.pendingInitialCommit = {
            repo: workspace,
            files: idRes.files ?? [],
            secrets: idRes.secrets ?? [],
            createdGitignore: Boolean(idRes.createdGitignore),
          }
        } else if (!idRes.ok) {
          return { ok: false, error: idRes.message ?? "git identity check failed", repo: workspace }
        }
      }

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

      const approvalFiles = needsApproval ? state.pendingInitialCommit?.files ?? [] : []
      const approvalSecrets = needsApproval ? state.pendingInitialCommit?.secrets ?? [] : []
      const approvalGitignore = needsApproval ? Boolean(state.pendingInitialCommit?.createdGitignore) : false
      return {
        ok: true,
        project: projectSummary(state),
        store: toPosix(store.dir),
        tasks: state.tasks.map(taskDisplay),
        bindings,
        gitIdentity: gitIdentity
          ? {
              ok: gitIdentity.ok,
              identity: gitIdentity.identity ?? null,
              needsApproval,
              files: gitIdentity.files ?? [],
              secrets: [...new Set([...(gitIdentity.secrets ?? []), ...approvalSecrets])],
              createdGitignore: Boolean(gitIdentity.createdGitignore) || approvalGitignore,
              message: gitIdentity.message,
            }
          : null,
        needsInitialCommitApproval: needsApproval,
        ...(needsApproval ? { files: approvalFiles, secrets: approvalSecrets, createdGitignore: approvalGitignore } : {}),
      }
    })
  }

  private async attachProject(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    const wake = Boolean(args.wake)
    const result = await this.withProject(slug, async (state, store) => {
      if (!wake && state.coordinatorSessionID !== caller.sessionID) {
        state.coordinatorSessionID = caller.sessionID
        await this.writeProjectDocs(store, state)
      }
      let bindings: any[] = []
      if (!state.archived) bindings = await writeAllBindings(store.dir, state)
      const openTasks = state.tasks.filter((t) => t.status !== "Done" && t.status !== "Canceled")
      return {
        ok: true,
        wake,
        project: projectSummary(state),
        store: toPosix(store.dir),
        archived: state.archived,
        ownerStop: state.ownerStop,
        coordinatorSessionID: state.coordinatorSessionID ?? null,
        tasks: openTasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          form: t.form,
          repo: t.repo,
          checkout: t.checkout ?? null,
          worker: taskWorkerSummary(t),
          awaitingOwner: Boolean(t.awaitingOwner),
          ownerQuestion: t.ownerQuestion ?? null,
          archiveStopped: Boolean(t.archiveStopped),
          stoppedByOwner: Boolean(t.stoppedByOwner),
          pr: t.pr ?? null,
          joins: t.joins ?? [],
        })),
        forReview: state.tasks.filter((t) => t.status === "For Review").map((t) => t.id),
        queued: state.tasks.filter((t) => t.status === "Queued").map((t) => t.id),
        dueWatches: await this.armedWatches(state),
        pendingInitialCommit: state.pendingInitialCommit ?? null,
        bindings,
      }
    })
    return result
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
    return {
      ok: true,
      readOnly: true,
      project: projectSummary(state),
      store: toPosix(store.dir),
      archived: state.archived,
      ownerStop: state.ownerStop,
      coordinatorSessionID: state.coordinatorSessionID ?? null,
      tasks: openTasks.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        form: t.form,
        repo: t.repo,
        checkout: t.checkout ?? null,
        worker: taskWorkerSummary(t),
        awaitingOwner: Boolean(t.awaitingOwner),
        ownerQuestion: t.ownerQuestion ?? null,
        archiveStopped: Boolean(t.archiveStopped),
        stoppedByOwner: Boolean(t.stoppedByOwner),
        pr: t.pr ?? null,
        joins: t.joins ?? [],
      })),
      forReview: state.tasks.filter((t) => t.status === "For Review").map((t) => t.id),
      queued: state.tasks.filter((t) => t.status === "Queued").map((t) => t.id),
      dueWatches: await this.armedWatches(state),
      pendingInitialCommit: state.pendingInitialCommit ?? null,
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
      for (const e of entries) {
        if (!e.isDirectory() || e.name === "_user" || e.name.startsWith(".")) continue
        const dir = path.join(root, e.name)
        if (await exists(path.join(dir, "state.json"))) continue
        const project = await readJson<any>(path.join(dir, "project.json"), null)
        if (!project) continue
        const names = [e.name, normalizeSlug(String(project.slug ?? "")), normalizeSlug(String(project.name ?? ""))]
        if (names.includes(slug)) {
          legacyDir = dir
          break
        }
      }
      if (!legacyDir) {
        const state = storePaths(this.dataDir, slug)
        if (await exists(state.state)) return { ok: false, error: `Project '${slug}' already uses state.json; use attach instead of import.` }
        return { ok: false, error: `No legacy project store (project.json without state.json) was found for '${slug}'.` }
      }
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
      let bindings: any[] = []
      await withFileLock(path.join(finalDir, ".lock"), async () => {
        await saveState(finalDir, state)
        bindings = await writeAllBindings(finalDir, state)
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
    const toInterrupt: string[] = []
    const info = await this.withProject(slug, async (state, store) => {
      state.archived = true
      const keptOwnerQuestions: string[] = []
      const stoppedTasks: string[] = []
      for (const w of state.watches) {
        if (isSubWatch(w)) {
          if (!w.ended && !w.paused) {
            w.paused = "archive"
            w.retryAt = null
          }
        } else if (isPrWatch(w)) {
          if (!w.paused) {
            w.paused = "archive"
            w.retryAt = null
          }
        } else if (isReportWatch(w)) {
          if (!w.ended && !w.paused) {
            w.paused = "archive"
            w.retryAt = null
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
          task.archiveStopped = true
          stoppedTasks.push(task.id)
          if (worker.status === "running" || worker.status === "starting") {
            worker.expectedCancel = true
            if (worker.sessionID) toInterrupt.push(worker.sessionID)
          }
          worker.status = "stopped"
          continue
        }
        // ordinary running/stopped worker: clear its done file when it matches what was handled, then stop
        if (worker.sessionID) {
          worker.expectedCancel = true
          toInterrupt.push(worker.sessionID)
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
    for (const sid of toInterrupt) {
      try {
        await this.ctx.session.interrupt({ sessionID: sid })
        interrupted.push({ sessionID: sid, ok: true })
      } catch (err: any) {
        interrupted.push({ sessionID: sid, ok: false, error: String(err?.message ?? err) })
      }
    }
    const stateView = await this.currentState(slug)
    return { ...info, interrupted, project: projectSummary(stateView.state) }
  }

  private async unarchiveProject(caller: Caller, args: any): Promise<ToolResult> {
    const ref = await this.resolveProjectRef(args.slug, caller)
    const slug = ref.slug
    const resumedParents: { taskId: string; error?: string }[] = []
    const phase = await this.withProject(slug, async (state, store) => {
      state.archived = false
      const now = Date.now()
      const bindings = await writeAllBindings(store.dir, state)
      if (state.ownerStop) {
        for (const w of state.watches) {
          if (w.paused === "archive") w.paused = "stop"
        }
        await this.writeProjectDocs(store, state, `${dateString(now)} — unarchived; owner stop remains in effect.`)
        return { ownerStillStopped: true as const, bindings, resumeTasks: [] as string[] }
      }
      for (const w of state.watches) {
        if (w.paused === "archive") {
          w.paused = null
          ;(w as any).retryAt = null
          if (isSubWatch(w)) {
            w.nextDueAt = w.ended ? null : nextSlotAfter(w.trigger, w.nextDueAt, now)
          } else if (isPrWatch(w)) {
            w.nextDueAt = now + w.intervalMs
          } else if (isReportWatch(w) && w.at <= now) {
            w.at = now
          }
        }
      }
      const resumeTasks: string[] = []
      for (const t of state.tasks) {
        if (t.status === "In Progress" && t.archiveStopped && !t.awaitingOwner) resumeTasks.push(t.id)
      }
      await this.writeProjectDocs(store, state, `${dateString(now)} — unarchived.`)
      return { ownerStillStopped: false as const, bindings, resumeTasks }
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
    for (const taskId of phase.resumeTasks) {
      try {
        const res = await this.workerAction(caller, {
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
    const toInterrupt: string[] = []
    const info = await this.withProject(slug, async (state, store) => {
      state.ownerStop = true
      const now = Date.now()
      for (const w of state.watches) {
        if (watchIsEnded(w)) continue
        if (w.paused === "owner" || w.paused === "archive" || w.paused === "stop") continue
        w.paused = "stop"
        ;(w as any).retryAt = null
      }
      const stopped: string[] = []
      for (const task of state.tasks) {
        if (task.status !== "In Progress") continue
        if (task.awaitingOwner) continue
        task.stoppedByOwner = true
        const worker = task.worker
        if (worker) {
          if (worker.status === "running" || worker.status === "starting") {
            worker.expectedCancel = true
            if (worker.sessionID) toInterrupt.push(worker.sessionID)
          }
          worker.status = "stopped"
        }
        stopped.push(task.id)
      }
      await this.writeProjectDocs(store, state, `${dateString(now)} — owner stop.`)
      return { ok: true, ownerStop: true, stoppedTasks: stopped, pausedWatches: state.watches.filter((w) => w.paused === "stop").map((w) => w.id) }
    })
    const interrupted: { sessionID: string; ok: boolean; error?: string }[] = []
    for (const sid of toInterrupt) {
      try {
        await this.ctx.session.interrupt({ sessionID: sid })
        interrupted.push({ sessionID: sid, ok: true })
      } catch (err: any) {
        interrupted.push({ sessionID: sid, ok: false, error: String(err?.message ?? err) })
      }
    }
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
      const now = Date.now()
      for (const w of state.watches) {
        if (w.paused === "stop") {
          w.paused = null
          ;(w as any).retryAt = null
          if (isSubWatch(w)) w.nextDueAt = w.ended ? null : nextSlotAfter(w.trigger, w.nextDueAt, now)
          else if (isPrWatch(w)) w.nextDueAt = now + w.intervalMs
          else if (isReportWatch(w) && w.at <= now) w.at = now
        }
      }
      const resumeTasks: string[] = []
      for (const t of state.tasks) {
        if (t.status === "In Progress" && !t.awaitingOwner && (t.stoppedByOwner || t.archiveStopped)) {
          resumeTasks.push(t.id)
        }
      }
      if (!wasStopped && resumeTasks.length === 0) return { already: true, resumeTasks: [] as string[] }
      await this.writeProjectDocs(store, state, `${dateString(now)} — continued by owner.`)
      return { resumeTasks }
    })
    if ("error" in phase && phase.error) return { ok: false, error: phase.error }
    if ((phase as any).already) {
      const { state } = await this.currentState(slug)
      return { ok: true, alreadyRunning: true, project: projectSummary(state) }
    }
    for (const taskId of phase.resumeTasks) {
      try {
        const res = await this.workerAction(caller, {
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
    if (!(await isGitCheckout(repo))) return { ok: false, error: `${repo} is not a git checkout.` }
    const result = await this.withProject(ref.slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived." }
      const pathToAdd = absPath(repo)
      if (!samePath(pathToAdd, state.workspace) && !state.extraWorkspaces.some((p) => samePath(p, pathToAdd))) {
        const existing = await readText(bindingPath(pathToAdd))
        if (existing !== null && !bindingNamesStore(existing, store.dir, state.slug)) {
          return { ok: false, error: `${pathToAdd} already has a binding file for another project.` }
        }
        state.extraWorkspaces.push(pathToAdd)
      }
      const bindings = await writeAllBindings(store.dir, state)
      await this.writeProjectDocs(store, state)
      return { ok: true, extraWorkspaces: state.extraWorkspaces, bindings }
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
    if (action === "list") {
      const { state, store } = await this.currentState(slug)
      return { ok: true, project: projectSummary(state), tasks: state.tasks.map(taskDisplay), store: toPosix(store.dir) }
    }
    if (action === "get") {
      const { state } = await this.currentState(slug)
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
      let reportFile = await readText(this.reportPath(storePaths(this.dataDir, slug), task.id))
      return { ok: true, project: projectSummary(state), task: taskDisplay(task), reportFile: reportFile ?? null, worker: taskWorkerSummary(task) }
    }
    if (action === "create") return this.createTasks(caller, slug, args)
    if (action === "update") return this.updateTask(caller, slug, args)
    if (action === "set_status") return this.setTaskStatus(caller, slug, args)
    if (action === "answer") return this.answerTask(caller, slug, args)
    if (action === "add_decision") return this.addDecision(caller, slug, args)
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
          pr: normalizePr(data.pr),
          shipPr: Boolean(data.shipPr),
          parentId: data.parentId ?? null,
          joins: Array.isArray(data.joins) ? data.joins.map(String) : [],
          createdAt: now,
          updatedAt: now,
        }
        state.tasks.push(task)
        created.push(task)
      }
      if (created.length === 0) return { ok: false, error: "No task title was provided." }
      await this.writeProjectDocs(store, state)
      return { ok: true, created: created.map(taskDisplay), project: projectSummary(state) }
    })
  }

  private async updateTask(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    return this.withProject(slug, async (state, store) => {
      const task = this.taskById(state, String(args.taskId ?? ""))
      if (!task) return { ok: false, error: `Task '${args.taskId}' was not found.` }
      const patch = args.patch ?? args
      if (patch.title !== undefined && String(patch.title).trim()) task.title = String(patch.title).trim()
      if (patch.goal !== undefined) task.goal = textField(patch.goal)
      if (patch.doneBar !== undefined) task.doneBar = textField(patch.doneBar)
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
      if (typeof patch.shipPr === "boolean") task.shipPr = patch.shipPr
      if (patch.doc !== undefined) task.doc = textField(patch.doc)
      if (Array.isArray(patch.joins)) task.joins = patch.joins.map(String)
      if (patch.parentId !== undefined) task.parentId = patch.parentId ? String(patch.parentId) : null
      task.updatedAt = Date.now()
      await this.writeProjectDocs(store, state)
      return { ok: true, task: taskDisplay(task) }
    })
  }

  private async setTaskStatus(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const status = String(args.status ?? "")
    const allowed: TaskStatus[] = ["In Progress", "For Review", "Done", "Canceled"]
    if (!allowed.includes(status as TaskStatus)) return { ok: false, error: `Unsupported target status '${status}'.` }
    const toInterrupt: string[] = []
    const warnings: string[] = []
    const result = await this.withProject(slug, async (state, store) => {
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
        task.status = "For Review"
        if (task.worker) {
          if (task.worker.status !== "cancelled") task.worker.status = "finished"
          task.worker.pending = null
        }
        task.updatedAt = now
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} moved to For Review.`)
        return { ok: true, task: taskDisplay(task) }
      }
      if (status === "Done") {
        if (task.status === "Done") return { ok: true, already: true, task: taskDisplay(task) }
        if (task.status === "Queued") return { ok: false, error: `Task ${task.id} is Queued and has no work to accept.` }
        if (task.worker && (task.worker.status === "running" || task.worker.status === "starting")) {
          task.worker.expectedCancel = true
          toInterrupt.push(task.worker.sessionID)
        }
        if (task.worker) {
          if (task.worker.status === "running" || task.worker.status === "starting") task.worker.status = "cancelled"
          task.worker.pending = null
        }
        task.status = "Done"
        task.awaitingOwner = false
        task.ownerQuestion = null
        task.archiveStopped = false
        task.stoppedByOwner = false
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
          if (task.worker.status === "running" || task.worker.status === "starting") {
            task.worker.expectedCancel = true
            if (task.worker.sessionID) toInterrupt.push(task.worker.sessionID)
          }
          const cur = await this.readDoneFile(task.worker.doneFile)
          if (cur) await fsp.rm(task.worker.doneFile, { force: true }).catch(() => {})
          task.worker.supersededLine = cur ?? task.worker.supersededLine
          task.worker.handledLine = null
          task.worker.pending = null
          task.worker.status = "cancelled"
          task.worker.expectedCancel = false
        }
        task.status = "Canceled"
        task.awaitingOwner = false
        task.ownerQuestion = null
        task.archiveStopped = false
        task.stoppedByOwner = false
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
      for (const sid of toInterrupt) {
        try {
          await this.ctx.session.interrupt({ sessionID: sid })
        } catch {}
      }
    }
    if (warnings.length && result?.ok) result.warnings = warnings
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
    if (action === "result" || action === "get") {
      return this.taskAction(caller, { action: "get", slug, taskId: args?.taskId })
    }
    throw new Error(`Unknown worker action '${action}'.`)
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
      const repo = args.repo ? absPath(String(args.repo)) : task.repo || state.workspace
      if (!samePath(repo, state.workspace) && !state.extraWorkspaces.some((p) => samePath(p, repo))) {
        return { ok: false, error: `Repository ${repo} is not part of this project. Add it with oc_lp_project action add_workspace first.` }
      }
      if (!(await isGitCheckout(repo))) return { ok: false, error: `${repo} is not a git checkout.` }

      const nextGoal = args.goal !== undefined ? textField(args.goal) : task.goal ?? task.title
      const nextDoneBar = args.doneBar !== undefined ? textField(args.doneBar) : task.doneBar ?? ""
      const nextConstraints = args.constraints !== undefined ? textField(args.constraints) : task.constraints ?? ""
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
        requestedModel = this.parseModel(args.model)
        if (!requestedModel) return { ok: false, error: "model must be 'provider/model' or a model reference object." }
      }
      const agent = String(args.agent || "oc-local-project-worker")

      // Git identity and initial commit precondition. This may touch git config/exclude, so only run for a valid task.
      const idRes = await ensureGitIdentity(repo, slug, { gitName: args.gitName, gitEmail: args.gitEmail })
      if (!idRes.ok) {
        if (idRes.needsApproval) {
          const pending = state.pendingInitialCommit
          if (args.approveInitialCommit && pending && samePath(pending.repo, repo)) {
            const approved = await approveInitialCommit(repo, pending.files, pending.createdGitignore)
            if (!approved.ok) return { ok: false, code: "initial_commit_failed", error: approved.message, repo }
            state.pendingInitialCommit = null
          } else {
            const secretList = [...new Set([...(pending?.secrets ?? []), ...(idRes.secrets ?? [])])]
            const fileList = idRes.files ?? []
            state.pendingInitialCommit = {
              repo,
              files: fileList,
              secrets: secretList,
              createdGitignore: Boolean(idRes.createdGitignore) || Boolean(pending?.createdGitignore),
            }
            await this.writeProjectDocs(store, state)
            return {
              ok: false,
              code: "needs_initial_commit_approval",
              error: idRes.message,
              repo,
              files: fileList,
              secrets: secretList,
              createdGitignore: Boolean(idRes.createdGitignore) || Boolean(pending?.createdGitignore),
              identity: idRes.identity ?? null,
            }
          }
        } else {
          return { ok: false, code: "git_identity_failed", error: idRes.message ?? "git identity check failed", repo }
        }
      } else if (state.pendingInitialCommit && samePath(state.pendingInitialCommit.repo, repo)) {
        state.pendingInitialCommit = null
      }

      const startInfo = await this.prepareWorktreeStart(repo, args.startPr !== undefined ? Number(args.startPr) : undefined, args.start)
      if (!startInfo.ok) return { ok: false, code: "start_failed", error: startInfo.message }
      const sharedBranch = await currentBranch(repo)
      let checkout = repo
      let branch: string | null = sharedBranch
      if (form === "worktree") {
        const prep = await prepareWorktree(repo, task.id, startInfo.start)
        if (!prep.ok) return { ok: false, code: prep.code ?? "worktree_failed", error: prep.message ?? "could not prepare worktree", repo }
        checkout = prep.path!
        branch = prep.branch!
      }

      // Apply requested task updates only after validation and repo preconditions succeed.
      task.goal = nextGoal
      task.doneBar = nextDoneBar
      task.constraints = nextConstraints
      task.shipPr = nextShipPr
      task.pr = nextPr
      task.form = form
      task.repo = repo
      task.checkout = checkout
      task.branch = branch
      task.sharedBranch = sharedBranch
      task.updatedAt = Date.now()

      const doneFile = this.doneFilePath(state.workspace, task.id)
      await ensureDir(path.dirname(doneFile))
      const oldWorker = task.worker
      const prevToken = opts.token ?? oldWorker?.attempt ?? null
      const previousStatus = task.status
      const workerName = opts.workerName ?? this.nextWorkerName(state, task, args.workerName)
      const snapshot = JSON.parse(JSON.stringify(state)) as ProjectState

      const archive = await this.archiveReport(store, task.id, oldWorker?.attempt ?? prevToken)
      const token = opts.token ?? (await this.allocateToken(store, task.id, prevToken))

      // Use an explicit model when given; otherwise the worker agent's configured model, then the coordinator session's model.
      let effectiveModel = requestedModel
      if (!effectiveModel) {
        try {
          const agentList: any = await this.ctx.agent?.list?.()
          const list = Array.isArray(agentList) ? agentList : agentList?.data
          const info = Array.isArray(list) ? list.find((a: any) => a && (a.id === agent || a.name === agent)) : null
          if (info?.model) effectiveModel = info.model
        } catch {}
      }
      if (!effectiveModel) {
        try {
          const callerInfo = await this.ctx.session.get({ sessionID: caller.sessionID })
          if (callerInfo?.model) effectiveModel = callerInfo.model
        } catch {}
      }

      let child: any = null
      try {
        child = await this.ctx.session.create({
          location: { directory: repo },
          agent,
          title: workerName,
          ...(effectiveModel ? { model: effectiveModel } : {}),
        })
        if (!child?.id) throw new Error("session.create returned no session id")
      } catch (err: any) {
        await this.restoreReport(archive)
        await this.writeProjectDocs(store, snapshot)
        return { ok: false, code: "spawn_failed", error: `could not create worker session: ${String(err?.message ?? err)}` }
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
        try {
          await this.ctx.session.remove?.({ sessionID: child.id })
        } catch {}
        await this.restoreReport(archive)
        await this.writeProjectDocs(store, snapshot)
        return { ok: false, code: "spawn_failed", error: `could not build kickoff: ${String(err?.message ?? err)}` }
      }

      const worker: WorkerRecord = {
        name: workerName,
        sessionID: child.id,
        ownerSessionID: caller.sessionID,
        agent,
        model: effectiveModel ?? null,
        attempt: token,
        redirects: opts.replacement ? 0 : oldWorker?.redirects ?? 0,
        status: "starting",
        doneFile,
        handledLine: null,
        supersededLine: archive.moved ? oldWorker?.handledLine ?? oldWorker?.pending?.line ?? null : null,
        pending: null,
        startedAt: Date.now(),
      }
      task.worker = worker
      task.status = "In Progress"
      task.awaitingOwner = false
      task.ownerQuestion = null
      task.archiveStopped = false
      task.stoppedByOwner = false
      await this.writeProjectDocs(store, state, `${dateString()} — ${task.id} worker ${workerName} started.`)

      try {
        await this.ctx.session.prompt({ sessionID: child.id, text: kickoff, delivery: "steer" })
      } catch (err: any) {
        try {
          await this.ctx.session.remove?.({ sessionID: child.id })
        } catch {}
        await this.restoreReport(archive)
        await this.writeProjectDocs(store, snapshot)
        return { ok: false, code: "spawn_failed", error: `could not start worker: ${String(err?.message ?? err)}` }
      }
      worker.status = "running"
      task.updatedAt = Date.now()
      await this.writeProjectDocs(store, state, `${dateString()} — ${task.id} worker ${workerName} running.`)
      return {
        ok: true,
        taskId: task.id,
        worker: taskWorkerSummary(task),
        checkout,
        branch,
        form,
        attempt: token,
        workerName,
        previousStatus,
        replaced: opts.replacement,
        gitIdentity: idRes.identity ?? null,
        secretsLeftUntracked: idRes.secrets ?? [],
      }
    })
  }

  private parseModel(input: any): { providerID: string; id: string; variant?: string } | null {
    if (!input) return null
    if (typeof input === "object" && input.providerID && input.id) return input
    if (typeof input === "string" && input.includes("/")) {
      const [providerID, ...rest] = input.split("/")
      const id = rest.join("/")
      if (providerID && id) return { providerID, id }
    }
    return null
  }

  private async steerWorker(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const taskId = String(args.taskId ?? "")
    const kind = ["corrective", "resume", "answer"].includes(String(args.kind)) ? String(args.kind) : "corrective"
    const message = String(args.message ?? "").trim()
    if (!message) return { ok: false, error: "message is required for a steer." }
    const forceReplace = Boolean(args.replace)

    const decision = await this.withProject(slug, async (state, store) => {
      if (state.archived) return { ok: false, error: "The project is archived. Unarchive it before steering a worker." }
      if (state.ownerStop) return { ok: false, error: "The project is stopped. Continue it before steering a worker." }
      const task = this.taskById(state, taskId)
      if (!task) return { ok: false, error: `Task '${taskId}' was not found.` }
      if (task.status === "Done" || task.status === "Canceled") {
        return { ok: false, error: `Task ${task.id} is ${task.status} and cannot be steered.` }
      }
      if (!task.worker) return { ok: false, error: `Task ${task.id} has no worker to steer.` }
      if (task.awaitingOwner && kind !== "answer") {
        return { ok: false, error: `Task ${task.id} is waiting on the owner; answer it instead of steering.` }
      }
      let modelOverride: { providerID: string; id: string; variant?: string } | null = null
      if (args.model !== undefined && args.model !== null && args.model !== "") {
        modelOverride = this.parseModel(args.model)
        if (!modelOverride) return { ok: false, error: "model must be 'provider/model' or a model reference object." }
      }
      const worker = task.worker
      const shouldReplace = forceReplace || (kind === "corrective" && worker.redirects >= 2)
      const prevToken = worker.attempt
      const token = await this.allocateToken(store, task.id, prevToken)
      const oldHandled = worker.handledLine ?? worker.pending?.line ?? null
      const snapshot = JSON.parse(JSON.stringify(state)) as ProjectState
      const now = Date.now()
      const nextRedirects = kind === "corrective" ? (shouldReplace ? 0 : worker.redirects + 1) : shouldReplace ? 0 : worker.redirects
      const workerName = shouldReplace ? this.nextWorkerName(state, task, args.workerName) : worker.name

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
          await this.ctx.session.interrupt({ sessionID: worker.sessionID })
        } catch {}
        const checkout = task.checkout || task.repo
        const doneFile = this.doneFilePath(state.workspace, task.id)
        const replacementModel = modelOverride ?? worker.model ?? null
        let child: any = null
        try {
          child = await this.ctx.session.create({
            location: { directory: task.repo },
            agent: worker.agent,
            title: workerName,
            ...(replacementModel ? { model: replacementModel } : {}),
          })
          if (!child?.id) throw new Error("session.create returned no session id")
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
          sessionID: child.id,
          ownerSessionID: caller.sessionID,
          agent: worker.agent,
          model: replacementModel,
          attempt: token,
          redirects: 0,
          status: "starting",
          doneFile,
          handledLine: null,
          supersededLine: oldHandled ?? worker.supersededLine ?? null,
          pending: null,
          startedAt: now,
        }
        if (kind === "answer") {
          task.awaitingOwner = false
          task.ownerQuestion = null
          state.decisions = state.decisions ?? []
          state.decisions.push({ at: now, text: `${task.id}: ${message}` })
        }
        task.worker = newWorker
        task.status = "In Progress"
        task.archiveStopped = false
        task.stoppedByOwner = false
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
            followUp: message,
          })
        } catch (err: any) {
          try {
            await this.ctx.session.remove?.({ sessionID: child.id })
          } catch {}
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
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} worker replaced by ${workerName}.`)
        try {
          await this.ctx.session.prompt({ sessionID: child.id, text: kickoff, delivery: "steer" })
        } catch (err: any) {
          try {
            await this.ctx.session.remove?.({ sessionID: child.id })
          } catch {}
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
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} replacement ${workerName} running.`)
        // Supersede the old done file only after the replacement is accepted.
        const oldWorkerRecord = snapshot.tasks.find((t) => t.id === task.id)?.worker
        if (oldWorkerRecord) {
          const scratch = { ...oldWorkerRecord, doneFile } as WorkerRecord
          await this.supersedeDoneFile(scratch, oldHandled)
          newWorker.handledLine = scratch.handledLine
          newWorker.pending = null
          if (scratch.supersededLine) newWorker.supersededLine = scratch.supersededLine
        }
        await this.writeProjectDocs(store, state)
        return {
          ok: true,
          replaced: true,
          taskId: task.id,
          worker: taskWorkerSummary(task),
          task: taskDisplay(task),
          checkout: task.checkout ?? task.repo,
          token,
          redirects: 0,
          kind,
          message,
          model: replacementModel,
        }
      }

      // Normal steer of the existing worker session. Archive the old report first so an archive failure
      // can be reported without having already delivered the prompt.
      const checkout = task.checkout || task.repo
      const doneFile = this.doneFilePath(state.workspace, task.id)
      const prompt = buildSteerPrompt({ task, workerName, token, checkout, doneFile, message })
      let archived: { moved: boolean; from: string; to: string }
      try {
        archived = await this.archiveReport(store, task.id, prevToken)
      } catch (err: any) {
        return { ok: false, error: `steer failed before delivery: could not archive old report: ${String(err?.message ?? err)}` }
      }
      try {
        await this.ctx.session.prompt({ sessionID: worker.sessionID, text: prompt, delivery: "steer" })
      } catch (err: any) {
        await this.restoreReport(archived)
        if (kind !== "corrective") {
          // Unreachable worker on a resume/answer: fall back to a fresh worker.
          return { fallbackReplace: true, reason: String(err?.message ?? err) }
        }
        return { ok: false, error: `steer failed: ${String(err?.message ?? err)}` }
      }
      try {
        const scratch = { ...worker } as WorkerRecord
        const sup = await this.supersedeDoneFile(scratch, oldHandled)
        worker.handledLine = scratch.handledLine
        worker.supersededLine = scratch.supersededLine
        worker.pending = null
        worker.attempt = token
        worker.redirects = nextRedirects
        worker.status = "running"
        worker.completedAt = undefined
        worker.stoppedReason = undefined
        worker.report = undefined
        worker.expectedCancel = false
        if (kind === "answer") {
          task.awaitingOwner = false
          task.ownerQuestion = null
          state.decisions = state.decisions ?? []
          state.decisions.push({ at: now, text: `${task.id}: ${message}` })
        }
        task.status = "In Progress"
        task.archiveStopped = false
        task.stoppedByOwner = false
        task.updatedAt = now
        await this.writeProjectDocs(store, state, `${dateString(now)} — ${task.id} steered (attempt ${token}, redirects ${nextRedirects}).`)
        return {
          ok: true,
          replaced: false,
          taskId: task.id,
          worker: taskWorkerSummary(task),
          task: taskDisplay(task),
          checkout: task.checkout ?? task.repo,
          token,
          redirects: nextRedirects,
          kind,
          message,
          supersededDeleted: sup.deleted,
          supersededLine: sup.line,
          reportArchived: archived.moved,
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
      return this.steerWorker(caller, slug, { ...args, replace: true })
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
        existing.nextDueAt = now + ms
        existing.paused = null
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
      const by = ["owner", "stop", "archive"].includes(String(args.by)) ? (String(args.by) as PauseReason) : "owner"
      w.paused = by
      ;(w as any).retryAt = null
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
      const now = Date.now()
      state.watches = state.watches.filter((w) => !isReportWatch(w))
      const at = this.parseTimeArg(args.at, now)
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
    if (action === "merge") return this.mergePr(caller, ref.slug, args ?? {})
    throw new Error(`Unknown PR action '${action}'.`)
  }

  private async ghPrView(repo: string, number: number): Promise<{ ok: true; data: any } | { ok: false; error: string }> {
    const r = await gh(repo, [
      "pr",
      "view",
      String(number),
      "--json",
      "state,baseRefName,headRefOid,headRefName,isDraft,author,url,number",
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
      const r = await gh(repo, ["pr", "checks", String(number), "--json", "bucket,state,name,workflow,link"])
      const text = r.stdout.trim()
      const combined = `${r.stderr}\n${r.stdout}`
      if (text.startsWith("[")) {
        try {
          const checks = JSON.parse(text)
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
      if (!r.ok) return { ok: false, error: `gh pr checks ${number} failed: ${combined.trim()}` }
      return { ok: false, error: `gh pr checks ${number} returned non-JSON output: ${(text || combined).trim().slice(0, 300)}` }
    }
    return { ok: true, checks: [], noChecksReported: true }
  }

  private async baseFailingJobs(
    repo: string,
    baseRef: string,
    baseSha: string,
    workflows: string[],
  ): Promise<{ ok: boolean; keys: Set<string>; names: string[]; error?: string }> {
    const keys = new Set<string>()
    const names: string[] = []
    let firstError: string | undefined
    const uniqueWorkflows = [...new Set(workflows.map((w) => w.trim()).filter(Boolean))]
    for (const workflow of uniqueWorkflows) {
      try {
        const list = await gh(repo, [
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
          "--limit",
          "10",
          "--json",
          "databaseId,status,conclusion,headSha,workflowName,createdAt",
        ])
        if (!list.ok) {
          firstError = firstError ?? `gh run list for workflow '${workflow}' failed: ${(list.stderr || list.stdout || list.error || "").trim()}`
          continue
        }
        let runs: any[]
        try {
          runs = JSON.parse(list.stdout.trim() || "[]")
        } catch {
          firstError = firstError ?? `gh run list for workflow '${workflow}' returned non-JSON output`
          continue
        }
        if (!Array.isArray(runs)) continue
        const run = runs.find(
          (r) =>
            String(r?.headSha ?? "").toLowerCase() === baseSha.toLowerCase() &&
            String(r?.status ?? "").toLowerCase() === "completed" &&
            String(r?.conclusion ?? "").toLowerCase() !== "cancelled",
        )
        if (!run?.databaseId) continue
        const view = await gh(repo, ["run", "view", String(run.databaseId), "--json", "jobs"])
        if (!view.ok) {
          firstError = firstError ?? `gh run view ${run.databaseId} failed: ${(view.stderr || view.stdout || view.error || "").trim()}`
          continue
        }
        let data: any
        try {
          data = JSON.parse(view.stdout.trim() || "{}")
        } catch {
          firstError = firstError ?? `gh run view ${run.databaseId} returned non-JSON output`
          continue
        }
        const jobs: any[] = Array.isArray(data.jobs) ? data.jobs : []
        const failedConclusions = new Set(["failure", "timed_out", "action_required", "startup_failure"])
        for (const job of jobs) {
          if (!failedConclusions.has(String(job?.conclusion ?? "").toLowerCase())) continue
          const jobName = String(job?.name ?? "").trim()
          if (!jobName) continue
          keys.add(`${workflow.toLowerCase()}::${jobName.toLowerCase()}`)
          names.push(jobName)
        }
      } catch (err: any) {
        firstError = firstError ?? String(err?.message ?? err)
      }
    }
    return { ok: !firstError, keys, names: [...new Set(names)], ...(firstError ? { error: firstError } : {}) }
  }

  private async unresolvedThreads(
    repo: string,
    owner: string,
    name: string,
    number: number,
  ): Promise<{ ok: true; author: string; unresolved: { id: string; replied: boolean; commentCount: number; token: string }[] } | { ok: false; error: string }> {
    const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){ repository(owner:$owner,name:$name){ pullRequest(number:$number){ author{login} reviewThreads(first:100,after:$cursor){ pageInfo{hasNextPage endCursor} nodes{ id isResolved comments(first:100){ pageInfo{hasNextPage endCursor} nodes{ id author{login} } } } } } } }`
    const threads: any[] = []
    let author = ""
    let cursor: string | null = null
    let guard = 0
    while (guard++ < 100) {
      const args = ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]
      if (cursor) args.push("-f", `cursor=${cursor}`)
      const r = await run("gh", args, { cwd: repo, timeoutMs: 90000 })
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
      const rt = pr.reviewThreads
      for (const node of rt?.nodes ?? []) {
        if (!node) continue
        threads.push(node)
      }
      if (rt?.pageInfo?.hasNextPage && rt?.pageInfo?.endCursor) cursor = String(rt.pageInfo.endCursor)
      else break
    }
    const unresolved: { id: string; replied: boolean; commentCount: number; token: string }[] = []
    const lowerAuthor = author.toLowerCase()
    for (const thread of threads) {
      if (!thread || thread.isResolved) continue
      const id = String(thread.id ?? "")
      const comments: any[] = Array.isArray(thread.comments?.nodes) ? thread.comments.nodes.slice() : []
      let pageInfo = thread.comments?.pageInfo
      let cguard = 0
      while (pageInfo?.hasNextPage && pageInfo?.endCursor && cguard++ < 100) {
        const tq = `query($threadId:ID!,$cursor:String){ node(id:$threadId){ ... on PullRequestReviewThread { comments(first:100,after:$cursor){ pageInfo{hasNextPage endCursor} nodes{ id author{login} } } } } }`
        const r = await run(
          "gh",
          ["api", "graphql", "-f", `query=${tq}`, "-f", `threadId=${id}`, "-f", `cursor=${String(pageInfo.endCursor)}`],
          { cwd: repo, timeoutMs: 90000 },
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
      let lastAuthorIndex = -1
      let lastNonAuthorIndex = -1
      for (let i = 0; i < comments.length; i++) {
        const login = String(comments[i]?.author?.login ?? "").toLowerCase()
        if (lowerAuthor && login === lowerAuthor) lastAuthorIndex = i
        else lastNonAuthorIndex = i
      }
      const replied = Boolean(lowerAuthor) && lastAuthorIndex > lastNonAuthorIndex
      const lastCommentId = String(comments[comments.length - 1]?.id ?? "0")
      unresolved.push({
        id,
        replied,
        commentCount: comments.length,
        token: `thread:${id}:${lastCommentId || "0"}`,
      })
    }
    return { ok: true, author, unresolved }
  }

  private ciSummary(checks: any[]): {
    passing: string[]
    failing: string[]
    pending: string[]
    skipping: string[]
    failingItems: { name: string; workflow: string }[]
    all: any[]
  } {
    const passing: string[] = []
    const failing: string[] = []
    const pending: string[] = []
    const skipping: string[] = []
    const failingItems: { name: string; workflow: string }[] = []
    for (const c of checks) {
      const name = String(c?.name ?? c?.workflow ?? "check").trim() || "check"
      const workflow = String(c?.workflow ?? "").trim()
      const bucket = String(c?.bucket ?? "").toLowerCase()
      const state = String(c?.state ?? "").toUpperCase()
      if (bucket === "fail" || bucket === "cancel" || ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(state)) {
        failing.push(name)
        failingItems.push({ name, workflow })
      } else if (bucket === "pending" || ["PENDING", "IN_PROGRESS", "QUEUED", "EXPECTED", "WAITING", "REQUESTED"].includes(state)) pending.push(name)
      else if (bucket === "skipping" || state === "SKIPPED" || state === "NEUTRAL") skipping.push(name)
      else passing.push(name)
    }
    const uniq = (a: string[]) => [...new Set(a)]
    return { passing: uniq(passing), failing: uniq(failing), pending: uniq(pending), skipping: uniq(skipping), failingItems, all: checks }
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

  private async syncPr(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const initial = await this.currentState(slug)
    const task0 = this.taskById(initial.state, String(args.taskId ?? ""))
    if (!task0) return { ok: false, error: `Task '${args.taskId}' was not found.` }
    const prNum = Number(args.pr ?? task0.pr?.number)
    if (!Number.isInteger(prNum) || prNum <= 0) return { ok: false, error: "A positive pull request number (pr) is required." }
    const repo = args.repo ? absPath(String(args.repo)) : task0.pr?.repo || task0.repo || initial.state.workspace
    if (task0.status === "Done" || task0.status === "Canceled") {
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
    const baseFetch = await fetchRef(repo, baseRef)
    if (!baseFetch.ok) return { ok: false, error: `git fetch origin ${baseRef} failed: ${(baseFetch.stderr || baseFetch.stdout || baseFetch.error || "").trim()}` }
    const base = await resolveCommit(repo, "FETCH_HEAD")
    if (!base) return { ok: false, error: `base ref ${baseRef} did not resolve to a commit after fetch.` }
    let head: string | null = null
    const headFetch = await fetchRef(repo, `pull/${prNum}/head`)
    if (headFetch.ok) head = await resolveCommit(repo, "FETCH_HEAD")
    if (!head) head = (await resolveCommit(repo, viewHead)) ?? null
    if (!head) return { ok: false, error: `PR #${prNum} head ${viewHead} did not resolve locally after fetch.` }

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
        const next = task.conflictHead === head && task.status === "For Review" ? (task.conflictRedirects ?? 0) + 1 : 0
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
      let msg = "The pull request has a merge conflict with the fetched base. Merge the fetched base into your branch, regenerate generated files instead of hand-merging them, rerun the checks the merge touched, and push."
      if (next === 1) msg += " Push the merge commit after resolving the conflict."
      if (next >= 2) msg = `${msg} This replaces the previous worker; continue on the same branch and finish the conflict fix.`
      const steerRes = await this.steerWorker(caller, slug, { slug, taskId: task0.id, kind: "corrective", message: msg, replace, workerName: args.workerName })
      if (!steerRes.ok) return { ok: false, error: steerRes.error ?? "steer failed", conflict: true, head, base, steer: steerRes }
      const updated = await this.withProject(slug, async (state, store) => {
        const task = this.taskById(state, task0.id)
        if (!task) return { conflictRedirects: 0 }
        task.conflictHead = head
        task.conflictRedirects = (steerRes as any).replaced ? 0 : replace ? 0 : next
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
    const failingWorkflows = [...new Set(ci.failingItems.map((i) => i.workflow).filter(Boolean))]
    const baseRes =
      failingWorkflows.length > 0
        ? await this.baseFailingJobs(repo, baseRef, base, failingWorkflows)
        : { ok: true, keys: new Set<string>(), names: [] as string[] }
    const baseKeys = baseRes.keys
    const itemKey = (i: { name: string; workflow: string }) => `${i.workflow.toLowerCase()}::${i.name.toLowerCase()}`
    const prOnlyFailing = [...new Set(ci.failingItems.filter((i) => !baseKeys.has(itemKey(i))).map((i) => i.name))]
    const baseFailing = [...new Set(ci.failingItems.filter((i) => baseKeys.has(itemKey(i))).map((i) => i.name))]
    const noChecksReported = checksRes.noChecksReported

    const ownerName = await repoNameWithOwner(repo)
    if (!ownerName) {
      return {
        ok: false,
        error: "could not determine the repository owner and name with gh repo view; review threads were not checked",
        head,
        base,
        ci: { ...ci, baseFailing, prOnlyFailing },
      }
    }
    const [owner, name] = ownerName.split("/")
    const threadsRes = await this.unresolvedThreads(repo, owner, name, prNum)
    if (!threadsRes.ok) return { ok: false, error: threadsRes.error, head, base, ci: { ...ci, baseFailing, prOnlyFailing } }
    const threads = {
      unresolved: threadsRes.unresolved,
      unresolvedNoReply: threadsRes.unresolved.filter((t) => !t.replied).map((t) => t.token),
      unresolvedWithReply: threadsRes.unresolved.filter((t) => t.replied).map((t) => t.id),
    }
    return this.finishPrSync(caller, slug, task0.id, prNum, repo, prState, baseRef, head, base, ci, baseFailing, prOnlyFailing, threads, ownerName, {
      baseWarning: baseRes.ok ? undefined : baseRes.error,
      noChecksReported,
      allowNoChecks: Boolean(args.allowNoChecks),
      workerName: args.workerName,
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
    ci: { passing: string[]; failing: string[]; pending: string[]; skipping: string[]; failingItems: { name: string; workflow: string }[]; all: any[] },
    baseFailing: string[],
    prOnlyFailing: string[],
    threads: { unresolved: { id: string; replied: boolean; commentCount: number; token: string }[]; unresolvedNoReply: string[]; unresolvedWithReply: string[] },
    ownerName: string,
    extra: { baseWarning?: string; noChecksReported?: boolean; allowNoChecks?: boolean; workerName?: string } = {},
  ): Promise<ToolResult> {
    const ciTokens = prOnlyFailing.map((n) => `ci:${n}`)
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
        pending: ci.pending,
        skipping: ci.skipping,
      },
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
      const redirects = sameHead ? (t.issueRedirects ?? 0) : 0
      if (tokens.length > 0) {
        const newTokens = tokens.filter((x) => !seen.includes(x))
        if (newTokens.length > 0) {
          return { mode: "steer_new", seen, redirects, tokens, replace: false, redirectsForWrite: redirects }
        }
        if (t.status === "In Progress") {
          t.conflictHead = null
          t.conflictRedirects = 0
          t.updatedAt = Date.now()
          await this.writeProjectDocs(store, state)
          return { mode: "no_steer", seen, redirects, tokens, message: "The worker is still handling the failures already sent for this head; no repeat steer was sent." }
        }
        const next = redirects + 1
        return { mode: "steer_repeat", seen, redirects, tokens, next, replace: next >= 2 }
      }
      if (noChecksReported && !extra.allowNoChecks) {
        t.conflictHead = null
        t.conflictRedirects = 0
        t.updatedAt = Date.now()
        await this.writeProjectDocs(store, state)
        return { mode: "no_checks" }
      }
      const ready = ci.pending.length === 0 && prOnlyFailing.length === 0 && threads.unresolvedNoReply.length === 0
      t.conflictHead = null
      t.conflictRedirects = 0
      if (ready) {
        t.issueHead = null
        t.issueTokens = []
        t.issueRedirects = 0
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
    if (threads.unresolvedNoReply.length > 0) pieces.push(`Unresolved review threads without a reply from the PR author since the last non-author comment: ${threads.unresolvedNoReply.join(", ")}.`)
    const message =
      `The pull request checks are not ready. ${pieces.join(" ")} Fix the failures, push the update, and reply on the unresolved review threads as the PR author where appropriate.` +
      (replace ? " This replaces the previous worker; continue on the same branch and finish the fix." : "")
    const steerRes = await this.steerWorker(caller, slug, { slug, taskId, kind: "corrective", message, replace, workerName: extra.workerName })
    if (!steerRes.ok) return { ok: false, error: steerRes.error ?? "steer failed", ...baseInfo, tokens, steer: steerRes }
    const newRedirects = replace ? 0 : mode === "steer_repeat" ? (phase as any).next : (phase as any).redirects
    const updated = await this.withProject(slug, async (state, store) => {
      const t = this.taskById(state, taskId)
      if (!t) return { issueRedirects: newRedirects }
      t.issueHead = head
      t.issueTokens = (phase as any).tokens
      t.issueRedirects = (steerRes as any).replaced ? 0 : newRedirects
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

  private async mergePr(caller: Caller, slug: string, args: any): Promise<ToolResult> {
    const sync = await this.syncPr(caller, slug, args)
    if (!sync.ok) return { ok: false, merged: false, error: sync.error ?? "PR sync failed", sync }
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
    const nameWithOwner = await repoNameWithOwner(repo)
    if (!nameWithOwner) return { ok: false, merged: false, error: "could not determine the repository owner and name for gh pr merge", sync }
    const liveView = await this.ghPrView(repo, prNum)
    if (!liveView.ok) return { ok: false, merged: false, error: liveView.error, sync }
    if (String(liveView.data.state ?? "").toUpperCase() !== "OPEN") {
      return { ok: false, merged: false, error: `PR #${prNum} is no longer open.`, sync }
    }
    if (Boolean(liveView.data.isDraft)) return { ok: false, merged: false, error: `PR #${prNum} is a draft.`, sync }
    const liveHead = String(liveView.data.headRefOid ?? "")
    if (liveHead !== sync.head) {
      return { ok: false, merged: false, error: `PR #${prNum} head moved from ${sync.head} to ${liveHead}; run sync again before merging.`, sync }
    }
    const res = await gh(
      repo,
      ["pr", "merge", String(prNum), "--repo", nameWithOwner, `--${method}`, "--match-head-commit", String(sync.head)],
      { timeoutMs: 120000 },
    )
    if (!res.ok) {
      return { ok: false, merged: false, error: `gh pr merge failed: ${(res.stderr || res.stdout || res.error || "").trim()}`, sync }
    }
    const now = Date.now()
    const removed = await this.withProject(slug, async (state, store) => {
      const task = this.taskById(state, String(args.taskId ?? ""))
      const r = task ? await this.removePrWatchesForTaskLocked(state, task.id) : []
      if (task) {
        task.pr = { ...(task.pr ?? {}), number: prNum, mergedAt: now, repo: task.pr?.repo || repo }
        task.updatedAt = now
      }
      await this.writeProjectDocs(store, state, `${dateString(now)} — PR #${prNum} merged.`)
      return r
    })
    return {
      ok: true,
      merged: true,
      method,
      pr: prNum,
      repo,
      nameWithOwner,
      head: sync.head,
      removedWatches: removed,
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
        const repoRecord: any = { repo, worktreesRemoved: [], branchesRemoved: [], kept: [] }
        summary.repositories = summary.repositories ?? []
        summary.repositories.push(repoRecord)

        // Step 2: remove worktrees for Done/Canceled tasks that no active task uses.
        let wts = await worktreeList(repo)
        for (const task of state.tasks) {
          if (task.status !== "Done" && task.status !== "Canceled") continue
          if (!taskUsesRepo(task, repo) || task.form !== "worktree") continue
          const candidates = new Set<string>()
          if (task.checkout) candidates.add(absPath(task.checkout))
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
              else if (task.checkout && samePath(task.checkout, candidate)) task.checkout = null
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
            } else {
              summary.keptBranches.push({ repo, branch, reason: del.message ?? "git branch delete failed" })
              const arr = keptBranchesByTask.get(match.task.id) ?? []
              arr.push(branch)
              keptBranchesByTask.set(match.task.id, arr)
            }
          }
        }

        // Refresh remaining branch lists and stale directories.
        const afterBranches = (await git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/coord", "refs/heads/hold"])).stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
        for (const task of state.tasks) {
          if (task.status !== "Done" && task.status !== "Canceled") continue
          if (!taskUsesRepo(task, repo)) continue
          const remaining = afterBranches.filter((b) => {
            const m = this.branchTaskId(state, b)
            return m.task?.id === task.id
          })
          task.remainingBranches = remaining
          const wtEntry = wts.find((e) => e.branch === taskBranchName(task.id) || (task.checkout && samePath(e.path, task.checkout)))
          if (wtEntry && (await isDirectory(wtEntry.path))) {
            // Worktree still exists; keep cleanup marker only if not already set.
          } else if (task.checkout && !(await isDirectory(task.checkout))) {
            task.checkout = null
          }
          const attachedSub = state.watches.some((w) => isSubWatch(w) && w.taskId === task.id && !w.ended)
          if (remaining.length === 0 && !attachedSub) {
            // Nothing left to clean for this task; its Watching row will disappear.
            task.cleanedAt = task.cleanedAt ?? Date.now()
            task.remainingBranches = []
            if (!task.checkout) task.cleanedAt = Date.now()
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

  async onIdle(sessionID: string): Promise<ToolResult> {
    const all = await loadAllStates(this.dataDir)
    const candidate = all.find((x) => x.state.tasks.some((t) => t.worker?.sessionID === sessionID))
    if (!candidate) return { ok: true, handled: false }
    return this.withProject(candidate.slug, async (state, store) => {
      const task = state.tasks.find((t) => t.worker?.sessionID === sessionID)
      if (!task || !task.worker) return { ok: true, handled: false }
      const worker = task.worker
      if (worker.status !== "starting" && worker.status !== "running") {
        return { ok: true, handled: false, reason: `worker status is ${worker.status}` }
      }
      const now = Date.now()
      if (worker.expectedCancel) {
        worker.status = "cancelled"
        worker.expectedCancel = false
        worker.pending = null
        worker.completedAt = now
        task.updatedAt = now
        await this.writeProjectDocs(store, state)
        return { ok: true, handled: true, cancelled: true, taskId: task.id }
      }
      if (state.archived || state.ownerStop) {
        worker.status = "stopped"
        worker.expectedCancel = false
        worker.pending = null
        worker.stoppedReason = state.archived ? "project archived" : "owner stop"
        task.updatedAt = now
        await this.writeProjectDocs(store, state)
        return { ok: true, handled: true, suppressed: true, taskId: task.id }
      }

      let convo: any = []
      try {
        convo = await this.ctx.session.context({ sessionID })
      } catch {}
      if (convo && !Array.isArray(convo) && Array.isArray(convo.data)) convo = convo.data
      if (convo && !Array.isArray(convo) && Array.isArray(convo.messages)) convo = convo.messages
      const reply = lastAssistantText(Array.isArray(convo) ? convo : [])
      const reportFile = this.reportPath(store, task.id)
      const existingReport = await readText(reportFile)
      const doneLine = await this.readDoneFile(worker.doneFile)

      worker.report = reply || worker.report || existingReport || ""
      if (!existingReport && worker.report) {
        await writeFileEnsured(reportFile, worker.report.endsWith("\n") ? worker.report : worker.report + "\n")
      }
      worker.completedAt = now
      task.worker.handledLine = doneLine
      let reason: string | undefined

      if (!doneLine) {
        worker.status = "stopped"
        worker.stoppedReason = "no done line"
        reason = "no done line"
      } else {
        const ownerMatch = /^stopped:\s*owner:\s*(.*)$/i.exec(doneLine)
        if (ownerMatch) {
          const question = ownerMatch[1]?.trim() || "the worker needs an owner decision"
          task.awaitingOwner = true
          task.ownerQuestion = question
          worker.status = "stopped"
          worker.stoppedReason = doneLine
          reason = `owner question: ${question}`
        } else if (/^stopped(?::|\s|$)/i.test(doneLine)) {
          worker.status = "stopped"
          worker.stoppedReason = doneLine
          task.awaitingOwner = false
          task.ownerQuestion = null
          if (/^stopped:.*\bowner stop\b/i.test(doneLine)) task.stoppedByOwner = true
          reason = doneLine
        } else {
          worker.status = "finished"
          worker.stoppedReason = undefined
          task.awaitingOwner = false
          task.ownerQuestion = null
        }
      }
      worker.pending = { line: doneLine ?? "", report: worker.report, receivedAt: now, ...(worker.stoppedReason ? { reason: worker.stoppedReason } : {}) }
      task.updatedAt = now
      await this.writeProjectDocs(store, state)

      let text: string
      let description = "oc-local-project worker result"
      if (worker.status === "finished") {
        text =
          `oc-local-project wake: worker ${worker.name} on task ${task.id} finished.\n` +
          `Done line: ${doneLine}\n` +
          `Report:\n${truncate(worker.report || "(no report text)", 3000)}\n\n` +
          `Call oc_lp_project({ "action": "attach", "slug": "${state.slug}", "wake": true }) and follow the skill. Run the checks before moving ${task.id} to For Review; if they fail or quality is short, call oc_lp_worker steer with the failure detail.`
      } else if (task.awaitingOwner) {
        text =
          `oc-local-project wake: worker ${worker.name} on task ${task.id} stopped with an owner question.\n` +
          `Done line: ${doneLine}\n` +
          `Question: ${task.ownerQuestion}\n` +
          `Report:\n${truncate(worker.report || "(no report text)", 2000)}\n\n` +
          `Call oc_lp_project({ "action": "attach", "slug": "${state.slug}", "wake": true }) and ask the owner this question. Do not steer or replace the worker until the owner answers.`
      } else {
        text =
          `oc-local-project wake: worker ${worker.name} on task ${task.id} stopped.\n` +
          `Done line: ${doneLine ?? "(missing or empty done file)"}\n` +
          `Reason: ${worker.stoppedReason ?? "stopped"}\n` +
          `Report:\n${truncate(worker.report || "(no report text)", 2500)}\n\n` +
          (task.stoppedByOwner
            ? `Call oc_lp_project({ "action": "attach", "slug": "${state.slug}", "wake": true }), then call oc_lp_project action "stop" so the project is paused cleanly, tell the owner it is stopped, and send no steer until the owner says continue.`
            : `Call oc_lp_project({ "action": "attach", "slug": "${state.slug}", "wake": true }) and follow the skill to fix or report this stop.`)
      }
      const sent = await this.notifyCoordinator(state, task, text, description)
      if (!sent.ok) {
        worker.lastNotifyError = sent.error
        await this.writeProjectDocs(store, state)
      }
      return {
        ok: true,
        handled: true,
        taskId: task.id,
        workerStatus: worker.status,
        doneLine: doneLine ?? null,
        awaitingOwner: Boolean(task.awaitingOwner),
        notified: sent.ok,
        notifyError: sent.error,
      }
    })
  }

  async upcomingWatches(): Promise<{ slug: string; id: string; kind: string; dueAt: number }[]> {
    const all = await loadAllStates(this.dataDir)
    const out: { slug: string; id: string; kind: string; dueAt: number }[] = []
    for (const { slug, state } of all) {
      if (state.archived || state.ownerStop) continue
      for (const w of state.watches) {
        if (watchIsEnded(w) || watchIsPaused(w)) continue
        if (isPrWatch(w)) {
          if (!w.active) continue
          const t = this.taskById(state, w.taskId)
          if (!t || t.status === "Done" || t.status === "Canceled") continue
          const due = w.retryAt ?? w.nextDueAt
          if (due !== null && due !== undefined) out.push({ slug, id: w.id, kind: w.kind, dueAt: due })
        } else if (isSubWatch(w)) {
          let due: number | null = w.retryAt ?? null
          if (due === null) {
            due = w.nextDueAt
            if (w.expiresAt !== undefined && w.expiresAt !== null && (due === null || w.expiresAt < due)) due = w.expiresAt
          }
          if (due !== null) out.push({ slug, id: w.id, kind: w.kind, dueAt: due })
        } else if (isReportWatch(w)) {
          const due = w.retryAt ?? w.at
          if (due !== null && due !== undefined) out.push({ slug, id: w.id, kind: w.kind, dueAt: due })
        }
      }
    }
    return out
  }

  async fireTimer(slug: string, watchId: string, dueAt: number): Promise<ToolResult> {
    const RETRY_DELAY_MS = 60000
    const result = await this.withProject(slug, async (state, store) => {
      if (state.archived || state.ownerStop) return { ok: true, skipped: state.archived ? "archived" : "owner stop" }
      const watch = state.watches.find((w) => w.id === watchId)
      if (!watch) return { ok: true, skipped: "watch missing" }
      if (watchIsEnded(watch) || watchIsPaused(watch)) return { ok: true, skipped: "not armed" }
      const now = Date.now()

      if (isPrWatch(watch)) {
        if (!watch.active) return { ok: true, skipped: "not armed" }
        const expected = watch.retryAt ?? watch.nextDueAt
        if (expected !== dueAt) return { ok: true, skipped: "stale timer" }
        const task = this.taskById(state, watch.taskId)
        if (!task || task.status === "Done" || task.status === "Canceled") {
          watch.active = false
          watch.ended = true
          watch.retryAt = null
          await this.writeProjectDocs(store, state)
          return { ok: true, skipped: "task closed" }
        }
        if (task.awaitingOwner) {
          watch.retryAt = null
          watch.nextDueAt = now + watch.intervalMs
          watch.lastTickAt = now
          await this.writeProjectDocs(store, state)
          return { ok: true, skipped: "task waiting on owner", nextDueAt: watch.nextDueAt }
        }
        const text = `oc-local-project wake: PR keep-ready watch is due for task ${task.id} (PR #${watch.pr}). Call oc_lp_project({ "action": "attach", "slug": "${slug}", "wake": true }) then oc_lp_pr({ "action": "sync", "slug": "${slug}", "taskId": "${task.id}", "pr": ${watch.pr} }) and follow the skill.`
        const sent = await this.notifyCoordinator(state, task, text, "oc-local-project watch")
        if (!sent.ok) {
          watch.lastError = sent.error
          watch.retryAt = now + RETRY_DELAY_MS
          await this.writeProjectDocs(store, state)
          return { ok: true, fired: false, deliveryFailed: true, kind: watch.kind, watchId: watch.id, error: sent.error, retryAt: watch.retryAt }
        }
        watch.lastError = null
        watch.retryAt = null
        watch.nextDueAt = now + watch.intervalMs
        watch.lastTickAt = now
        await this.writeProjectDocs(store, state)
        return { ok: true, fired: true, kind: watch.kind, watchId: watch.id, notified: true }
      }

      if (isSubWatch(watch)) {
        const expiry = watch.expiresAt ?? null
        const normalDue = expiry !== null && (watch.nextDueAt === null || expiry < watch.nextDueAt) ? expiry : watch.nextDueAt
        const expected = watch.retryAt ?? normalDue
        if (expected !== dueAt) return { ok: true, skipped: "stale timer" }
        const expired = expiry !== null && (now >= expiry || dueAt >= expiry)
        let text: string
        let description: string
        let transition: "expired" | "at" | "recurring"
        if (expired) {
          text = `oc-local-project wake: subscription "${watch.name}" expired and ended. Tell the owner it ended; no workflow runs.`
          description = "oc-local-project subscription ended"
          transition = "expired"
        } else if (watch.trigger.type === "at") {
          text = `oc-local-project wake: subscription "${watch.name}" is due.\n\n${watch.prompt}`
          description = `oc-local-project subscription: ${watch.name}`
          transition = "at"
        } else {
          text = `oc-local-project wake: subscription "${watch.name}" is due.\n\n${watch.prompt}`
          description = `oc-local-project subscription: ${watch.name}`
          transition = "recurring"
        }
        const sent = await this.notifyCoordinator(state, null, text, description, watch.ownerSessionID ?? null)
        if (!sent.ok) {
          watch.lastError = sent.error
          watch.retryAt = now + RETRY_DELAY_MS
          await this.writeProjectDocs(store, state)
          return { ok: true, fired: false, deliveryFailed: true, kind: watch.kind, watchId: watch.id, error: sent.error, retryAt: watch.retryAt }
        }
        watch.lastError = null
        watch.retryAt = null
        if (transition === "expired") {
          watch.ended = true
          watch.nextDueAt = null
        } else if (transition === "at") {
          watch.ended = true
          watch.nextDueAt = null
          watch.lastFiredAt = now
        } else {
          watch.nextDueAt = nextDueFromTrigger(watch.trigger, watch.nextDueAt, now)
          watch.lastFiredAt = now
        }
        await this.writeProjectDocs(store, state)
        return { ok: true, fired: true, kind: watch.kind, watchId: watch.id, notified: true, transition }
      }

      if (isReportWatch(watch)) {
        const expected = watch.retryAt ?? watch.at
        if (expected !== dueAt) return { ok: true, skipped: "stale timer" }
        const text = `oc-local-project wake: the overnight report time is due. Give the owner the report, then call oc_lp_watch({ "action": "clear_report", "slug": "${slug}" }).`
        const sent = await this.notifyCoordinator(state, null, text, "oc-local-project report")
        if (!sent.ok) {
          watch.lastError = sent.error
          watch.retryAt = now + RETRY_DELAY_MS
          await this.writeProjectDocs(store, state)
          return { ok: true, fired: false, deliveryFailed: true, kind: watch.kind, watchId: watch.id, error: sent.error, retryAt: watch.retryAt }
        }
        watch.lastError = null
        watch.retryAt = null
        watch.ended = true
        state.overnight = state.overnight ?? { inEffect: true, planFile: null, reportDue: false }
        state.overnight.inEffect = true
        state.overnight.reportDue = true
        await this.writeProjectDocs(store, state)
        return { ok: true, fired: true, kind: watch.kind, watchId: watch.id, notified: true }
      }

      return { ok: true, skipped: "unsupported watch" }
    })
    return result
  }
}
