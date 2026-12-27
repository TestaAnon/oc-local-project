import path from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"
import { ProjectService, type Caller } from "./service"

const here = path.dirname(fileURLToPath(import.meta.url))

const baseProperties: Record<string, any> = {
  action: { type: "string" },
  slug: { type: "string", description: "Project slug or name. Omit when a binding file exists in this workspace." },
  taskId: { type: "string" },
  id: { type: "string" },
  wake: { type: "boolean" },
  title: { type: "string" },
  description: { type: "string" },
  text: { type: "string" },
  message: { type: "string" },
  goal: { type: "string" },
  doneBar: { type: "string" },
  constraints: { type: "string" },
  kind: { type: "string", enum: ["corrective", "resume", "answer"] },
  status: { type: "string" },
  form: { type: "string", enum: ["worktree", "shared"] },
  repo: { type: "string" },
  path: { type: "string" },
  workspace: { type: "string" },
  workerName: { type: "string" },
  agent: { type: "string" },
  model: { anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }] },
  pr: { anyOf: [{ type: "number" }, { type: "string" }, { type: "object", additionalProperties: true }] },
  tasks: { type: "array", items: { anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }] } },
  patch: { type: "object", additionalProperties: true },
  trigger: { anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }] },
  label: { type: "string" },
  name: { type: "string" },
  prompt: { type: "string" },
  every: { anyOf: [{ type: "string" }, { type: "number" }] },
  cron: { type: "string" },
  tz: { type: "string" },
  at: { anyOf: [{ type: "string" }, { type: "number" }] },
  interval: { anyOf: [{ type: "string" }, { type: "number" }] },
  expires: { anyOf: [{ type: "string" }, { type: "number" }] },
  by: { type: "string", enum: ["owner", "stop", "archive"] },
  planFile: { type: "string" },
  answer: { type: "string" },
  decision: { type: "string" },
  shipPr: { type: "boolean" },
  start: { type: "string" },
  startPr: { type: "number" },
  approveInitialCommit: { type: "boolean" },
  initGit: { type: "boolean" },
  gitName: { type: "string" },
  gitEmail: { type: "string" },
  archived: { type: "boolean" },
  replace: { type: "boolean" },
  joins: { type: "array", items: { type: "string" } },
  parentId: { type: "string" },
  goalId: { type: "string" },
  tag: { type: "string" },
  newWorkspace: { type: "string" },
  taskIds: { type: "array", items: { type: "string" } },
  doc: { type: "string" },
  method: { type: "string", enum: ["merge", "squash", "rebase"] },
  baseBranch: { type: "string" },
  forceWorktrees: { type: "boolean" },
  confirmBranches: { type: "boolean" },
  staleDirs: { type: "array", items: { type: "string" } },
  removeWorkspaces: { type: "array", items: { type: "string" } },
  removeWorkspace: { type: "string" },
  allowNoChecks: { type: "boolean" },
}

function inputSchema() {
  return {
    type: "object",
    properties: baseProperties,
    additionalProperties: true,
  }
}

