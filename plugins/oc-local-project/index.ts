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
  doc: { type: "string" },
  method: { type: "string", enum: ["merge", "squash", "rebase"] },
  baseBranch: { type: "string" },
  forceWorktrees: { type: "boolean" },
  confirmBranches: { type: "boolean" },
  staleDirs: { type: "array", items: { type: "string" } },
  removeWorkspaces: { type: "array", items: { type: "string" } },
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
    const timers = new Map<string, { dueAt: number; handle: any }>()
    let syncBusy = false
    let syncAgain = false

    async function syncTimers(): Promise<void> {
      if (syncBusy) {
        syncAgain = true
        return
      }
      syncBusy = true
      try {
        do {
          syncAgain = false
          const upcoming = await service.upcomingWatches()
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
            const existing = timers.get(key)
            if (existing && existing.dueAt === w.dueAt) continue
            if (existing) clearTimeout(existing.handle)
            const delay = Math.max(0, w.dueAt - Date.now())
            const capped = Math.min(delay, 2_000_000_000)
            const handle = setTimeout(async () => {
              timers.delete(key)
              try {
                if (Date.now() + 1000 < w.dueAt) {
                  await syncTimers()
                  return
                }
                await service.fireTimer(w.slug, w.id, w.dueAt)
              } catch (err) {
                console.error("[oc-local-project] timer error:", err)
              }
              try {
                await syncTimers()
              } catch (err) {
                console.error("[oc-local-project] timer resync error:", err)
              }
            }, capped)
            timers.set(key, { dueAt: w.dueAt, handle })
          }
        } while (syncAgain)
      } catch (err) {
        console.error("[oc-local-project] timer sync error:", err)
      } finally {
        syncBusy = false
        if (syncAgain) {
          syncAgain = false
          setTimeout(() => {
            void syncTimers()
          }, 25)
        }
      }
    }

    await ctx.session.hook("experimental.idle", async (input: any) => {
      try {
        const sid = input?.sessionID
        if (typeof sid === "string" && sid) await service.onIdle(sid)
      } catch (err) {
        console.error("[oc-local-project] idle hook error:", err)
      }
      try {
        await syncTimers()
      } catch {}
    })

    const wrap =
      (fn: (caller: Caller, args: any) => Promise<any>) =>
      async (args: any, context: any) => {
        try {
          const sid = String(context?.sessionID ?? "")
          const fallback = ctx.location?.directory
          const caller = await service.resolveCaller(sid, fallback)
          const result = await fn(caller, args ?? {})
          await syncTimers()
          return { content: JSON.stringify(result, null, 2) }
        } catch (err: any) {
          return { content: JSON.stringify({ ok: false, error: String(err?.message ?? err) }, null, 2) }
        }
      }

    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "oc_lp_project",
        description:
          "Manage a local project store, bindings, and project lifecycle. Actions: list (archived?: boolean) also reports legacy stores that have project.json but no state.json; create (slug, workspace, tasks?: [{title, goal?, doneBar?, constraints?, form?: 'worktree'|'shared', repo?, pr?, shipPr?, joins?}], gitName?, gitEmail?, initGit?); attach (slug?, wake?: boolean) — call at the start of each coordinator turn, wake true for synthetic oc-local-project wake notices; status (slug?) is a true read-only view and does not change coordinator ownership or bindings; import (slug) migrates a legacy project.json/notes.md store into the plugin format, preserving preferences and backing up old notes/handoff; archive / unarchive (slug?); stop / continue (owner stop and resume, slug?); add_workspace / remove_workspace (path); write_bindings (slug?). The plugin owns state.json, notes.md, handoff.md, task records, timers, and worker lifecycle.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.projectAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_task",
        description:
          "Inspect and update tasks in a local project. Actions: list; get (taskId) returns the task, worker state, pending done line, report, and reportFile; create (tasks: [{title, goal?, doneBar?, constraints?, form?, repo?, pr?, shipPr?, joins?, parentId?}]); update (taskId, patch: {title?, goal?, doneBar?, constraints?, form?, repo?, pr?, shipPr?, doc?, joins?, parentId?}); set_status (taskId, status: 'For Review'|'Done'|'Canceled'); answer (taskId, answer) resumes a worker with the owner's answer or records a non-worker decision; add_decision (text). Use set_status For Review only after checks pass.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.taskAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_worker",
        description:
          "Start and steer worker sessions for local project tasks. Actions: spawn (taskId, goal?, doneBar?, constraints?, form?, repo?, shipPr?, pr?, startPr?, start?, agent?, model?, workerName?, approveInitialCommit?) prepares git identity/worktree, allocates attempt token and worker name, builds the kickoff, creates the child session, and starts it. If model is omitted, the worker agent's configured model is used when present, otherwise the coordinator session's model is inherited; the effective model is saved for replacements. steer (taskId, message, kind?: 'corrective'|'resume'|'answer', replace?: boolean, workerName?) sends the next attempt to the current worker; corrective steers increment redirects and replace the worker after two, while answer/resume clear owner questions or archive/stop state. Steer and answer are refused while the project is archived or owner-stopped; unarchive/continue first. replace works like steer with replace=true; a failed replacement leaves an interrupted running worker recorded as stopped, not silently running. result/get (taskId) returns the task and full report. If steer fails on a resume/answer it falls back to a fresh worker.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.workerAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_watch",
        description:
          "Manage plugin-owned local timers: PR keep-ready watches, subscriptions, and one-off reports. Actions: list; add_pr (taskId, pr, repo?, interval? default 15 minutes); add_subscription (label or name, prompt, trigger: {type:'every', every:'15 minutes'} | {type:'cron', cron:'0 9 * * 1-5', tz?} | {type:'at', at:'in 20 minutes'|ISO}, taskId?, pr?, expires?); pause (id, by?: 'owner'|'stop'|'archive'); resume (id); remove (id); set_report (at?, planFile?) marks overnight in effect and optionally arms a one-off report timer; clear_report removes overnight and report timers. Subscription expiry is scheduled at the expiry time so it ends without running the prompt. Every synthetic wake text starts with 'oc-local-project wake:'; subscription wake text has a short header followed by the stored prompt. Timers run locally while OpenCode runs; missed slots fire once late when the plugin loads, and failed synthetic delivery is retried about once a minute without losing one-off/report wakes.",
        options: { permission: "oc_lp" },
        input: inputSchema(),
        execute: wrap((caller, args) => service.watchAction(caller, args)),
      })
      editor.add({
        name: "oc_lp_pr",
        description:
          "Check and merge a task's pull request like the ready workflow. Actions: sync (taskId, pr?, repo?, allowNoChecks?) checks PR state and draft status, fetches base and head, runs git merge-tree, compares failing CI with same-workflow jobs from the base branch's run on the exact fetched base commit, checks unresolved review threads for a PR-author reply after the last non-author comment (paginated), and steers the worker once per new failure token or head, replacing the worker after two redirects. It returns merge and CI status as separate facts and ready:true only when the PR is open and not draft, merge is clean, CI has no PR-only failures and no pending checks (unless noChecksReported is allowed with allowNoChecks:true for a repo with no CI), and every unresolved thread has a PR-author reply. merge (taskId, method?: 'merge'|'squash'|'rebase', allowNoChecks?) runs sync first, requires the task to be in For Review, re-reads the PR head/state, and merges with --match-head-commit pinned to the checked head. The coordinator decides whether to merge; never merge when the owner asked to do it themselves.",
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

    await syncTimers()
    console.log("[oc-local-project] plugin ready")

    return () => {
      for (const t of timers.values()) clearTimeout(t.handle)
      timers.clear()
    }
  },
})
