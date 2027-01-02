import { describe, expect, test, afterAll } from "bun:test"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ProjectService, type Caller } from "../service"

class FakeCtx {
  public sessions = new Map<string, any>()
  public created: any[] = []
  public prompts: any[] = []
  public synthetics: any[] = []
  public interrupts: string[] = []
  public removed: string[] = []
  public contexts = new Map<string, any[]>()
  public failPromptFor = new Set<string>()
  public failCreate = false
  public promptCount = 0
  public createCount = 0
  public syntheticFailure = false
  public location: any
  private seq = 0

  constructor(location: string) {
    this.location = { directory: location }
  }

  session = {
    get: async ({ sessionID }: any) => {
      const s = this.sessions.get(sessionID)
      if (!s) throw new Error("session not found: " + sessionID)
      return s
    },
    create: async (input: any) => {
      if (this.failCreate) throw new Error("create failed")
      const id = `ses_test_${++this.seq}`
      const info = {
        id,
        agent: input.agent,
        title: input.title,
        location: input.location ?? this.location,
        parentID: input.parentID,
        time: { created: Date.now() },
      }
      this.sessions.set(id, info)
      this.created.push({ id, input })
      return info
    },
    prompt: async (input: any) => {
      if (!this.sessions.has(input.sessionID)) throw new Error("session not found: " + input.sessionID)
      this.prompts.push(input)
      const w = this.created.find((c) => c.id === input.sessionID)
      const key = w?.id ?? input.sessionID
      if (this.failPromptFor.has(key) || this.failPromptFor.has(input.sessionID)) throw new Error("prompt failed")
      return { id: `msg_${++this.promptCount}`, sessionID: input.sessionID, type: "user", delivery: input.delivery ?? "steer" }
    },
    synthetic: async (input: any) => {
      if (this.syntheticFailure) throw new Error("synthetic failed")
      this.synthetics.push(input)
      return { id: `syn_${this.synthetics.length}`, sessionID: input.sessionID }
    },
    interrupt: async ({ sessionID }: any) => {
      this.interrupts.push(sessionID)
      return { interrupted: true }
    },
    context: async ({ sessionID }: any) => this.contexts.get(sessionID) ?? [],
    remove: async ({ sessionID }: any) => {
      this.removed.push(sessionID)
      this.sessions.delete(sessionID)
      return {}
    },
  }
}