export default Plugin.define({
  id: "oc-local-project",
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
          if (!eventController.signal.aborted) console.error("[oc-local-project] event subscription error:", err)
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
                console.error("[oc-local-project] timer error:", err)
              }
              if (disposed) return
              try {
                await syncTimers()
              } catch (err) {
                console.error("[oc-local-project] timer resync error:", err)
              }
            }, capped)
            timers.set(key, { dueAt: w.dueAt, handle })
          }
        } while (syncAgain && !disposed)
      } catch (err) {
        console.error("[oc-local-project] timer sync error:", err)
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
        console.error("[oc-local-project] notification retry error:", err)
      }
      if (disposed) return
      // A missed session-idle hook self-heals by checking idle worker sessions on the sweep.
      try {
        await service.reconcileIdleWorkers()
      } catch (err) {
        console.error("[oc-local-project] idle reconciliation error:", err)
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
        console.error("[oc-local-project] idle hook error:", err)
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
          return { content: JSON.stringify(result, null, 2) }
        } catch (err: any) {
          return { content: JSON.stringify({ ok: false, error: String(err?.message ?? err) }, null, 2) }
        }
      }

    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "oc_lp_project",
        description:
          "Manage a local project store, bindings, and project lifecycle. Actions: list (archived?: boolean) also reports legacy stores that have project.json but no state.json; create (slug, workspace, tasks?: [{title, goal?, doneBar?, constraints?, form?: 'worktree'|'shared', repo?, pr?, shipPr?, joins?, parentId?, goalId?, tag?}], gitName?, gitEmail?, initGit?) persists the store and Queued tasks before the git identity check, so a git identity/initial-commit failure leaves the project in place with a warning (a git init failure still prevents creation); attach (slug?, wake?: boolean, newWorkspace?) — call at the start of each coordinator turn, wake true for synthetic oc-local-project wake notices; on an owner turn it records this session as coordinator, relocates a store whose workspace is home/missing/foreign to a new folder (or newWorkspace; relocation waits while active tasks exist, and a named newWorkspace is used as given unless it is home, a root, a file, or bound to another project), recovers checkout blockers and hold branches, and returns checkoutRecovery, relocation, per-task checkoutBlocker/holdBranch/unhandledDoneLine/retargetPending, reconciled, joinReady, userPreferences, pendingInitialCommits; status (slug?) is a true read-only view and does not change coordinator ownership or bindings; import (slug) migrates a legacy project.json/notes.md store into the plugin format, backing up old notes/handoff/preferences and writing the plugin-aware preferences template; archive / unarchive (slug?); stop / continue (owner stop and resume, slug?); add_workspace (path; non-git or missing paths are recorded and stay Queued until they are git checkouts) / remove_workspace (path); write_bindings (slug?); add_decision (text; alias of oc_lp_task add_decision); set_worker_model (model: 'provider/model#variant' | {providerID,id,variant?} | null, tag? — sets the project default worker model when tag is omitted, or a per-tag model mapping for tasks with that tag; cleared with null). Worker model selection at spawn/replacement is explicit model > tag mapping > project default > worker agent model > coordinator session model. The plugin owns state.json, notes.md, handoff.md, task records, timers, and worker lifecycle.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.projectAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_task",
        description:
          "Inspect and update tasks in a local project. Actions: list; get (taskId) returns the task, worker state, pending done line, report, reportFile, coordinatorNotesFile, and coordinatorNotes; create (tasks: [{title, goal?, doneBar?, constraints?, form?, repo?, pr?, shipPr?, joins?, parentId?, goalId?, tag?}]); update (taskId, patch: {title?, goal?, doneBar?, constraints?, form?, repo?, pr?, shipPr?, doc?, joins?, parentId?, goalId?, tag? (single-item tags accepted; unknown patch fields are rejected)}); set_status (taskId, status: 'For Review'|'Done'|'Canceled'); answer (taskId, answer) resumes a worker with the owner's answer or records a non-worker decision; add_decision (text); add_note (taskId, text) appends a persistent coordinator note to internal/<TASK-ID>-coordinator.md (separate from the worker report slot, which rotates to <TASK-ID>-attempt-<N>.md); archive_done (taskIds?) appends eligible Done rows to archived.md and removes them from the tracker (default: Done rows with no checkout, no kept branches, and no attached watch). Use set_status For Review only after checks pass.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.taskAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_worker",
        description:
          "Start and steer worker sessions for local project tasks. Actions: spawn (taskId, goal?, doneBar?, constraints?, tag?, form?, repo?, shipPr?, pr?, startPr?, start?, agent?, model? ('provider/model#variant' or object; defaults to task tag mapping / project default / worker agent model / coordinator model), workerName?, approveInitialCommit?) validates the task first, prepares git identity/worktree (a clean shared checkout with the task branch checked out gets a hold/<TASK-ID> branch; a dirty one returns code checkout_blocked with paths; startPr works only for worktree), allocates attempt token and task-first worker name (for example 'GRA-35 (W-38) Depth pass'), builds the kickoff (including slice branches for joins), creates the child session, and starts it. If model is omitted, the task tag mapping then project default worker model are used when set, then the worker agent's configured model, otherwise the coordinator session's model is inherited; the effective model is saved for replacements (replacements also pick up current project/tag defaults when model is omitted). Worker summaries report the effective model. A failed spawn rolls back task edits and the worker number. steer (taskId, message, kind?: 'corrective'|'resume'|'answer', replace?: boolean, model?, workerName?) sends the next attempt to the current worker; corrective steers increment redirects and replace the worker after two, while answer/resume clear owner questions or archive/stop state. Steer and answer are refused while the project is archived or owner-stopped, while the task is waiting on the owner, while a result is being processed, or when closed; unarchive/continue first. replace works like steer with replace=true (message is optional and defaults to a continuation instruction); model is honored only on spawn/replace and is refused on a non-replacing steer. A replacement never inherits the previous worker's done file; a failed replacement leaves an interrupted running worker recorded as stopped. A stacked child task whose parent merged (or was merged locally) gets retarget instructions with the correct remote/base branch on its next steer, or in its initial kickoff if spawned later; the pending flag clears once those instructions are delivered. result/get (taskId) returns the task and full report. If steer fails on a resume/answer it falls back to a fresh worker.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.workerAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_watch",
        description:
          "Manage plugin-owned local timers: PR keep-ready watches, subscriptions, and one-off reports. Actions: list; add_pr (taskId, pr, repo?, interval? default 15 minutes); add_subscription (label or name, prompt, trigger: {type:'every', every:'15 minutes'} | {type:'cron', cron:'0 9 * * 1-5', tz?} | {type:'at', at:'in 20 minutes'|ISO}, taskId?, pr?, expires?); pause (id) pauses as the owner; resume (id); remove (id); set_report (at?, planFile?) validates at before replacing any report timer, marks overnight in effect, and optionally arms a one-off report timer; clear_report removes overnight and report timers. Adding or changing watches is refused while the project is archived or owner-stopped. Subscription expiry is scheduled at the expiry time so it ends without running the prompt, and a prompt due before expiry is still delivered if its retry crosses the expiry. Every synthetic wake text starts with 'oc-local-project wake:'; subscription wake text has a short header followed by the stored prompt. Timers live while OpenCode runs; missed slots fire once late when the plugin loads, each plugin location re-scans periodically, and failed delivery keeps the exact wake and retries about once a minute without losing one-off, report, or worker-completion wakes.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.watchAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_pr",
        description:
          "Check and merge a task's pull request like the ready workflow. Actions: sync (taskId, pr?, repo?, allowNoChecks?) checks PR state and draft status, picks the local git remote matching the GitHub repo gh resolves, fetches base and head into unique temporary refs, runs git merge-tree, compares failing checks with the exact fetched base commit (all completed same-workflow Actions runs on that commit plus paginated commit check-runs/statuses for non-Actions checks; cancelled checks are non-blocking; failed comparisons are reported unclassified and never steered), checks unresolved review threads for a reply by the PR author or the authenticated viewer after the last non-author comment (paginated), and steers the worker once per new failure token or head. A CLOSED PR removes keep-ready watches and stops; a MERGED PR observed during sync (for example after a merge queue or an external merge) is recorded as merged, removes keep-ready watches, and marks children for retargeting. Conflict and failure redirects count per worker across heads; the second PR-sync redirect replaces the worker and resets the count. Concurrent syncs for a task are serialized. Returns merge and CI status as separate facts and ready:true only when the PR is open and not draft, merge is clean, CI has no PR-only failures/unclassified failures and no pending checks (unless noChecksReported is allowed with allowNoChecks:true for a repo with no CI), and every unresolved thread has a reply. merge (taskId, method?: 'merge'|'squash'|'rebase', allowNoChecks?) runs sync first, requires For Review, re-reads the PR head/state, merges with --match-head-commit pinned to the checked head, and confirms GitHub reports MERGED; a merge-queue/auto-merge exit 0 returns {merged:false, queued:true} and keeps the task and watches as they are. A confirmed merge marks child tasks whose parentId is this task for retargeting on their next steer. merge_local (taskId, baseBranch?) merges a For Review worktree task's coord/<TASK-ID> branch into the clean shared checkout's current branch (or baseBranch) without a PR; tasks with a recorded PR are refused, git merge-tree is preflighted against explicit refs before the shared checkout is switched, conflicts are returned without changing state or the checked-out branch, the original branch is restored after a merge into a different baseBranch, and children are marked for local retargeting. The coordinator decides whether to merge; never merge when the owner asked to do it themselves.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.prAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_cleanup",
        description:
          "Clean finished worktrees, merged coord/hold branches, stale recovery directories, and dead extra workspaces. Args: slug?, baseBranch?, forceWorktrees? (owner agreed to force clean worktrees; dirty worktrees with uncommitted work are never force-removed), confirmBranches? (owner agreed to delete unmerged branches), staleDirs?: string[] (owner agreed to remove these reported .stale directories), removeWorkspaces?: string[] (owner explicitly asked to remove these extra workspaces; path matching is case-insensitive on Windows). Active tasks (Queued, In Progress, For Review) are protected; the tool reports everything it removed or kept and why.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.cleanupAction(caller, args)),
      })
    })

    try {
      await service.retryPendingNotifications()
    } catch (err) {
      console.error("[oc-local-project] initial notification retry error:", err)
    }
    await syncTimers()
    periodicHandle = setInterval(() => {
      void periodicSweep()
    }, 20_000)
    ;(periodicHandle as any).unref?.()
    console.log("[oc-local-project] plugin ready")

    return () => {
      eventController.abort()
      disposed = true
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
