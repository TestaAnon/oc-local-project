import path from "node:path"
import { absPath, dateString, readJson, readText, toPosix } from "./util"
import { emptyState, type ProjectState, type TaskRecord, type TaskStatus, type WorkerRecord } from "./state"

export interface LegacyWatcher {
  taskId: string
  shellId?: string
  pid?: number
  kind?: string
}

export interface LegacyParseResult {
  state: ProjectState
  legacyWatchers: LegacyWatcher[]
  warnings: string[]
}

function clean(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null
  const s = String(value).trim()
  if (!s || s === "—" || s === "?" || s === "-" || /^none$/i.test(s)) return null
  return s
}

function cleanDoneLine(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null
  const s = String(value).trim()
  if (!s || s === "—" || s === "?" || s === "-") return null
  return s
}

function splitSegments(text: string): string[] {
  return text.split(/\s+—\s+/)
}

function parsePr(value: string | undefined | null): TaskRecord["pr"] {
  const s = clean(value)
  if (!s) return null
  const md = /^\[#?(\d+)\]\(([^)]+)\)$/.exec(s)
  if (md) return { number: Number(md[1]), url: md[2] }
  const num = /^#?(\d+)$/.exec(s)
  if (num) return { number: Number(num[1]) }
  const urlOnly = /^https?:\/\/\S+\/pull\/(\d+)\S*$/.exec(s)
  if (urlOnly) return { number: Number(urlOnly[1]), url: s }
  return null
}

function parseTaskRows(notes: string): { tasks: TaskRecord[]; watching: Map<string, Record<string, string | null>>; legacyWatchers: LegacyWatcher[]; warnings: string[] } {
  const lines = notes.split(/\r?\n/)
  const tasks: TaskRecord[] = []
  const watching = new Map<string, Record<string, string | null>>()
  const legacyWatchers: LegacyWatcher[] = []
  const warnings: string[] = []
  let section = ""
  let inTaskWatching = false
  const statusSections: TaskStatus[] = ["For Review", "In Progress", "Queued", "Done", "Canceled"]

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      section = heading[1].trim()
      inTaskWatching = false
      continue
    }
    if (section === "Watching") {
      if (/^Task Watching rows/i.test(line)) {
        inTaskWatching = true
        continue
      }
      if (inTaskWatching && line.startsWith("- task:")) {
        const segs = splitSegments(line.slice(2).trim())
        const first = /^task:\s*(\S+)/i.exec(segs[0] ?? "")
        if (!first) continue
        const taskId = first[1]
        const fields: Record<string, string | null> = {}
        for (const seg of segs.slice(1)) {
          const m = /^([A-Za-z][A-Za-z ]*?):\s*(.*)$/.exec(seg)
          if (!m) continue
          const key = m[1].trim().toLowerCase().replace(/\s+/g, " ")
          // Done lines may legitimately be the literal word `none`; keep those raw.
          fields[key] = key === "handled" || key === "superseded" ? m[2].trim() : clean(m[2])
        }
        watching.set(taskId, fields)
        const watcher = clean(fields["watcher"] ?? null)
        if (watcher) {
          const wm = /^(\S+)(?:\s+\((done-file|checkout)\))?(?:\s+pid\s+(\d+))?$/i.exec(watcher)
          if (wm) legacyWatchers.push({ taskId, shellId: wm[1], kind: wm[2], ...(wm[3] ? { pid: Number(wm[3]) } : {}) })
          else legacyWatchers.push({ taskId, shellId: watcher })
        }
      } else if (line.startsWith("- ") && line.includes("automation")) {
        warnings.push(`Legacy automation watch was not imported: ${line.slice(0, 160)}`)
      }
      continue
    }
    if (!statusSections.includes(section as TaskStatus)) continue
    if (!line.startsWith("- ")) continue
    const segs = splitSegments(line.slice(2).trim())
    if (segs.length === 0) continue
    const tm = /^([A-Za-z0-9]+-\d+)\s+(.*)$/.exec(segs[0].trim())
    if (!tm) continue
    const id = tm[1].toUpperCase()
    let title = tm[2].trim()
    let joins: string[] = []
    const joinsTail = /\s+joins\s+((?:[A-Za-z0-9]+-\d+\s*)+)$/i.exec(title)
    if (joinsTail) {
      joins = joinsTail[1].trim().split(/\s+/).filter(Boolean)
      title = title.slice(0, joinsTail.index).trim()
    }
    const task: TaskRecord = {
      id,
      title,
      goal: title,
      doneBar: "",
      constraints: "",
      status: section as TaskStatus,
      form: "worktree",
      repo: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    let workerName: string | null = null
    let workerSessionID: string | null = null
    let checkout: string | null = null
    let sharedBranch: string | null = null
    let doc: string | null = null
    let pr: TaskRecord["pr"] = null
    for (const seg of segs.slice(1)) {
      if (/^archive-stopped$/i.test(seg)) {
        task.archiveStopped = true
        continue
      }
      if (/^waiting on owner$/i.test(seg)) {
        continue
      }
      const joinsMatch = /^joins\s+(.+)$/i.exec(seg)
      if (joinsMatch) {
        joins = [...new Set([...joins, ...joinsMatch[1].split(/\s+/).map((s) => s.trim()).filter(Boolean)])]
        continue
      }
      const kv = /^([A-Za-z][A-Za-z ]*?):\s*(.*)$/.exec(seg)
      if (!kv) continue
      const key = kv[1].trim().toLowerCase()
      const value = kv[2].trim()
      if (key === "worker") {
        const wm = /^(.*?)\s*`([^`]+)`\s*$/.exec(value)
        if (wm) {
          workerName = wm[1].trim()
          workerSessionID = wm[2].trim()
        }
      } else if (key === "form") {
        const f = clean(value)
        if (f === "shared" || f === "worktree") task.form = f
      } else if (key === "checkout") {
        const c = clean(value)
        if (c) checkout = absPath(c)
      } else if (key === "shared branch") {
        sharedBranch = clean(value)
      } else if (key === "doc") {
        doc = clean(value)
      } else if (key === "pr") {
        pr = parsePr(value)
      } else if (key === "attempt" || key === "redirects") {
        // Older task rows sometimes include these; watching rows carry the authoritative values.
      }
    }
    task.checkout = checkout
    task.sharedBranch = sharedBranch
    task.doc = doc
    task.pr = pr
    task.joins = joins
    // Remember worker/title details temporarily on a non-enumerable side map via custom fields.
    ;(task as any).__legacyWorker = { name: workerName, sessionID: workerSessionID }
    tasks.push(task)
  }
  return { tasks, watching, legacyWatchers, warnings }
}

function parseHandoff(handoff: string): { workerStatus: Map<string, string>; awaitingOwner: Map<string, string>; decisions: { at: number; text: string }[]; ownerStop: boolean } {
  const workerStatus = new Map<string, string>()
  const awaitingOwner = new Map<string, string>()
  const decisions: { at: number; text: string }[] = []
  let section = ""
  let ownerStop = false
  for (const rawLine of handoff.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (/^owner stop$/i.test(line)) ownerStop = true
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      section = heading[1].trim().toLowerCase()
      continue
    }
    if (section === "workers" && line.startsWith("|")) {
      const cols = line.split("|").map((c) => c.trim())
      if (cols.length >= 7 && /^W-\d+/.test(cols[1])) {
        const taskId = cols[4]
        const statusText = cols[5]
        if (taskId) workerStatus.set(taskId.toUpperCase(), statusText)
      }
      continue
    }
    if ((section === "waiting on the owner" || section === "open questions") && line.startsWith("- ")) {
      const body = line.slice(2).trim()
      const idMatch = /([A-Za-z0-9]+-\d+)/.exec(body)
      if (idMatch) {
        const q = body.replace(/^[^:]*?owner question[^:]*:\s*/i, "").replace(/^[^:]*?:\s*/, "")
        awaitingOwner.set(idMatch[1].toUpperCase(), q.trim() || "the worker needs an owner decision")
      }
      continue
    }
    if (section === "decisions" && line.startsWith("- ")) {
      const body = line.slice(2).trim()
      const dm = /^(\d{4}-\d{2}-\d{2})\s*(?:—|\?|-|:)\s*(.*)$/.exec(body)
      if (dm) {
        const parsed = Date.parse(dm[1])
        decisions.push({ at: Number.isFinite(parsed) ? parsed : Date.now(), text: dm[2].trim() })
      } else if (body) {
        decisions.push({ at: Date.now(), text: body })
      }
    }
  }
  // Decisions may live in notes.md in the legacy format; the caller merges those separately.
  return { workerStatus, awaitingOwner, decisions, ownerStop }
}

function parseNotesDecisions(notes: string): { at: number; text: string }[] {
  const out: { at: number; text: string }[] = []
  const lines = notes.split(/\r?\n/)
  let section = ""
  for (const rawLine of lines) {
    const line = rawLine.trim()
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      section = heading[1].trim().toLowerCase()
      continue
    }
    if (section !== "decisions" || !line.startsWith("- ")) continue
    const body = line.slice(2).trim()
    const dm = /^(\d{4}-\d{2}-\d{2})\s*(?:—|\?|-|:)\s*(.*)$/.exec(body)
    if (dm) {
      const parsed = Date.parse(dm[1])
      out.push({ at: Number.isFinite(parsed) ? parsed : Date.now(), text: dm[2].trim() })
    } else if (body && !/^_?none\.?_?$/i.test(body)) {
      out.push({ at: Date.now(), text: body })
    }
  }
  return out
}

function parseQuestionsFromNotes(notes: string): Map<string, string> {
  const out = new Map<string, string>()
  const lines = notes.split(/\r?\n/)
  let section = ""
  for (const rawLine of lines) {
    const line = rawLine.trim()
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      section = heading[1].trim().toLowerCase()
      continue
    }
    if (section !== "open questions" || !line.startsWith("- ")) continue
    const body = line.slice(2).trim()
    if (!/owner question/i.test(body)) continue
    const idMatch = /([A-Za-z0-9]+-\d+)/.exec(body)
    if (!idMatch) continue
    const colon = body.indexOf(":")
    out.set(idMatch[1].toUpperCase(), colon >= 0 ? body.slice(colon + 1).trim() : body)
  }
  return out
}

export async function parseLegacyStore(storeDir: string, now = Date.now()): Promise<LegacyParseResult> {
  const project = await readJson<any>(path.join(storeDir, "project.json"), {})
  const notes = (await readText(path.join(storeDir, "notes.md"))) ?? ""
  const handoff = (await readText(path.join(storeDir, "handoff.md"))) ?? ""
  const slug = String(project.slug || path.basename(storeDir)).trim()
  const rawWorkspace = String(project.workspace || "").trim()
  const workspace = rawWorkspace ? absPath(rawWorkspace) : ""
  const letters = slug.replace(/[^a-z]/gi, "").toUpperCase()
  const prefix = String(project.prefix || (letters || "XXX").slice(0, 3).padEnd(3, "X")).toUpperCase()
  const state = emptyState({ slug, prefix, workspace, now })
  state.name = String(project.name || slug)
  state.createdAt = String(project.created || dateString(now))
  state.archived = Boolean(project.archived)
  state.extraWorkspaces = (Array.isArray(project.extraWorkspaces) ? project.extraWorkspaces : []).map((p: string) => absPath(p))
  state.nextId = Number.isInteger(Number(project.nextId)) && Number(project.nextId) > 0 ? Number(project.nextId) : 1
  state.nextWorker = Number.isInteger(Number(project.nextWorker)) && Number(project.nextWorker) > 0 ? Number(project.nextWorker) : 1
  state.tasks = []
  state.watches = []
  state.decisions = []
  state.overnight = { inEffect: false, planFile: null, reportDue: false }

  const parsed = parseTaskRows(notes)
  const handoffInfo = parseHandoff(handoff)
  const notesQuestions = parseQuestionsFromNotes(notes)
  const warnings = [...parsed.warnings]
  state.ownerStop = handoffInfo.ownerStop
  state.decisions = [...parseNotesDecisions(notes)]
  if (state.decisions.length === 0) state.decisions = handoffInfo.decisions

  let maxId = 0
  for (const task of parsed.tasks) {
    const numeric = Number(task.id.split("-").pop())
    if (Number.isFinite(numeric)) maxId = Math.max(maxId, numeric)
  }
  if (state.nextId <= maxId) state.nextId = maxId + 1

  const legacyWatchers: LegacyWatcher[] = parsed.legacyWatchers
  const workerMeta = new Map<string, { name: string | null; sessionID: string | null }>()
  for (const task of parsed.tasks) {
    const meta = (task as any).__legacyWorker
    workerMeta.set(task.id, meta ?? { name: null, sessionID: null })
    delete (task as any).__legacyWorker
  }
  for (const task of parsed.tasks) {
    const wfields = parsed.watching.get(task.id) ?? {}
    const meta = workerMeta.get(task.id)
    const repo = clean(wfields["repo"] ?? null)
    task.repo = repo ? absPath(repo) : workspace
    if (!task.form || (wfields["form"] === "shared" || wfields["form"] === "worktree")) {
      if (wfields["form"] === "shared" || wfields["form"] === "worktree") task.form = wfields["form"]
    }
    if (wfields["shared branch"] && !task.sharedBranch) task.sharedBranch = clean(wfields["shared branch"])
    if (task.form === "worktree") {
      task.branch = `coord/${task.id}`
      if (!task.checkout) task.checkout = absPath(path.join(task.repo, ".opencode", "worktrees", task.id))
    } else {
      task.branch = task.sharedBranch ?? null
    }
    if (wfields["hold branch"]) task.holdBranch = clean(wfields["hold branch"])
    if (wfields["conflict head"]) task.conflictHead = clean(wfields["conflict head"])
    if (wfields["conflict redirects"]) task.conflictRedirects = Number(wfields["conflict redirects"]) || 0
    if (wfields["issue head"]) task.issueHead = clean(wfields["issue head"])
    if (wfields["issue tokens"]) task.issueTokens = String(wfields["issue tokens"]).split(",").map((s) => s.trim()).filter(Boolean)
    if (wfields["issue redirects"]) task.issueRedirects = Number(wfields["issue redirects"]) || 0
    if (wfields["checkout blocker"]) {
      // Kept as a non-blocking note in the imported question text; the legacy checkout watcher is not re-armed.
      warnings.push(`Task ${task.id} had a legacy checkout blocker: ${wfields["checkout blocker"]}`)
    }
    if (wfields["watcher"]) {
      const watcher = legacyWatchers.find((w) => w.taskId === task.id)
      if (watcher) {
        // Shell watchers from the prose version are not re-armed by the plugin.
        warnings.push(`Task ${task.id} legacy watcher ${watcher.shellId ?? "unknown"}${watcher.pid ? ` (pid ${watcher.pid})` : ""} was not migrated; the plugin's idle hook handles future worker completion.`)
      }
    }

    const q = notesQuestions.get(task.id) ?? handoffInfo.awaitingOwner.get(task.id)
    if (q) {
      task.awaitingOwner = true
      task.ownerQuestion = q
    }
    const workerName = meta?.name ?? null
    const workerSessionID = meta?.sessionID ?? null
    if (workerName || workerSessionID) {
      const attempt = Number(wfields["attempt"])
      const redirects = Number(wfields["redirects"])
      const handled = cleanDoneLine(wfields["handled"] ?? null)
      const superseded = cleanDoneLine(wfields["superseded"] ?? null)
      const handoffStatus = handoffInfo.workerStatus.get(task.id)?.toLowerCase() ?? ""
      let status: WorkerRecord["status"]
      if (task.status === "Done") status = "finished"
      else if (task.status === "Canceled") status = "cancelled"
      else if (handoffStatus.startsWith("running")) status = "running"
      else if (handoffStatus.startsWith("stopped")) status = "stopped"
      else if (handoffStatus.startsWith("finished")) status = "finished"
      else if (task.status === "For Review") status = "finished"
      else if (handled && /^stopped/i.test(handled)) status = "stopped"
      else status = "running"
      if (task.awaitingOwner) status = "stopped"
      const coordinator = clean(wfields["coordinator"] ?? null)
      if (coordinator && !state.coordinatorSessionID) state.coordinatorSessionID = coordinator
      const owner = clean(wfields["worker owner"] ?? null) || coordinator || state.coordinatorSessionID || ""
      const doneFile = clean(wfields["done file"] ?? null) || absPath(path.join(workspace, ".opencode", "local-project-done", task.id))
      task.worker = {
        name: workerName || `worker ${task.id}`,
        sessionID: workerSessionID || "",
        ownerSessionID: owner,
        agent: "opencode-local-project-worker",
        model: null,
        attempt: Number.isInteger(attempt) && attempt > 0 ? attempt : 1,
        redirects: Number.isInteger(redirects) && redirects >= 0 ? redirects : 0,
        status,
        doneFile,
        handledLine: handled,
        supersededLine: superseded,
        pending: null,
        ...(handled && /^stopped/i.test(handled) ? { stoppedReason: handled } : {}),
        startedAt: now,
        ...(status === "finished" || status === "cancelled" || status === "stopped" ? { completedAt: now } : {}),
      }
      if (!task.worker.sessionID) {
        warnings.push(`Task ${task.id} worker has no session id; it will be treated as unreachable and a fresh worker can replace it on the next steer.`)
      }
    } else if (task.status === "In Progress") {
      warnings.push(`Task ${task.id} is In Progress but has no worker record; spawn a worker or cancel it.`)
    }
    task.updatedAt = now
    state.tasks.push(task)
  }
  if (!state.coordinatorSessionID) {
    const firstOwner = state.tasks.find((t) => t.worker?.ownerSessionID)?.worker?.ownerSessionID
    if (firstOwner) state.coordinatorSessionID = firstOwner
  }
  state.lastUpdate = `${dateString(now)} — imported from the legacy prose store.`
  return { state, legacyWatchers, warnings }
}

export function legacySummary(project: any, slug: string, storeDir: string): any {
  return {
    slug: String(project?.slug || slug),
    name: String(project?.name || slug),
    prefix: String(project?.prefix || ""),
    workspace: project?.workspace ? toPosix(absPath(String(project.workspace))) : null,
    archived: Boolean(project?.archived),
    created: project?.created ?? null,
    legacy: true,
    store: toPosix(storeDir),
    reason: "legacy store without state.json",
  }
}