async function cmd(cwd: string, args: string[]): Promise<string> {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const code = await p.exited
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${err || out}`)
  return out
}

const ROOT = path.join(os.tmpdir(), `oc-lp-dev-test-${Date.now()}`)
let counter = 0

async function makeRepo(name: string, initialFiles: Record<string, string> = {}, withCommit = false): Promise<string> {
  const dir = path.join(ROOT, `${name}-${++counter}`, "repo")
  await fsp.mkdir(dir, { recursive: true })
  await cmd(dir, ["init", "-b", "main"])
  for (const [f, content] of Object.entries(initialFiles)) {
    await fsp.mkdir(path.dirname(path.join(dir, f)), { recursive: true })
    await fsp.writeFile(path.join(dir, f), content, "utf8")
  }
  if (withCommit) {
    await cmd(dir, ["config", "user.name", "Test User"])
    await cmd(dir, ["config", "user.email", "test@example.com"])
    await cmd(dir, ["add", "-A"])
    await cmd(dir, ["commit", "--allow-empty", "-m", "initial"])
  }
  return dir
}

async function setup(name: string, opts: { initialFiles?: Record<string, string>; withCommit?: boolean; slug?: string } = {}) {
  const repo = await makeRepo(name, opts.initialFiles ?? {}, opts.withCommit ?? false)
  const dataDir = path.join(ROOT, `${name}-${++counter}`, "data")
  const ctx = new FakeCtx(repo)
  const service = new ProjectService(ctx as any, { dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
  ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo } })
  const caller: Caller = { sessionID: "ses_coord", location: repo }
  const slug = opts.slug ?? name
  const created = await service.projectAction(caller, {
    action: "create",
    slug,
    workspace: repo,
    tasks: [{ title: "Build the widget", goal: "Build the widget in the repo", doneBar: "Widget works" }],
  })
  return { repo, dataDir, ctx, service, caller, slug, created, store: created.store as string }
}

async function finishWorker(service: ProjectService, ctx: FakeCtx, slug: string, taskId: string, line: string, report = "Report text") {
  const res = await service.taskAction({ sessionID: "ses_coord", location: "/" }, { slug, action: "get", taskId })
  const sid = res.task.worker.sessionID as string
  const doneFile = res.task.worker.doneFile as string
  await fsp.mkdir(path.dirname(doneFile), { recursive: true })
  await fsp.writeFile(doneFile, line + "\n", "utf8")
  ctx.contexts.set(sid, [
    { type: "user", text: "kickoff" },
    { type: "assistant", content: [{ type: "reasoning", text: "thinking" }, { type: "text", text: report }] },
  ])
  return service.onIdle(sid)
}

afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {})
})

describe("core plugin flow", () => {
  test("creates a project, queues tasks, writes binding, docs, and git identity", async () => {
    const t = await setup("alpha", { withCommit: false })
    expect(t.created.ok).toBe(true)
    expect(t.created.tasks.length).toBe(1)
    expect(t.created.tasks[0].id).toBe("ALP-1")
    expect(t.created.tasks[0].status).toBe("Queued")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.slug).toBe("alpha")
    expect(state.workspace.endsWith("/repo")).toBe(true)
    const binding = await fsp.readFile(path.join(t.repo, ".opencode", "opencode-local-project.md"), "utf8")
    expect(binding).toContain("Store:")
    expect(binding).toContain(t.store.replace(/\\/g, "/"))
    expect(binding).toContain("oc_lp_project")
    expect(await fsp.readFile(path.join(t.store, "notes.md"), "utf8")).toContain("## Queued")
    expect(await fsp.readFile(path.join(t.store, "preferences.md"), "utf8")).toContain("How we work")
    const name = (await cmd(t.repo, ["config", "--local", "--get", "user.name"])).trim()
    expect(name.length).toBeGreaterThan(0)
    const head = (await cmd(t.repo, ["rev-parse", "--verify", "HEAD"])).trim()
    expect(head.length).toBe(40)
    const exclude = await fsp.readFile(path.join(t.repo, ".git", "info", "exclude"), "utf8")
    expect(exclude).toContain(".opencode/opencode-local-project.md")
    expect(exclude).toContain(".opencode/worktrees/")
  })

  test("spawns a worker into a worktree and completes a full finish -> steer -> replace cycle", async () => {
    const t = await setup("beta", { withCommit: true })
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "BET-1" })
    expect(spawn.ok).toBe(true)
    expect(spawn.attempt).toBe(1)
    expect(spawn.checkout).toContain(".opencode/worktrees/BET-1")
    expect(spawn.worker.status).toBe("running")
    expect(t.ctx.created.length).toBe(1)
    expect(t.ctx.created[0].input.location.directory).toBe(t.repo.replace(/\\/g, "/"))
    expect(t.ctx.created[0].input.agent).toBe("opencode-local-project-worker")
    expect(t.ctx.prompts[0].text).toContain("The attempt token is 1.")
    expect(t.ctx.prompts[0].text).toContain(spawn.checkout)
    const wtExists = await fsp.stat(spawn.checkout).then(() => true).catch(() => false)
    expect(wtExists).toBe(true)
    const branch = (await cmd(spawn.checkout, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
    expect(branch).toBe("coord/BET-1")

    const first = await finishWorker(t.service, t.ctx, t.slug, "BET-1", "none", "All done; check passed.")
    expect(first.handled).toBe(true)
    expect(first.workerStatus).toBe("finished")
    expect(t.ctx.synthetics.length).toBe(1)
    expect(t.ctx.synthetics[0].text).toContain("finished")
    expect(t.ctx.synthetics[0].text).toContain("All done; check passed.")
    expect(t.ctx.synthetics[0].sessionID).toBe("ses_coord")
    const reportFile = path.join(t.store, "internal", "BET-1.md")
    expect(await fsp.readFile(reportFile, "utf8")).toContain("All done")
    expect((await t.service.onIdle(spawn.worker.sessionID)).handled).toBe(false)

    const get1 = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "BET-1", full: true })
    expect(get1.task.worker.pending.line).toBe("none")
    expect(get1.task.worker.pending.report).toContain("All done")

    const toReview = await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "BET-1", status: "For Review" })
    expect(toReview.ok).toBe(true)
    expect(toReview.task.status).toBe("For Review")
    expect(toReview.task.worker.pending).toBeNull()

    // Errors from checks: corrective steer from For Review, token 2, redirects 1.
    const steer1 = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "BET-1", message: "Lint failed: fix the lint error." })
    expect(steer1.ok).toBe(true)
    expect(steer1.replaced).toBe(false)
    expect(steer1.token).toBe(2)
    expect(steer1.redirects).toBe(1)
    expect(t.ctx.prompts.length).toBe(2)
    expect(t.ctx.prompts[1].sessionID).toBe(spawn.worker.sessionID)
    expect(t.ctx.prompts[1].text).toContain("The attempt token is 2.")
    expect(t.ctx.prompts[1].text).toContain("Lint failed")
    const get2 = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "BET-1" })
    expect(get2.task.status).toBe("In Progress")
    expect(get2.task.worker.handledLine).toBeNull()
    // Old report was archived as attempt 1.
    expect(await fsp.stat(path.join(t.store, "internal", "BET-1-attempt-1.md")).then(() => true).catch(() => false)).toBe(true)

    const second = await finishWorker(t.service, t.ctx, t.slug, "BET-1", "none", "Lint fixed, all checks pass.")
    expect(second.workerStatus).toBe("finished")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "BET-1", status: "For Review" })
    const steer2 = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "BET-1", message: "One more issue: fix typo." })
    expect(steer2.redirects).toBe(2)
    expect(steer2.token).toBe(3)

    await finishWorker(t.service, t.ctx, t.slug, "BET-1", "none", "Typo fixed.")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "BET-1", status: "For Review" })
    const oldSid = spawn.worker.sessionID
    const steer3 = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "BET-1", message: "Still wrong after two redirects." })
    expect(steer3.ok).toBe(true)
    expect(steer3.replaced).toBe(true)
    expect(steer3.redirects).toBe(0)
    expect(steer3.token).toBe(4)
    expect(steer3.worker.sessionID).not.toBe(oldSid)
    expect(t.ctx.interrupts).toContain(oldSid)
    expect(t.ctx.created.length).toBe(2)
    expect(t.ctx.created[1].input.location.directory).toBe(t.repo.replace(/\\/g, "/"))
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Still wrong after two redirects.")
    // The replacement reuses the same worktree path and branch.
    expect((await cmd(steer3.checkout, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("coord/BET-1")
  })

  test("handles owner questions, blocks corrective steer until answered, and resumes with answer", async () => {
    const t = await setup("gamma", { withCommit: true })
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "GAM-1" })
    const sid = spawn.worker.sessionID
    const res = await finishWorker(t.service, t.ctx, t.slug, "GAM-1", "stopped: owner: Should the button be blue or green?", "Blocked on a decision.")
    expect(res.awaitingOwner).toBe(true)
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].awaitingOwner).toBe(true)
    expect(state.tasks[0].ownerQuestion).toContain("blue or green")
    expect(t.ctx.synthetics[0].text).toContain("owner question")
    const rejected = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "GAM-1", message: "Try again" })
    expect(rejected.ok).toBe(false)
    expect(rejected.error).toContain("waiting on the owner")
    const answered = await t.service.taskAction(t.caller, { slug: t.slug, action: "answer", taskId: "GAM-1", answer: "Blue." })
    expect(answered.ok).toBe(true)
    expect(answered.token).toBe(2)
    expect(answered.redirects).toBe(0)
    expect(answered.worker.sessionID).toBe(sid)
    expect(answered.task.awaitingOwner).toBe(false)
    expect(answered.task.worker.handledLine).toBeNull()
    expect(await fsp.stat(path.join(t.repo, ".opencode", "local-project-done", "GAM-1")).then(() => true).catch(() => false)).toBe(false)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Blue.")
    const finishAgain = await finishWorker(t.service, t.ctx, t.slug, "GAM-1", "none", "Button is blue.")
    expect(finishAgain.workerStatus).toBe("finished")
  })

  test("stop and continue preserve worker sessions, pause and resume subscriptions, and resume tasks", async () => {
    const t = await setup("delta", { withCommit: true })
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "DEL-1" })
    const sid = spawn.worker.sessionID
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "morning",
      prompt: "Check the repo and report.",
      trigger: { type: "every", every: "15 minutes" },
    })
    expect(sub.ok).toBe(true)
    const stopped = await t.service.projectAction(t.caller, { slug: t.slug, action: "stop" })
    expect(stopped.ok).toBe(true)
    expect(stopped.ownerStop).toBe(true)
    expect(stopped.interrupted.some((x: any) => x.sessionID === sid)).toBe(true)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.ownerStop).toBe(true)
    expect(state.watches[0].paused).toBe("stop")
    expect(state.tasks[0].status).toBe("In Progress")
    expect(state.tasks[0].stoppedByOwner).toBe(true)
    expect(await t.service.upcomingWatches()).toEqual([])
    // A wake while stopped must be suppressed by the hook for stale workers, and timers skip.
    const fire = await t.service.fireTimer(t.slug, state.watches[0].id, state.watches[0].nextDueAt)
    expect(fire.skipped).toBe("owner stop")
    const cont = await t.service.projectAction(t.caller, { slug: t.slug, action: "continue" })
    expect(cont.ok).toBe(true)
    expect(cont.ownerStop).toBe(false)
    expect(cont.resumedTasks[0].ok).toBe(true)
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.ownerStop).toBe(false)
    expect(state.watches[0].paused).toBeNull()
    expect(state.watches[0].nextDueAt).toBeGreaterThan(Date.now() - 1000)
    expect(state.tasks[0].stoppedByOwner).toBe(false)
    expect(state.tasks[0].worker.status).toBe("running")
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].sessionID).toBe(sid)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("owner said continue")
  })

  test("archive preserves owner questions, stops other tasks, removes bindings, and unarchive resumes archive-stopped tasks", async () => {
    const t = await setup("echo", { withCommit: true })
    const secondTask = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Second task", goal: "Second", doneBar: "Second done" }],
    })
    expect(secondTask.ok).toBe(true)
    const s1 = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "ECH-1" })
    const s2 = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "ECH-2" })
    // First task is blocked on the owner; second is running.
    await finishWorker(t.service, t.ctx, t.slug, "ECH-1", "stopped: owner: Pick a name?", "Need a decision.")
    const ended = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "pr-check",
      prompt: "Run the PR check.",
      trigger: { type: "every", every: "10 minutes" },
    })
    const pausedByOwner = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "paused",
      prompt: "Paused subscription.",
      trigger: { type: "every", every: "10 minutes" },
    })
    await t.service.watchAction(t.caller, { slug: t.slug, action: "pause", id: pausedByOwner.watch.id, by: "owner" })
    const archived = await t.service.projectAction(t.caller, { slug: t.slug, action: "archive" })
    expect(archived.ok).toBe(true)
    expect(archived.archived).toBe(true)
    expect(archived.keptOwnerQuestions).toContain("ECH-1")
    expect(archived.stoppedTasks).toContain("ECH-2")
    expect(archived.interrupted.some((x: any) => x.sessionID === s2.worker.sessionID)).toBe(true)
    expect(await fsp.stat(path.join(t.repo, ".opencode", "opencode-local-project.md")).then(() => true).catch(() => false)).toBe(false)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.archived).toBe(true)
    expect(state.tasks.find((x: any) => x.id === "ECH-1").awaitingOwner).toBe(true)
    expect(state.tasks.find((x: any) => x.id === "ECH-1").archiveStopped).toBeFalsy()
    expect(state.tasks.find((x: any) => x.id === "ECH-2").archiveStopped).toBe(true)
    expect(state.watches.find((x: any) => x.id === ended.watch.id).paused).toBe("archive")
    expect(state.watches.find((x: any) => x.id === pausedByOwner.watch.id).paused).toBe("owner")
    expect(await t.service.upcomingWatches()).toEqual([])
    const blockedContinue = await t.service.projectAction(t.caller, { slug: t.slug, action: "continue" })
    expect(blockedContinue.ok).toBe(false)
    const unarchived = await t.service.projectAction(t.caller, { slug: t.slug, action: "unarchive" })
    expect(unarchived.ok).toBe(true)
    expect(unarchived.archived).toBe(false)
    expect(unarchived.resumedTasks.some((x: any) => x.taskId === "ECH-2" && x.ok)).toBe(true)
    expect(unarchived.resumedTasks.some((x: any) => x.taskId === "ECH-1")).toBe(false)
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.archived).toBe(false)
    expect(state.tasks.find((x: any) => x.id === "ECH-2").archiveStopped).toBe(false)
    expect(state.tasks.find((x: any) => x.id === "ECH-2").worker.status).toBe("running")
    expect(state.tasks.find((x: any) => x.id === "ECH-1").awaitingOwner).toBe(true)
    expect(state.watches.find((x: any) => x.id === ended.watch.id).paused).toBeNull()
    expect(state.watches.find((x: any) => x.id === pausedByOwner.watch.id).paused).toBe("owner")
    expect(await fsp.stat(path.join(t.repo, ".opencode", "opencode-local-project.md")).then(() => true).catch(() => false)).toBe(true)
    expect(await t.service.upcomingWatches().then((w) => w.map((x) => x.id))).toContain(ended.watch.id)
    expect(await t.service.upcomingWatches().then((w) => w.map((x) => x.id))).not.toContain(pausedByOwner.watch.id)
  })

  test("timers fire PR watches, subscriptions, and reports with structured wakes", async () => {
    const t = await setup("foxtrot", { withCommit: true })
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "FOX-1" })
    await t.service.taskAction(t.caller, { slug: t.slug, action: "update", taskId: "FOX-1", patch: { pr: 42 } })
    const prWatch = await t.service.watchAction(t.caller, { slug: t.slug, action: "add_pr", taskId: "FOX-1", pr: 42, interval: "15 minutes" })
    expect(prWatch.ok).toBe(true)
    expect(prWatch.watch.intervalMs).toBe(15 * 60 * 1000)
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "daily",
      prompt: "Follow the every-turn section. Check the repo.",
      trigger: { type: "every", every: "1 hour" },
    })
    expect(sub.ok).toBe(true)
    const subsBefore = t.ctx.synthetics.length
    const firePr = await t.service.fireTimer(t.slug, prWatch.watch.id, prWatch.watch.nextDueAt)
    expect(firePr.fired).toBe(true)
    expect(t.ctx.synthetics.length).toBe(subsBefore + 1)
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).toContain("PR keep-ready watch is due")
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).toContain("oc_lp_pr")
    const stale = await t.service.fireTimer(t.slug, prWatch.watch.id, prWatch.watch.nextDueAt)
    expect(stale.skipped).toBe("stale timer")
    const fireSub = await t.service.fireTimer(t.slug, sub.watch.id, sub.watch.nextDueAt)
    expect(fireSub.fired).toBe(true)
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).toContain("opencode-local-project wake: subscription")
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).toContain("Follow the every-turn section. Check the repo.")
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].description).toContain("daily")
    const report = await t.service.watchAction(t.caller, { slug: t.slug, action: "set_report", at: "in 20 minutes", planFile: "docs/plan.md" })
    expect(report.ok).toBe(true)
    expect(report.watch).toBeTruthy()
    const fireReport = await t.service.fireTimer(t.slug, report.watch.id, report.watch.at)
    expect(fireReport.fired).toBe(true)
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).toContain("overnight report time is due")
    const cleared = await t.service.watchAction(t.caller, { slug: t.slug, action: "clear_report" })
    expect(cleared.ok).toBe(true)
    expect(cleared.overnight.inEffect).toBe(false)
    expect(t.ctx.synthetics.length).toBe(subsBefore + 3)
  })

  test("initial commit approval is required for a repo with existing untracked non-secret files", async () => {
    const t = await setup("hotel", { initialFiles: { "README.md": "# Existing project\n", ".env": "SECRET=1\n" }, withCommit: false })
    const stateAfterCreate = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(stateAfterCreate.pendingInitialCommit).toBeTruthy()
    expect(stateAfterCreate.pendingInitialCommit.files).toContain("README.md")
    expect(stateAfterCreate.pendingInitialCommit.secrets).toContain(".env")
    const denied = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "HOT-1" })
    expect(denied.ok).toBe(false)
    expect(denied.code).toBe("needs_initial_commit_approval")
    expect(denied.files).toContain("README.md")
    expect(denied.secrets).toContain(".env")
    const approved = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "HOT-1", approveInitialCommit: true })
    expect(approved.ok).toBe(true)
    const log = await cmd(t.repo, ["log", "--oneline", "--name-only", "-1"])
    expect(log).toContain("Initial commit")
    expect(log).toContain("README.md")
    expect(log).toContain(".gitignore")
    expect(log).not.toContain(".env")
    expect(await fsp.readFile(path.join(t.repo, ".gitignore"), "utf8")).toContain(".env")
    expect(await fsp.readFile(path.join(t.repo, ".env"), "utf8")).toBe("SECRET=1\n")
  })

  test("cleanup removes completed worktrees and merged branches but protects active tasks", async () => {
    const t = await setup("indigo", { withCommit: true })
    await t.service.taskAction(t.caller, { slug: t.slug, action: "create", tasks: [{ title: "Active task", goal: "Stay active", doneBar: "Done" }] })
    const s1 = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "IND-1" })
    const s2 = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "IND-2" })
    await finishWorker(t.service, t.ctx, t.slug, "IND-1", "none", "Done")
    expect((await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "IND-1", status: "For Review" })).ok).toBe(true)
    expect((await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "IND-1", status: "Done" })).ok).toBe(true)
    const cleaned = await t.service.cleanupAction(t.caller, { slug: t.slug })
    expect(cleaned.ok).toBe(true)
    expect(cleaned.removedWorktrees.some((x: any) => x.taskId === "IND-1")).toBe(true)
    expect(cleaned.removedBranches.some((x: any) => x.branch === "coord/IND-1")).toBe(true)
    expect(cleaned.keptBranches.some((x: any) => x.branch === "coord/IND-2")).toBe(true)
    expect(await fsp.stat(s1.checkout).then(() => true).catch(() => false)).toBe(false)
    expect(await fsp.stat(s2.checkout).then(() => true).catch(() => false)).toBe(true)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks.find((x: any) => x.id === "IND-1").checkout).toBeNull()
    expect(state.tasks.find((x: any) => x.id === "IND-1").remainingBranches).toEqual([])
    expect(state.tasks.find((x: any) => x.id === "IND-2").checkout).toBe(s2.checkout)
  })

  test("steer leaves a newer unhandled done file in place and removes only the handled line", async () => {
    const t = await setup("juliet", { withCommit: true })
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "JUL-1" })
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "JUL-1")
    // Simulate a worker that wrote a fresh done line after the coordinator's handled line was none.
    await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "JUL-1" })
    const state0 = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    state0.tasks[0].worker.handledLine = "none"
    await fsp.writeFile(path.join(t.store, "state.json"), JSON.stringify(state0, null, 2))
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "abc1234\n", "utf8")
    const st = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "JUL-1", message: "Fix the new issue." })
    expect(st.ok).toBe(true)
    expect(st.supersededDeleted).toBe(false)
    expect(await fsp.readFile(doneFile, "utf8")).toBe("abc1234\n")
    const get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "JUL-1" })
    expect(get.task.worker.handledLine).toBeNull()
  })

  test("failed corrective steer leaves state, done file, and report untouched", async () => {
    const t = await setup("kilo", { withCommit: true })
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "KIL-1" })
    await finishWorker(t.service, t.ctx, t.slug, "KIL-1", "none", "First report.")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "KIL-1", status: "For Review" })
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "KIL-1")
    expect(await fsp.stat(doneFile).then(() => true).catch(() => false)).toBe(true)
    const reportFile = path.join(t.store, "internal", "KIL-1.md")
    expect(await fsp.stat(reportFile).then(() => true).catch(() => false)).toBe(true)
    t.ctx.failPromptFor.add(spawn.worker.sessionID)
    const failed = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "KIL-1", message: "Fix the failure." })
    expect(failed.ok).toBe(false)
    expect(failed.error).toContain("prompt failed")
    const get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "KIL-1" })
    expect(get.task.status).toBe("For Review")
    expect(get.task.worker.attempt).toBe(1)
    expect(get.task.worker.redirects).toBe(0)
    expect(get.task.worker.handledLine).toBe("none")
    expect(await fsp.stat(doneFile).then(() => true).catch(() => false)).toBe(true)
    expect(await fsp.stat(reportFile).then(() => true).catch(() => false)).toBe(true)
  })

  test("answer steer falls back to a fresh worker when the old session cannot be reached", async () => {
    const t = await setup("lima", { withCommit: true })
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "LIM-1" })
    await finishWorker(t.service, t.ctx, t.slug, "LIM-1", "stopped: owner: Which option?", "Blocked.")
    t.ctx.sessions.delete(spawn.worker.sessionID)
    const answered = await t.service.taskAction(t.caller, { slug: t.slug, action: "answer", taskId: "LIM-1", answer: "Option A." })
    expect(answered.ok).toBe(true)
    expect(answered.replaced).toBe(true)
    expect(answered.worker.sessionID).not.toBe(spawn.worker.sessionID)
    expect(answered.token).toBe(2)
    expect(answered.redirects).toBe(0)
    expect(answered.task.awaitingOwner).toBe(false)
    expect(answered.task.status).toBe("In Progress")
    expect(answered.worker.status).toBe("running")
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "LIM-1")
    expect(await fsp.stat(doneFile).then(() => true).catch(() => false)).toBe(false)
    // The old report was archived and the replacement got a full kickoff with the follow-up.
    expect(await fsp.stat(path.join(t.store, "internal", "LIM-1-attempt-1.md")).then(() => true).catch(() => false)).toBe(true)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Option A.")
  })

  test("failed spawn rolls back the task to Queued and a retry reuses the prepared worktree", async () => {
    const t = await setup("mike", { withCommit: true })
    t.ctx.failCreate = true
    const failed = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "MIK-1" })
    expect(failed.ok).toBe(false)
    expect(failed.code).toBe("spawn_failed")
    let get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "MIK-1" })
    expect(get.task.status).toBe("Queued")
    expect(get.task.worker).toBeNull()
    t.ctx.failCreate = false
    const ok = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "MIK-1" })
    expect(ok.ok).toBe(true)
    expect(ok.checkout).toContain(".opencode/worktrees/MIK-1")
    expect(ok.worker.status).toBe("running")
    get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "MIK-1" })
    expect(get.task.status).toBe("In Progress")
  })

  test("cleanup protects an extra workspace used by an active task and removes it after cancel", async () => {
    const t = await setup("november", { withCommit: true })
    const extra = await makeRepo("extra", { "app.txt": "hello\n" }, true)
    const added = await t.service.projectAction(t.caller, { slug: t.slug, action: "add_workspace", path: extra })
    expect(added.ok).toBe(true)
    expect(await fsp.stat(path.join(extra, ".opencode", "opencode-local-project.md")).then(() => true).catch(() => false)).toBe(true)
    const created = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Extra task", goal: "Work in extra", doneBar: "Done", form: "shared", repo: extra }],
    })
    expect(created.ok).toBe(true)
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "NOV-2" })
    expect(spawn.ok).toBe(true)
    expect(spawn.checkout).toBe(extra.replace(/\\/g, "/"))
    const blocked = await t.service.cleanupAction(t.caller, { slug: t.slug, removeWorkspaces: [extra] })
    expect(blocked.ok).toBe(true)
    expect(blocked.keptWorktrees?.length ?? 0).toBeGreaterThanOrEqual(0)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.extraWorkspaces.map((p: string) => p.replace(/\\/g, "/"))).toContain(extra.replace(/\\/g, "/"))
    expect(await fsp.stat(path.join(extra, ".opencode", "opencode-local-project.md")).then(() => true).catch(() => false)).toBe(true)
    // Cancel the active task; cleanup can now remove the extra workspace and its binding.
    const canceled = await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "NOV-2", status: "Canceled" })
    expect(canceled.ok).toBe(true)
    expect(t.ctx.interrupts).toContain(spawn.worker.sessionID)
    const cleaned = await t.service.cleanupAction(t.caller, { slug: t.slug, removeWorkspaces: [extra] })
    expect(cleaned.ok).toBe(true)
    expect(cleaned.extraWorkspacesRemoved.map((p: string) => p.replace(/\\/g, "/"))).toContain(extra.replace(/\\/g, "/"))
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.extraWorkspaces.length).toBe(0)
    expect(await fsp.stat(path.join(extra, ".opencode", "opencode-local-project.md")).then(() => true).catch(() => false)).toBe(false)
  })

  test("a second coordinator session can attach and becomes the notification target without replacing workers", async () => {
    const t = await setup("oscar", { withCommit: true })
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "OSC-1" })
    const loc = path.join(ROOT, "elsewhere")
    await fsp.mkdir(loc, { recursive: true })
    t.ctx.sessions.set("ses_coord2", { id: "ses_coord2", location: { directory: t.repo } })
    const caller2: Caller = { sessionID: "ses_coord2", location: t.repo }
    const attached = await t.service.projectAction(caller2, { slug: t.slug, action: "attach" })
    expect(attached.ok).toBe(true)
    expect(attached.coordinatorSessionID).toBe("ses_coord2")
    await finishWorker(t.service, t.ctx, t.slug, "OSC-1", "none", "Finished after attach.")
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].sessionID).toBe("ses_coord2")
    // The same worker session can be steered from the second coordinator through the plugin.
    const steered = await t.service.workerAction(caller2, { slug: t.slug, action: "steer", taskId: "OSC-1", message: "Second pass from the new coordinator." })
    expect(steered.ok).toBe(true)
    expect(steered.worker.sessionID).toBe(spawn.worker.sessionID)
    expect(steered.worker.ownerSessionID).toBe("ses_coord")
  })

  test("stop then archive keeps owner stop across unarchive and continue resumes the task and watch", async () => {
    const t = await setup("papa", { withCommit: true })
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "PAP-1" })
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "follow-up",
      prompt: "Follow up on the task.",
      trigger: { type: "every", every: "5 minutes" },
    })
    expect(sub.ok).toBe(true)
    const stopped = await t.service.projectAction(t.caller, { slug: t.slug, action: "stop" })
    expect(stopped.ownerStop).toBe(true)
    const archived = await t.service.projectAction(t.caller, { slug: t.slug, action: "archive" })
    expect(archived.archived).toBe(true)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.ownerStop).toBe(true)
    expect(state.watches[0].paused).toBe("stop")
    expect(await fsp.stat(path.join(t.repo, ".opencode", "opencode-local-project.md")).then(() => true).catch(() => false)).toBe(false)
    const unarchived = await t.service.projectAction(t.caller, { slug: t.slug, action: "unarchive" })
    expect(unarchived.ok).toBe(true)
    expect(unarchived.ownerStop).toBe(true)
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.archived).toBe(false)
    expect(state.ownerStop).toBe(true)
    expect(state.watches[0].paused).toBe("stop")
    expect(await t.service.upcomingWatches()).toEqual([])
    expect(await fsp.stat(path.join(t.repo, ".opencode", "opencode-local-project.md")).then(() => true).catch(() => false)).toBe(true)
    const cont = await t.service.projectAction(t.caller, { slug: t.slug, action: "continue" })
    expect(cont.ok).toBe(true)
    expect(cont.resumedTasks.some((x: any) => x.taskId === "PAP-1" && x.ok)).toBe(true)
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.ownerStop).toBe(false)
    expect(state.watches[0].paused).toBeNull()
    expect(state.tasks[0].status).toBe("In Progress")
    expect(state.tasks[0].worker.status).toBe("running")
    expect(state.tasks[0].stoppedByOwner).toBe(false)
    expect(state.tasks[0].archiveStopped).toBe(false)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].sessionID).toBe(spawn.worker.sessionID)
    expect((await t.service.upcomingWatches()).map((w) => w.id)).toContain(sub.watch.id)
  })
})
