import path from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"
import { ProjectService, type Caller } from "./service"

const here = path.dirname(fileURLToPath(import.meta.url))

const str = (): Record<string, any> => ({ type: "string" })
const bool = (): Record<string, any> => ({ type: "boolean" })
const num = (): Record<string, any> => ({ type: "number" })
const arr = (): Record<string, any> => ({ type: "array", items: str() })
const types = (...t: string[]): Record<string, any> => ({ type: t })
const properties: Record<string, any> = {
  action: str(),
  slug: { type: "string", description: "Project slug or name when no binding applies." },
  taskId: str(),
  id: str(),
  wake: bool(),
  text: str(),
  decision: str(),
  message: str(),
  goal: str(),
  doneBar: str(),
  constraints: str(),
  kind: { enum: ["corrective", "resume", "answer"] },
  status: str(),
  form: { enum: ["worktree", "shared"] },
  repo: str(),
  path: str(),
  workspace: str(),
  workerName: str(),
  agent: str(),
  runtime: { enum: ["opencode", "grok-build-cli", "grok-cli", "grok", null] },
  model: types("string", "object", "null"),
  pr: types("number", "string", "object", "null"),
  tasks: { type: "array", items: types("string", "object") },
  patch: { type: "object" },
  trigger: types("string", "object"),
  label: str(),
  name: str(),
  prompt: str(),
  every: types("string", "number"),
  cron: str(),
  tz: str(),
  at: types("string", "number"),
  interval: types("string", "number"),
  expires: types("string", "number"),
  by: { enum: ["owner", "stop", "archive"] },
  planFile: str(),
  answer: str(),
  shipPr: bool(),
  start: types("string", "boolean"),
  startPr: num(),
  approveInitialCommit: bool(),
  initGit: bool(),
  gitName: str(),
  gitEmail: str(),
  archived: bool(),
  replace: bool(),
  joins: arr(),
  parentId: str(),
  goalId: str(),
  tag: types("string", "null"),
  newWorkspace: str(),
  taskIds: arr(),
  doc: str(),
  method: { enum: ["merge", "squash", "rebase"] },
  baseBranch: str(),
  forceWorktrees: bool(),
  confirmBranches: bool(),
  staleDirs: arr(),
  removeWorkspaces: arr(),
  removeWorkspace: str(),
  allowNoChecks: bool(),
  full: bool(),
  verbose: bool(),
  light: bool(),
  goalAppend: str(),
  doneBarAppend: str(),
  markDone: bool(),
  wakePreviewChars: num(),
  workerRouting: { type: "array" },
  command: str(),
  knownFlakes: arr(),
  verify: bool(),
  autoStart: bool(),
}

function inputSchema(names: string[]) {
  const props: Record<string, any> = {}
  for (const name of names) props[name] = properties[name]
  return { type: "object", properties: props, additionalProperties: false }
}

export default Plugin.define({
  id: "opencode-local-project",
  async setup(ctx) {
    const service = new ProjectService(ctx, { templatesDir: path.join(here, "templates") })
    const eventController = new AbortController()
    const subscribeEvents = (ctx as any).event?.subscribe
    if (typeof subscribeEvents === "function") {
      void (async () => {
        try {
          for await (const event of subscribeEvents.call((ctx as any).event, {
            types: ["session.execution.failed", "session.execution.succeeded", "session.execution.interrupted"],
            signal: eventController.signal,
          })) {
            service.recordExecutionEvent(event)
          }
        } catch (err) {
          if (!eventController.signal.aborted) console.error("[opencode-local-project] event subscription error:", err)
        }
      })()
    }
    const timers = new Map<string, { dueAt: number; handle: any }>()
    let syncBusy = false
    let syncAgain = false
    let disposed = false
    let pendingSyncHandle: any = null
    let periodicHandle: any = null

    async function syncTimers(): Promise<void> {
      if (disposed) return
      if (syncBusy) {
        syncAgain = true
        return
      }
      syncBusy = true
      try {
        do {
          syncAgain = false
          if (disposed) return
          const upcoming = await service.upcomingWatches()
          if (disposed) return
          const want = new Map<string, { slug: string; id: string; kind: string; dueAt: number }>()
          for (const u of upcoming) want.set(`${u.slug}:${u.id}`, u)
          for (const [key, existing] of [...timers.entries()]) {
            const w = want.get(key)
            if (!w || w.dueAt !== existing.dueAt) {
              clearTimeout(existing.handle)
              timers.delete(key)
            }
          }
          for (const [key, w] of want.entries()) {
            if (disposed) return
            const existing = timers.get(key)
            if (existing && existing.dueAt === w.dueAt) continue
            if (existing) clearTimeout(existing.handle)
            const delay = Math.max(0, w.dueAt - Date.now())
            const capped = Math.min(delay, 2_000_000_000)
            const handle = setTimeout(async () => {
              timers.delete(key)
              if (disposed) return
              try {
                if (Date.now() + 1000 < w.dueAt) {
                  await syncTimers()
                  return
                }
                await service.fireTimer(w.slug, w.id, w.dueAt)
              } catch (err) {
                console.error("[opencode-local-project] timer error:", err)
              }
              if (disposed) return
              try {
                await syncTimers()
              } catch (err) {
                console.error("[opencode-local-project] timer resync error:", err)
              }
            }, capped)
            timers.set(key, { dueAt: w.dueAt, handle })
          }
        } while (syncAgain && !disposed)
      } catch (err) {
        console.error("[opencode-local-project] timer sync error:", err)
      } finally {
        syncBusy = false
        if (syncAgain && !disposed) {
          syncAgain = false
          pendingSyncHandle = setTimeout(() => {
            pendingSyncHandle = null
            void syncTimers()
          }, 25)
          ;(pendingSyncHandle as any).unref?.()
        }
      }
    }

    async function periodicSweep(): Promise<void> {
      if (disposed) return
      try {
        await service.retryPendingNotifications()
      } catch (err) {
        console.error("[opencode-local-project] notification retry error:", err)
      }
      if (disposed) return
      // A missed session-idle hook self-heals by checking idle worker sessions on the sweep.
      try {
        await service.reconcileIdleWorkers()
      } catch (err) {
        console.error("[opencode-local-project] idle reconciliation error:", err)
      }
      if (disposed) return
      // Re-scan so watches added by another OpenCode location/window are picked up even when this instance
      // has no local event, and missed timers are re-armed promptly.
      await syncTimers()
    }

    const idleRetries = new Map<string, { attempts: number; timer: any }>()
    const clearIdleRetry = (sid: string) => {
      const prev = idleRetries.get(sid)
      if (prev?.timer) clearTimeout(prev.timer)
      idleRetries.delete(sid)
    }
    const runIdle = async (sid: string, background?: any[], attempt = 0): Promise<void> => {
      if (disposed) return
      try {
        // The hook re-checks that the session is still idle before finalizing, so stale retries are harmless.
        const outcome: any = await service.onIdle(sid, background, { verifyIdle: true })
        if (outcome?.reschedule && attempt < 4 && !disposed) {
          const prev = idleRetries.get(sid)
          if (prev?.timer) clearTimeout(prev.timer)
          const timer = setTimeout(() => {
            idleRetries.delete(sid)
            void runIdle(sid, undefined, attempt + 1)
          }, 2000 * (attempt + 1))
          ;(timer as any).unref?.()
          idleRetries.set(sid, { attempts: attempt + 1, timer })
        } else {
          clearIdleRetry(sid)
        }
      } catch (err: any) {
        const message = String(err?.message ?? err)
        console.error("[opencode-local-project] idle hook error:", err)
        if (/timed out waiting for lock/i.test(message) && attempt < 8 && !disposed) {
          const prev = idleRetries.get(sid)
          if (prev?.timer) clearTimeout(prev.timer)
          const delay = Math.min(30_000, 3000 * (attempt + 1))
          const timer = setTimeout(() => {
            idleRetries.delete(sid)
            void runIdle(sid, undefined, attempt + 1)
          }, delay)
          ;(timer as any).unref?.()
          idleRetries.set(sid, { attempts: attempt + 1, timer })
        } else {
          clearIdleRetry(sid)
        }
      }
      try {
        if (!disposed) await syncTimers()
      } catch {}
    }

    await ctx.session.hook("experimental.idle", async (input: any) => {
      if (disposed) return
      const sid = input?.sessionID
      if (typeof sid === "string" && sid) await runIdle(sid, Array.isArray(input?.background) ? input.background : [], 0)
      else {
        try {
          if (!disposed) await syncTimers()
        } catch {}
      }
    })

    const wrap =
      (fn: (caller: Caller, args: any) => Promise<any>) =>
      async (args: any, context: any) => {
        try {
          const sid = String(context?.sessionID ?? "")
          const fallback = ctx.location?.directory
          const caller = await service.resolveCaller(sid, fallback)
          const result = await fn(caller, args ?? {})
          if (!disposed) await syncTimers()
          return { content: JSON.stringify(result) }
        } catch (err: any) {
          return { content: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) }
        }
      }

    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "oc_lp_project",
        description:
          "Manage local project stores and lifecycle. Actions: list (archived?), create (slug, workspace, tasks, gitName?, gitEmail?, initGit?), attach (slug?, wake?, newWorkspace?), status, import, archive, unarchive, stop, continue, add_workspace (path), remove_workspace (path), write_bindings, set_worker_model (model, tag?), set_worker_runtime (runtime: opencode|grok-build-cli), set_worker_routing (workerRouting: [{days?, start?, end?, tz?, chain}]; omit to read, null/[] clears; matching route chain beats project default after tag mapping), set_verify (command; project verify command), set_known_flakes (knownFlakes: string[]), set_wake_preview (wakePreviewChars 50-1000), set_preamble (text; prepended to every new worker kickoff goal; empty clears), add_decision (text). Details: opencode-local-project skill.",
        options: { permission: "oc_lp" },
        input: inputSchema(["action", "slug", "archived", "workspace", "tasks", "gitName", "gitEmail", "initGit", "wake", "newWorkspace", "path", "runtime", "model", "tag", "text", "decision", "wakePreviewChars", "workerRouting", "command", "knownFlakes"]),
        execute: wrap((caller, args) => service.projectAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_task",
        description:
          "Inspect and update project tasks. Actions: list, get (taskId, full? or light?: digest by default; full:true adds goal/doneBar/constraints/full report/notes; light:true returns id/status/worker/joins/mergeCheck only), create (tasks batch: [{title, goal, doneBar, constraints, tag, joins, goalId, runtime, form, repo, pr, shipPr, parentId, autoStart}] in one call; autoStart spawns a Queued task automatically when all joins are Done), update (taskId, patch; runtime opencode|grok-build-cli; goalAppend/doneBarAppend append text instead of replacing; autoStart), set_status (taskId, status: For Review|Done|Canceled), answer (taskId, answer), add_decision (text), add_note (taskId, text), archive_done (taskIds?). Details: opencode-local-project skill.",
        options: { permission: "oc_lp" },
        input: inputSchema(["action", "slug", "taskId", "tasks", "patch", "status", "answer", "text", "decision", "taskIds", "full", "light", "goalAppend", "doneBarAppend", "autoStart"]),
        execute: wrap((caller, args) => service.taskAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_worker",
        description:
          "Start and steer worker sessions. Actions: spawn (taskId, goal?, doneBar?, constraints?, tag?, form?, repo?, runtime?: opencode|grok-build-cli, shipPr?, pr?, startPr?, start?, agent?, model?, workerName?, approveInitialCommit?), steer (taskId, message, kind?, replace?, model?, runtime?, workerName?), replace (same as steer with replace=true), pause (alias stop; taskId; interrupts active worker, keeps task In Progress, resume with steer kind resume), result/get (taskId, full?: true for goal/report, light?: compact worker/joins/mergeCheck). OpenCode is the default runtime; grok-build-cli uses the Grok Build CLI subscription via ACP and accepts grok/grok-4.7#high or xai/grok-4.7#high models. Model order: explicit > tag mapping > project default > worker agent > coordinator (OpenCode only). Details: opencode-local-project skill.",
        options: { permission: "oc_lp" },
        input: inputSchema(["action", "slug", "taskId", "goal", "doneBar", "constraints", "tag", "form", "repo", "runtime", "shipPr", "pr", "startPr", "start", "agent", "model", "workerName", "approveInitialCommit", "gitName", "gitEmail", "message", "kind", "replace", "full", "light"]),
        execute: wrap((caller, args) => service.workerAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_watch",
        description:
          "Manage local timers. Actions: list, add_pr (taskId, pr, repo?, interval?), add_subscription (label/name, prompt, trigger, taskId?, pr?, expires?), pause (id), resume (id), remove (id), set_report (at?, planFile?), clear_report. Timers run while OpenCode runs; missed slots fire once late; failed delivery retries about once a minute. Details: opencode-local-project skill.",
        options: { permission: "oc_lp" },
        input: inputSchema(["action", "slug", "taskId", "pr", "repo", "interval", "label", "name", "prompt", "trigger", "every", "cron", "tz", "at", "expires", "id", "by", "planFile"]),
        execute: wrap((caller, args) => service.watchAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_pr",
        description:
          "Check and merge a task PR. Actions: sync (taskId, pr?, repo?, allowNoChecks?) checks PR state/draft, merge-tree, CI vs exact base, review-thread replies, then steers the worker once per new failure/head; merge (taskId, method?, allowNoChecks?) requires a ready For Review PR and pins the checked head; merge_local (taskId, baseBranch?, verbose?, markDone?, verify?) merges a non-PR worktree branch into the shared checkout and returns a short diff summary (verbose adds full merge output; markDone:true sets Done after success; verify:true runs the project verify command and returns compact evidence); verify (taskId?; runs the project verify command in the task checkout or shared checkout and returns compact evidence). Details: opencode-local-project skill.",
        options: { permission: "oc_lp" },
        input: inputSchema(["action", "slug", "taskId", "pr", "repo", "allowNoChecks", "method", "baseBranch", "verbose", "markDone", "verify"]),
        execute: wrap((caller, args) => service.prAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_cleanup",
        description:
          "Clean finished worktrees, merged coord/hold branches, stale recovery directories, and dead extra workspaces. Args: slug?, baseBranch?, forceWorktrees?, confirmBranches?, staleDirs?, removeWorkspaces?. Active tasks are protected; the tool reports everything removed or kept and why. Details: opencode-local-project skill.",
        options: { permission: "oc_lp" },
        input: inputSchema(["action", "slug", "baseBranch", "forceWorktrees", "confirmBranches", "staleDirs", "removeWorkspaces", "removeWorkspace"]),
        execute: wrap((caller, args) => service.cleanupAction(caller, args)),
      })
    })

    try {
      await service.retryPendingNotifications()
    } catch (err) {
      console.error("[opencode-local-project] initial notification retry error:", err)
    }
    await syncTimers()
    periodicHandle = setInterval(() => {
      void periodicSweep()
    }, 20_000)
    ;(periodicHandle as any).unref?.()
    console.log("[opencode-local-project] plugin ready")

    return () => {
      eventController.abort()
      disposed = true
      void service.dispose().catch(() => {})
      if (periodicHandle) {
        clearInterval(periodicHandle)
        periodicHandle = null
      }
      if (pendingSyncHandle) {
        clearTimeout(pendingSyncHandle)
        pendingSyncHandle = null
      }
      for (const t of timers.values()) clearTimeout(t.handle)
      timers.clear()
      for (const r of idleRetries.values()) clearTimeout(r.timer)
      idleRetries.clear()
    }
  },
})
