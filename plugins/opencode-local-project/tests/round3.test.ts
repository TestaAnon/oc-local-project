import { describe, expect, test, afterAll } from "bun:test"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ProjectService, workerRouteMatches, type Caller } from "../service"
import { nextCronAfter } from "../schedule"

class FakeCtx {
  public sessions = new Map<string, any>()
  public created: any[] = []
  public prompts: any[] = []
  public synthetics: any[] = []
  public interrupts: string[] = []
  public contexts = new Map<string, any[]>()
  public failPromptFor = new Set<string>()
  public failCreate = false
  public syntheticFailure = false
  private seq = 0
  public agent = { list: async () => ({ data: [] as any[] }) }
  session = {
    get: async ({ sessionID }: any) => {
      const s = this.sessions.get(sessionID)
      if (!s) throw new Error("session not found: " + sessionID)
      return s
    },
    create: async (input: any) => {
      if (this.failCreate) throw new Error("create failed")
      const id = `ses_r3_${++this.seq}`
      const info = {
        id,
        agent: input.agent,
        title: input.title,
        model: input.model,
        location: input.location ?? { directory: os.tmpdir() },
        time: { created: Date.now() },
      }
      this.sessions.set(id, info)
      this.created.push({ id, input })
      return info
    },
    prompt: async (input: any) => {
      if (!this.sessions.has(input.sessionID)) throw new Error("session not found: " + input.sessionID)
      this.prompts.push(input)
      if (this.failPromptFor.has(input.sessionID)) throw new Error("prompt failed")
      return { id: `msg_${this.prompts.length}`, sessionID: input.sessionID, type: "user", delivery: input.delivery ?? "steer" }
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

const ROOT = path.join(os.tmpdir(), `oc-lp-r3-test-${Date.now()}`)
let counter = 0
const tempDirs: string[] = []

async function makeRepo(name: string, files: Record<string, string> = {}, commit = true): Promise<string> {
  const dir = path.join(ROOT, `${name}-${++counter}`, "repo")
  await fsp.mkdir(dir, { recursive: true })
  await cmd(dir, ["init", "-b", "main"])
  for (const [f, content] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(dir, f)), { recursive: true })
    await fsp.writeFile(path.join(dir, f), content, "utf8")
  }
  if (commit) {
    await cmd(dir, ["config", "user.name", "Test User"])
    await cmd(dir, ["config", "user.email", "test@example.com"])
    await cmd(dir, ["add", "-A"])
    await cmd(dir, ["commit", "--allow-empty", "-m", "initial"])
  }
  return dir
}

async function setup(name: string, opts: { files?: Record<string, string>; commit?: boolean; tasks?: any[] } = {}) {
  const repo = await makeRepo(name, opts.files ?? {}, opts.commit ?? true)
  const dataDir = path.join(ROOT, `${name}-data-${++counter}`)
  const ctx = new FakeCtx()
  const service = new ProjectService(ctx as any, { dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
  ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo }, time: { created: Date.now() } })
  const caller: Caller = { sessionID: "ses_coord", location: repo }
  const slug = name
  const created = await service.projectAction(caller, {
    action: "create",
    slug,
    workspace: repo,
    tasks: opts.tasks ?? [{ title: "Task one", goal: "Do task one", doneBar: "Task one done" }],
  })
  return { repo, dataDir, ctx, service, caller, slug, created, store: created.store as string, prefix: created.project?.prefix as string }
}

async function finish(service: ProjectService, ctx: FakeCtx, slug: string, taskId: string, line: string, report = "Report") {
  const res = await service.taskAction({ sessionID: "ses_coord", location: "/" }, { slug, action: "get", taskId })
  const sid = res.task.worker.sessionID as string
  const doneFile = res.task.worker.doneFile as string
  await fsp.mkdir(path.dirname(doneFile), { recursive: true })
  await fsp.writeFile(doneFile, line + "\n", "utf8")
  ctx.contexts.set(sid, [{ type: "assistant", content: [{ type: "text", text: report }] }])
  return service.onIdle(sid)
}

afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {})
  for (const d of tempDirs) await fsp.rm(d, { recursive: true, force: true }).catch(() => {})
})

describe("round 3 audit fixes and features", () => {
  test("onIdle ignores idle events while background work is outstanding", async () => {
    const t = await setup("bgidle")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "BGI-1" })
    const res = await t.service.onIdle(spawn.worker.sessionID, [{ kind: "shell", sessionID: spawn.worker.sessionID, shellID: "sh_1", command: "sleep" }])
    expect(res.handled).toBe(false)
    const get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "BGI-1" })
    expect(get.task.worker.status).toBe("running")
    expect(get.task.worker.pending).toBeNull()
    expect(t.ctx.synthetics.length).toBe(0)
    const after = await finish(t.service, t.ctx, t.slug, "BGI-1", "none", "done later")
    expect(after.handled).toBe(true)
    expect(after.workerStatus).toBe("finished")
  })

  test("worker completion notification failure is retried by the outbox sweep", async () => {
    const t = await setup("notify")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "NOT-1" })
    t.ctx.syntheticFailure = true
    const res = await finish(t.service, t.ctx, t.slug, "NOT-1", "none", "finished with failure")
    expect(res.notified).toBe(false)
    expect(t.ctx.synthetics.length).toBe(0)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.notifyPending).toBeTruthy()
    // Force the lease into the past so the sweep claims it now.
    state.tasks[0].worker.notifyPending.nextAt = Date.now() - 1
    await fsp.writeFile(path.join(t.store, "state.json"), JSON.stringify(state, null, 2))
    t.ctx.syntheticFailure = false
    const sweep = await t.service.retryPendingNotifications()
    expect(sweep.sent).toBe(1)
    expect(t.ctx.synthetics.length).toBe(1)
    expect(t.ctx.synthetics[0].text).toContain("finished with failure")
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.notifyPending).toBeNull()
    // A duplicate idle for the already-finished worker is still ignored.
    const dup = await t.service.onIdle(spawn.worker.sessionID)
    expect(dup.handled).toBe(false)
  })

  test("subscription prompt due before expiry is still delivered when its retry crosses expiry", async () => {
    const t = await setup("expireretry")
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "prompt-before-expiry",
      prompt: "PROMPT_MUST_BE_DELIVERED",
      trigger: { type: "every", every: "1 minute" },
      expires: "in 65 seconds",
    })
    expect(sub.ok).toBe(true)
    t.ctx.syntheticFailure = true
    const first = await t.service.fireTimer(t.slug, sub.watch.id, sub.watch.nextDueAt!)
    expect(first.fired).toBe(false)
    expect(first.transition).toBe("recurring")
    const state1 = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const w1 = state1.watches.find((w: any) => w.id === sub.watch.id)
    expect(w1.pendingWake.text).toContain("PROMPT_MUST_BE_DELIVERED")
    t.ctx.syntheticFailure = false
    const retry = await t.service.fireTimer(t.slug, sub.watch.id, w1.retryAt)
    expect(retry.fired).toBe(true)
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).toContain("PROMPT_MUST_BE_DELIVERED")
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).not.toContain("expired and ended")
  })

  test("set_report validates at before touching an existing report timer", async () => {
    const t = await setup("report")
    const first = await t.service.watchAction(t.caller, { slug: t.slug, action: "set_report", at: "in 20 minutes", planFile: "docs/plan.md" })
    expect(first.ok).toBe(true)
    const bad = await t.service.watchAction(t.caller, { slug: t.slug, action: "set_report", at: "in 2 hourz" })
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain("Could not understand the report time")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const reportWatches = state.watches.filter((w: any) => w.kind === "report")
    expect(reportWatches.length).toBe(1)
    expect(reportWatches[0].id).toBe(first.watch.id)
    expect(state.overnight.reportDue).toBe(false)
  })

  test("watch creation is refused while owner-stop is in effect and add_pr keeps a manual pause", async () => {
    const t = await setup("stops")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "STO-1" })
    await t.service.taskAction(t.caller, { slug: t.slug, action: "update", taskId: "STO-1", patch: { pr: 5 } })
    const prw = await t.service.watchAction(t.caller, { slug: t.slug, action: "add_pr", taskId: "STO-1", pr: 5 })
    expect(prw.ok).toBe(true)
    await t.service.watchAction(t.caller, { slug: t.slug, action: "pause", id: prw.watch.id, by: "owner" })
    const updated = await t.service.watchAction(t.caller, { slug: t.slug, action: "add_pr", taskId: "STO-1", pr: 5, interval: "10 minutes" })
    expect(updated.ok).toBe(true)
    expect(updated.watch.paused).toBe("owner")
    await t.service.projectAction(t.caller, { slug: t.slug, action: "stop" })
    const refused = await t.service.watchAction(t.caller, { slug: t.slug, action: "add_pr", taskId: "STO-1", pr: 5 })
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain("stopped")
    const refusedSub = await t.service.watchAction(t.caller, { slug: t.slug, action: "add_subscription", label: "x", prompt: "y", trigger: { type: "every", every: "5 minutes" } })
    expect(refusedSub.ok).toBe(false)
    const refusedReport = await t.service.watchAction(t.caller, { slug: t.slug, action: "set_report", at: "in 10 minutes" })
    expect(refusedReport.ok).toBe(false)
    expect(spawn.ok).toBe(true)
  })

  test("failed spawn rolls back requested task edits and worker number", async () => {
    const t = await setup("spawnrb")
    t.ctx.failCreate = true
    const failed = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "SPA-1", goal: "CHANGED GOAL", doneBar: "CHANGED BAR" })
    expect(failed.ok).toBe(false)
    const get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "SPA-1", full: true })
    expect(get.task.goal).toBe("Do task one")
    expect(get.task.doneBar).toBe("Task one done")
    expect(get.task.status).toBe("Queued")
    expect(get.task.checkout ?? null).toBeNull()
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.nextWorker).toBe(1)
    t.ctx.failCreate = false
    const retry = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "SPA-1" })
    expect(retry.ok).toBe(true)
    expect(retry.worker.name.startsWith("SPA-1 (W-1)")).toBe(true)
  })

  test("approved initial commit is persisted even when a later spawn precondition fails", async () => {
    const repo = await makeRepo("approve", { "README.md": "# existing\n", ".env": "SECRET=1\n" }, false)
    const dataDir = path.join(ROOT, `approve-data-${++counter}`)
    const ctx = new FakeCtx()
    const service = new ProjectService(ctx as any, { dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
    ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo }, time: { created: Date.now() } })
    const caller: Caller = { sessionID: "ses_coord", location: repo }
    const created = await service.projectAction(caller, {
      action: "create",
      slug: "approve",
      workspace: repo,
      tasks: [{ title: "Approval task", goal: "x", doneBar: "x" }],
    })
    expect(created.needsInitialCommitApproval).toBe(true)
    expect(created.files).toContain("README.md")
    expect(created.secrets).toContain(".env")
    const failed = await service.workerAction(caller, { slug: "approve", action: "spawn", taskId: "APP-1", approveInitialCommit: true, startPr: 999999 })
    expect(failed.ok).toBe(false)
    const log = await cmd(repo, ["log", "--oneline", "-1"])
    expect(log).toContain("Initial commit")
    const state = JSON.parse(await fsp.readFile(path.join(created.store as string, "state.json"), "utf8"))
    expect(state.pendingInitialCommit).toBeNull()
    expect(state.pendingInitialCommits ?? {}).toEqual({})
  })

  test("replacement removes the previous worker's done file even when it was never handled", async () => {
    const t = await setup("repl")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "REP-1" })
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "REP-1")
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "stale-old-line\n", "utf8")
    const replaced = await t.service.workerAction(t.caller, { slug: t.slug, action: "replace", taskId: "REP-1", message: "fresh start" })
    expect(replaced.ok).toBe(true)
    expect(replaced.replaced).toBe(true)
    expect(await fsp.stat(doneFile).then(() => true).catch(() => false)).toBe(false)
    const get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "REP-1" })
    expect(get.task.worker.handledLine).toBeNull()
    expect(get.task.worker.supersededLine).toBe("stale-old-line")
    expect(get.task.worker.sessionID).not.toBe(spawn.worker.sessionID)
  })

  test("manual pause with by archive is owner-intent and survives archive/unarchive", async () => {
    const t = await setup("manualpause")
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "keep-paused",
      prompt: "p",
      trigger: { type: "every", every: "5 minutes" },
    })
    const paused = await t.service.watchAction(t.caller, { slug: t.slug, action: "pause", id: sub.watch.id, by: "archive" })
    expect(paused.ok).toBe(true)
    expect(paused.watch.paused).toBe("owner")
    await t.service.projectAction(t.caller, { slug: t.slug, action: "archive" })
    await t.service.projectAction(t.caller, { slug: t.slug, action: "unarchive" })
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const w = state.watches.find((x: any) => x.id === sub.watch.id)
    expect(w.paused).toBe("owner")
  })

  test("cleanup clears a finished shared task's checkout and removes a worktree whose form changed", async () => {
    const t = await setup("cleanup2", { tasks: [{ title: "Shared task", goal: "s", doneBar: "s", form: "shared" }] })
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "CLE-1" })
    await finish(t.service, t.ctx, t.slug, "CLE-1", "none", "shared done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "CLE-1", status: "For Review" })
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "CLE-1", status: "Done" })
    const cleaned = await t.service.cleanupAction(t.caller, { slug: t.slug })
    expect(cleaned.ok).toBe(true)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].checkout).toBeNull()
    const notes = await fsp.readFile(path.join(t.store, "notes.md"), "utf8")
    const watchingSection = notes.split("## Watching")[1]?.split("## Open Questions")[0] ?? ""
    expect(watchingSection).not.toContain("task: CLE-1")

    const t2 = await setup("cleanup3", { tasks: [{ title: "Worktree task", goal: "w", doneBar: "w" }] })
    const spawn = await t2.service.workerAction(t2.caller, { slug: t2.slug, action: "spawn", taskId: "CLE-1" })
    await t2.service.taskAction(t2.caller, { slug: t2.slug, action: "update", taskId: "CLE-1", patch: { form: "shared" } })
    await finish(t2.service, t2.ctx, t2.slug, "CLE-1", "none", "done")
    await t2.service.taskAction(t2.caller, { slug: t2.slug, action: "set_status", taskId: "CLE-1", status: "For Review" })
    await t2.service.taskAction(t2.caller, { slug: t2.slug, action: "set_status", taskId: "CLE-1", status: "Done" })
    const cleaned2 = await t2.service.cleanupAction(t2.caller, { slug: t2.slug })
    expect(cleaned2.removedWorktrees.some((x: any) => x.taskId === "CLE-1")).toBe(true)
    expect(await fsp.stat(spawn.checkout).then(() => true).catch(() => false)).toBe(false)
  })

  test("legacy import keeps handled 'none', parses colon decisions, and rewrites a renamed store binding", async () => {
    const repo = await makeRepo("legacy3")
    const dataDir = path.join(ROOT, `legacy3-data-${++counter}`)
    const storeDir = path.join(dataDir, "local-projects", "my project")
    await fsp.mkdir(path.join(storeDir, "principles"), { recursive: true })
    await fsp.writeFile(path.join(storeDir, "preferences.md"), "# old\n- old rule\n", "utf8")
    await fsp.writeFile(
      path.join(storeDir, "project.json"),
      JSON.stringify({ name: "my project", slug: "my project", prefix: "MYP", workspace: repo, extraWorkspaces: [], archived: false, nextId: 2, nextWorker: 2, created: "2026-01-01" }),
      "utf8",
    )
    await fsp.writeFile(
      path.join(storeDir, "notes.md"),
      [
        "# my project",
        "## For Review",
        "- MYP-1 Legacy task — worker: W-1 MYP-1 legacy `ses_legacy_1` — form: worktree — checkout: " + path.join(repo, ".opencode", "worktrees", "MYP-1") + " — pr: none — doc:",
        "## In Progress",
        "## Queued",
        "## Done",
        "## Canceled",
        "## Watching",
        "Task Watching rows:",
        "- task: MYP-1 — repo: " + repo.replace(/\\/g, "/") + " — shared branch: main — form: worktree — attempt: 1 — redirects: 0 — worker owner: ses_old — coordinator: ses_old — done file: " + path.join(repo, ".opencode", "local-project-done", "MYP-1").replace(/\\/g, "/") + " — handled: none — superseded: none",
        "## Open Questions",
        "## Decisions",
        "- 2026-01-02: chose the legacy path",
      ].join("\n"),
      "utf8",
    )
    await fsp.writeFile(path.join(storeDir, "handoff.md"), "# Handoff\n## Workers\n| Worker | Name | Session id | Task | Status |\n| --- | --- | --- | --- | --- |\n| W-1 | MYP-1 legacy | ses_legacy_1 | MYP-1 | finished |\n## Waiting on the owner\nNone.\n", "utf8")
    // Old binding names the pre-rename store directory.
    await fsp.mkdir(path.join(repo, ".opencode"), { recursive: true })
    await fsp.writeFile(
      path.join(repo, ".opencode", "opencode-local-project.md"),
      `# Local project coordinator\nThis workspace is bound to the local project **my project** (\`my project\`).\n\n- Store: \`${storeDir.replace(/\\/g, "/")}\`\n- Slug: \`my project\`\n`,
      "utf8",
    )
    const ctx = new FakeCtx()
    const service = new ProjectService(ctx as any, { dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
    ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo }, time: { created: Date.now() } })
    const caller: Caller = { sessionID: "ses_coord", location: repo }
    const imported = await service.projectAction(caller, { action: "import", slug: "my project" })
    expect(imported.ok).toBe(true)
    const finalDir = path.join(dataDir, "local-projects", "my-project")
    const state = JSON.parse(await fsp.readFile(path.join(finalDir, "state.json"), "utf8"))
    expect(state.tasks[0].worker.handledLine).toBe("none")
    expect(state.tasks[0].worker.supersededLine).toBe("none")
    expect(state.decisions[0].text).toBe("chose the legacy path")
    expect(new Date(state.decisions[0].at).toISOString().slice(0, 10)).toBe("2026-01-02")
    const binding = await fsp.readFile(path.join(repo, ".opencode", "opencode-local-project.md"), "utf8")
    expect(binding).toContain("Store:")
    expect(binding).toContain("my-project")
    expect(binding).not.toContain("local-projects/my project")
    expect(imported.bindings.every((b: any) => b.written)).toBe(true)
  })

  test("workspace relocation moves a store with a missing workspace on an owner turn", async () => {
    const t = await setup("reloc")
    const newWs = path.join(ROOT, `reloc-new-${++counter}`)
    tempDirs.push(newWs)
    await fsp.rm(t.repo, { recursive: true, force: true })
    const attached = await t.service.projectAction(t.caller, { slug: t.slug, action: "status" })
    expect(attached.project.workspace).toBe(t.repo.replace(/\\/g, "/"))
    const moved = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false, newWorkspace: newWs })
    expect(moved.ok).toBe(true)
    expect(moved.relocation).toBeTruthy()
    expect(moved.relocation.ok).toBe(true)
    expect(moved.relocation.to).toBe(newWs.replace(/\\/g, "/"))
    expect(moved.project.workspace).toBe(newWs.replace(/\\/g, "/"))
    expect(await fsp.stat(path.join(newWs, ".opencode", "opencode-local-project.md")).then(() => true).catch(() => false)).toBe(true)
    expect(await fsp.stat(path.join(newWs, ".git")).then(() => true).catch(() => false)).toBe(true)
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.workspace).toBe(newWs.replace(/\\/g, "/"))
    expect(state.tasks[0].repo).toBe(newWs.replace(/\\/g, "/"))
    const wake = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: true })
    expect(wake.relocation).toBeUndefined()
  })

  test("checkout blocker and hold branch flow: dirty shared checkout blocks, clean turn holds, spawn reuses, Done releases", async () => {
    const t = await setup("holdflow")
    // Put coord/HOL-1 into the shared checkout and make it dirty.
    await cmd(t.repo, ["switch", "-c", "coord/HOL-1"])
    await fsp.writeFile(path.join(t.repo, "dirty.txt"), "dirty\n", "utf8")
    const blocked = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "HOL-1" })
    expect(blocked.ok).toBe(false)
    expect(blocked.code).toBe("checkout_blocked")
    expect(blocked.paths).toContain("dirty.txt")
    let get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "HOL-1" })
    expect(get.task.status).toBe("Queued")
    expect(get.task.checkoutBlocker).toContain("dirty.txt")
    // Clean the shared checkout; an owner turn creates the hold branch.
    await fsp.rm(path.join(t.repo, "dirty.txt"))
    const attached = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false })
    expect(attached.checkoutRecovery.some((r: any) => r.taskId === "HOL-1" && r.action === "hold-created")).toBe(true)
    get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "HOL-1" })
    expect(get.task.holdBranch).toBe("hold/HOL-1")
    expect((await cmd(t.repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("hold/HOL-1")
    const spawned = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "HOL-1" })
    expect(spawned.ok).toBe(true)
    expect(spawned.checkout).toContain(".opencode/worktrees/HOL-1")
    await finish(t.service, t.ctx, t.slug, "HOL-1", "none", "done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "HOL-1", status: "For Review" })
    const done = await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "HOL-1", status: "Done" })
    expect(done.ok).toBe(true)
    expect((await cmd(t.repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("main")
    get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "HOL-1" })
    expect(get.task.holdBranch).toBeNull()
  })

  test("local merge merges a For Review worktree branch into the shared checkout and marks children for retargeting", async () => {
    const t = await setup("localmerge", {
      tasks: [
        { title: "Parent local", goal: "p", doneBar: "p" },
        { title: "Child local", goal: "c", doneBar: "c", parentId: "LOC-1" },
      ],
    })
    const parent = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "LOC-1" })
    expect(parent.ok).toBe(true)
    await fsp.writeFile(path.join(parent.checkout, "parent.txt"), "from parent\n", "utf8")
    await cmd(parent.checkout, ["add", "parent.txt"])
    await cmd(parent.checkout, ["commit", "-m", "LOC-1: add parent.txt"])
    await finish(t.service, t.ctx, t.slug, "LOC-1", "none", "parent done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "LOC-1", status: "For Review" })
    const merged = await t.service.prAction(t.caller, { slug: t.slug, action: "merge_local", taskId: "LOC-1" })
    expect(merged.ok).toBe(true)
    expect(merged.merged).toBe(true)
    expect(merged.baseBranch).toBe("main")
    expect((await fsp.readFile(path.join(t.repo, "parent.txt"), "utf8")).trim()).toBe("from parent")
    expect(merged.childrenMarkedForRetarget).toContain("LOC-2")
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks.find((x: any) => x.id === "LOC-2").retargetPending).toBe(true)
    expect(state.tasks.find((x: any) => x.id === "LOC-1").mergedAt).toBeGreaterThan(0)
    // The child is spawned after the merge: its initial kickoff carries the local retarget instructions and clears the flag.
    const child = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "LOC-2" })
    expect(child.ok).toBe(true)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Parent task was merged locally")
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("main")
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks.find((x: any) => x.id === "LOC-2").retargetPending).toBe(false)
    // A later steer has no leftover retarget note.
    const steered = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "LOC-2", message: "Continue after the parent merged." })
    expect(steered.ok).toBe(true)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).not.toContain("Parent task was merged locally")
    // A conflict is returned without changing state.
    const t2 = await setup("localmerge2", { tasks: [{ title: "Conflict", goal: "x", doneBar: "x" }] })
    const sp = await t2.service.workerAction(t2.caller, { slug: t2.slug, action: "spawn", taskId: "LOC-1" })
    await fsp.writeFile(path.join(sp.checkout, "README.md"), "branch version\n", "utf8")
    await cmd(sp.checkout, ["add", "README.md"])
    await cmd(sp.checkout, ["commit", "-m", "LOC-1: change readme"])
    await fsp.writeFile(path.join(t2.repo, "README.md"), "main version\n", "utf8")
    await cmd(t2.repo, ["add", "README.md"])
    await cmd(t2.repo, ["commit", "-m", "main change"])
    await finish(t2.service, t2.ctx, t2.slug, "LOC-1", "none", "done")
    await t2.service.taskAction(t2.caller, { slug: t2.slug, action: "set_status", taskId: "LOC-1", status: "For Review" })
    const conflict = await t2.service.prAction(t2.caller, { slug: t2.slug, action: "merge_local", taskId: "LOC-1" })
    expect(conflict.ok).toBe(false)
    expect(conflict.conflict).toBe(true)
    const st2 = JSON.parse(await fsp.readFile(path.join(t2.store, "state.json"), "utf8"))
    expect(st2.tasks[0].mergedAt ?? null).toBeNull()
  })

  test("join kickoff lists slice branches and attach reports joinReady groups", async () => {
    const t = await setup("joins", {
      tasks: [
        { title: "Slice A", goal: "a", doneBar: "a", goalId: "g1" },
        { title: "Slice B", goal: "b", doneBar: "b", goalId: "g1" },
      ],
    })
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "JOI-1" })
    await finish(t.service, t.ctx, t.slug, "JOI-1", "none", "a done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "JOI-1", status: "For Review" })
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "JOI-2" })
    await finish(t.service, t.ctx, t.slug, "JOI-2", "none", "b done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "JOI-2", status: "For Review" })
    const attached = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false })
    expect(attached.joinReady.some((j: any) => j.goalId === "g1" && j.sliceIds.join(",") === "JOI-1,JOI-2")).toBe(true)
    const joinTask = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Join", goal: "join both", doneBar: "combined", joins: ["JOI-1", "JOI-2"], goalId: "g1" }],
    })
    expect(joinTask.ok).toBe(true)
    const spawned = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "JOI-3" })
    expect(spawned.ok).toBe(true)
    const kickoff = t.ctx.prompts[t.ctx.prompts.length - 1].text
    expect(kickoff).toContain("Joining task:")
    expect(kickoff).toContain("JOI-1")
    expect(kickoff).toContain("coord/JOI-1")
    expect(kickoff).toContain("coord/JOI-2")
    expect(kickoff).toContain("git merge")
    const attached2 = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false })
    expect(attached2.joinReady.some((j: any) => j.goalId === "g1")).toBe(false)
  })

  test("user preferences are surfaced, non-git extra workspaces are queued, and archive_done moves eligible rows", async () => {
    const t = await setup("misc")
    await fsp.mkdir(path.join(t.dataDir, "local-projects", "_user"), { recursive: true })
    await fsp.writeFile(path.join(t.dataDir, "local-projects", "_user", "preferences.md"), "# Personal\n- Always run tests before saying done.\n", "utf8")
    const status = await t.service.projectAction(t.caller, { slug: t.slug, action: "status" })
    expect(status.userPreferences.exists).toBe(true)
    expect(status.userPreferences.lines).toContain("- Always run tests before saying done.")
    const extra = path.join(ROOT, `nongit-${++counter}`)
    await fsp.mkdir(extra, { recursive: true })
    const added = await t.service.projectAction(t.caller, { slug: t.slug, action: "add_workspace", path: extra })
    expect(added.ok).toBe(true)
    expect(added.gitCheckout).toBe(false)
    const created = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Extra not git", goal: "x", doneBar: "x", repo: extra }],
    })
    expect(created.ok).toBe(true)
    const noSpawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "MIS-2" })
    expect(noSpawn.ok).toBe(false)
    expect(noSpawn.code).toBe("repo_not_git_checkout")
    // Archive a completed, cleaned Done row.
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "MIS-1" })
    await finish(t.service, t.ctx, t.slug, "MIS-1", "none", "done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "MIS-1", status: "For Review" })
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "MIS-1", status: "Done" })
    await t.service.cleanupAction(t.caller, { slug: t.slug })
    const archived = await t.service.taskAction(t.caller, { slug: t.slug, action: "archive_done" })
    expect(archived.ok).toBe(true)
    expect(archived.moved).toContain("MIS-1")
    expect(await fsp.readFile(path.join(t.store, "archived.md"), "utf8")).toContain("MIS-1")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks.some((x: any) => x.id === "MIS-1")).toBe(false)
    void spawn
  })

  test("ambiguous project names are rejected instead of silently picking one", async () => {
    const t = await setup("ambig")
    // Another project whose name matches this project's slug.
    const repo2 = await makeRepo("ambig2")
    const ctx2 = new FakeCtx()
    const svc2 = new ProjectService(ctx2 as any, { dataDir: t.dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
    ctx2.sessions.set("ses_coord2", { id: "ses_coord2", location: { directory: repo2 }, time: { created: Date.now() } })
    const other = await svc2.projectAction({ sessionID: "ses_coord2", location: repo2 }, { action: "create", slug: "other", workspace: repo2 })
    expect(other.ok).toBe(true)
    // Rename other project's display name to "ambig" so both slug "ambig" and name "ambig" match.
    const statePath = path.join(t.dataDir, "local-projects", "other", "state.json")
    const st = JSON.parse(await fsp.readFile(statePath, "utf8"))
    st.name = "ambig"
    await fsp.writeFile(statePath, JSON.stringify(st, null, 2))
    let ambiguousError = ""
    try {
      const result = await t.service.projectAction(t.caller, { action: "status", slug: "ambig" })
      if (result && result.ok === false) ambiguousError = String(result.error)
    } catch (err: any) {
      ambiguousError = String(err?.message ?? err)
    }
    expect(ambiguousError).toContain("Several local projects match")
  })

  test("cron leap-day search with an IANA time zone is correct and fast", () => {
    const start = Date.UTC(2026, 11, 26, 0, 0)
    const t0 = Date.now()
    const next = nextCronAfter("0 0 29 2 *", "America/New_York", start)
    const elapsed = Date.now() - t0
    // 2028-02-29 00:00 America/New_York is 05:00 UTC (EST).
    expect(next).toBe(Date.UTC(2028, 1, 29, 5, 0))
    expect(elapsed).toBeLessThan(1500)
    const weekday = nextCronAfter("0 9 * * 1-5", "America/New_York", start)
    expect(new Date(weekday!).getUTCHours()).toBe(14)
    // 2026-12-26 is a Saturday; the next weekday at 09:00 EST (14:00 UTC) is Monday 2026-12-28.
    expect(weekday).toBe(Date.UTC(2026, 11, 28, 14, 0))
  })

  test("an early idle on a freshly starting worker reschedules instead of declaring no done line", async () => {
    const t = await setup("earlyidle")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "EAR-1" })
    const file = path.join(t.store, "state.json")
    const state = JSON.parse(await fsp.readFile(file, "utf8"))
    state.tasks[0].worker.status = "starting"
    state.tasks[0].worker.startedAt = Date.now()
    await fsp.writeFile(file, JSON.stringify(state, null, 2))
    const early = await t.service.onIdle(spawn.worker.sessionID)
    expect(early.handled).toBe(false)
    expect(early.reschedule).toBe(true)
    const get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "EAR-1" })
    expect(get.task.worker.status).toBe("starting")
    expect(t.ctx.synthetics.length).toBe(0)
  })

  test("attach reconciles an idle worker whose finish wake was missed and reports unhandled done lines", async () => {
    const t = await setup("reconcile")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "REC-1" })
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "REC-1")
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "none\n", "utf8")
    // While the worker session is still busy the attach result surfaces the unhandled line without consuming it.
    const busy = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false })
    const busyTask = busy.tasks.find((x: any) => x.id === "REC-1")
    expect(busyTask.unhandledDoneLine).toBe("none")
    expect(busy.reconciled).toBeUndefined()
    // Once the session is recorded idle, attach runs the finish path and wakes the coordinator.
    t.ctx.sessions.set(spawn.worker.sessionID, {
      id: spawn.worker.sessionID,
      location: { directory: t.repo },
      time: { created: Date.now() - 1000, busy: Date.now() - 500, idle: Date.now() - 100 },
      outcome: "succeeded",
    })
    const attached = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false })
    expect(attached.reconciled.some((r: any) => r.taskId === "REC-1" && r.workerStatus === "finished")).toBe(true)
    expect(t.ctx.synthetics.some((s: any) => s.text.includes("worker REC-1 (W-1)") && s.text.includes("finished"))).toBe(true)
    const get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "REC-1" })
    expect(get.task.worker.status).toBe("finished")
    expect(get.task.worker.pending.line).toBe("none")
  })

  test("merge_local restores the shared branch on conflict and switch-back, and refuses tasks with a recorded PR", async () => {
    const t = await setup("mergelocalbranch", { tasks: [{ title: "Task", goal: "x", doneBar: "x" }] })
    const taskId = `${t.prefix}-1`
    const sp = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    await fsp.writeFile(path.join(sp.checkout, "task.txt"), "work\n", "utf8")
    await cmd(sp.checkout, ["add", "task.txt"])
    await cmd(sp.checkout, ["commit", "-m", `${taskId}: add task`])
    await finish(t.service, t.ctx, t.slug, taskId, "none", "done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId, status: "For Review" })
    await cmd(t.repo, ["switch", "-c", "other"])
    const merged = await t.service.prAction(t.caller, { slug: t.slug, action: "merge_local", taskId, baseBranch: "main" })
    expect(merged.ok).toBe(true)
    expect(merged.baseBranch).toBe("main")
    expect(merged.summary).toContain("1 file changed")
    expect(merged.output).toBeUndefined()
    expect(merged.switchedBack).toBe(true)
    expect((await cmd(t.repo, ["branch", "--show-current"])).trim()).toBe("other")
    expect((await cmd(t.repo, ["show", "main:task.txt"])).trim()).toBe("work")
    // The recorded merge commit is the commit on main, not the branch switched back to.
    const mainSha = (await cmd(t.repo, ["rev-parse", "main"])).trim()
    expect(merged.commit).toBe(mainSha)
    const mergedState = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(mergedState.tasks[0].mergeCommit).toBe(mainSha)
    // Once a PR is recorded, merge_local refuses and leaves the branch alone.
    const file = path.join(t.store, "state.json")
    const state = JSON.parse(await fsp.readFile(file, "utf8"))
    state.tasks[0].pr = { number: 7 }
    await fsp.writeFile(file, JSON.stringify(state, null, 2))
    const refused = await t.service.prAction(t.caller, { slug: t.slug, action: "merge_local", taskId })
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain("pull request")
    expect((await cmd(t.repo, ["branch", "--show-current"])).trim()).toBe("other")

    // A conflict checked against an explicit base branch leaves the checked-out branch and working tree untouched.
    const t2 = await setup("mergelocalconflict", { tasks: [{ title: "Conflict", goal: "x", doneBar: "x" }] })
    const task2 = `${t2.prefix}-1`
    const sp2 = await t2.service.workerAction(t2.caller, { slug: t2.slug, action: "spawn", taskId: task2 })
    await fsp.writeFile(path.join(sp2.checkout, "README.md"), "branch version\n", "utf8")
    await cmd(sp2.checkout, ["add", "README.md"])
    await cmd(sp2.checkout, ["commit", "-m", `${task2}: change readme`])
    await fsp.writeFile(path.join(t2.repo, "README.md"), "main version\n", "utf8")
    await cmd(t2.repo, ["add", "README.md"])
    await cmd(t2.repo, ["commit", "-m", "main change"])
    await finish(t2.service, t2.ctx, t2.slug, task2, "none", "done")
    await t2.service.taskAction(t2.caller, { slug: t2.slug, action: "set_status", taskId: task2, status: "For Review" })
    await cmd(t2.repo, ["switch", "-c", "other"])
    const conflict = await t2.service.prAction(t2.caller, { slug: t2.slug, action: "merge_local", taskId: task2, baseBranch: "main" })
    expect(conflict.ok).toBe(false)
    expect(conflict.conflict).toBe(true)
    expect((await cmd(t2.repo, ["branch", "--show-current"])).trim()).toBe("other")
    await expect(fsp.stat(path.join(t2.repo, ".git", "MERGE_HEAD"))).rejects.toThrow()
  })

  test("relocation waits for active tasks and accepts an existing git repository as newWorkspace", async () => {
    const t = await setup("relocateguard")
    const taskId = `${t.prefix}-1`
    const sp = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const binding = path.join(t.repo, ".opencode", "opencode-local-project.md")
    await fsp.writeFile(binding, "# opencode local project binding\n- store slug: someone-else\n", "utf8")
    const existing = await makeRepo("relocation-target", { "target.txt": "hi\n" })
    const first = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false, newWorkspace: existing })
    expect(first.relocation.ok).toBe(false)
    expect(first.relocation.error).toContain("active tasks")
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].checkout).toBe(sp.checkout)
    // With no active work left, the existing repository is accepted instead of silently rejected.
    state.tasks[0].status = "Canceled"
    state.tasks[0].worker = null
    await fsp.writeFile(path.join(t.store, "state.json"), JSON.stringify(state, null, 2))
    const second = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false, newWorkspace: existing })
    expect(second.relocation.ok).toBe(true)
    expect(String(second.relocation.to).toLowerCase()).toBe(existing.replace(/\\/g, "/").toLowerCase())
    expect((await fsp.readFile(path.join(existing, ".opencode", "opencode-local-project.md"), "utf8")).length).toBeGreaterThan(0)
  })

  test("checkout blocker clears when the shared checkout leaves the task branch even if dirty files remain", async () => {
    const t = await setup("blockerclear")
    const taskId = `${t.prefix}-1`
    await cmd(t.repo, ["switch", "-c", `coord/${taskId}`])
    await fsp.writeFile(path.join(t.repo, "untracked-dirty.txt"), "dirty\n", "utf8")
    const first = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false })
    const blocked = first.tasks.find((x: any) => x.id === taskId)
    expect(Array.isArray(blocked.checkoutBlocker)).toBe(true)
    expect(blocked.checkoutBlocker.length).toBeGreaterThan(0)
    await cmd(t.repo, ["switch", "main"])
    const second = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false })
    const cleared = second.tasks.find((x: any) => x.id === taskId)
    expect(cleared.checkoutBlocker).toBeNull()
    expect(second.checkoutRecovery.some((r: any) => r.taskId === taskId && r.action === "checkout-cleared")).toBe(true)
  })

  test("cleanup deletes a hold branch and clears the task's holdBranch", async () => {
    const t = await setup("holdclean")
    const taskId = `${t.prefix}-1`
    const hold = `hold/${taskId}`
    await cmd(t.repo, ["branch", hold, "main"])
    const file = path.join(t.store, "state.json")
    const state = JSON.parse(await fsp.readFile(file, "utf8"))
    state.tasks[0].status = "Done"
    state.tasks[0].form = "worktree"
    state.tasks[0].checkout = null
    state.tasks[0].worker = null
    state.tasks[0].holdBranch = hold
    state.tasks[0].sharedBranch = "main"
    await fsp.writeFile(file, JSON.stringify(state, null, 2))
    const res = await t.service.cleanupAction(t.caller, { slug: t.slug, baseBranch: "main" })
    expect(res.ok).toBe(true)
    expect(res.removedBranches.some((b: any) => b.branch === hold)).toBe(true)
    const after = JSON.parse(await fsp.readFile(file, "utf8"))
    expect(after.tasks[0].holdBranch ?? null).toBeNull()
  })

  test("timer delivery lease prevents a duplicate in-flight wake", async () => {
    const t = await setup("timerlease")
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "lease",
      prompt: "LEASE_TEST",
      trigger: { type: "every", every: "1 minute" },
    })
    expect(sub.ok).toBe(true)
    let release: (() => void) | null = null
    const original = t.ctx.session.synthetic
    t.ctx.session.synthetic = (input: any) =>
      new Promise((resolve) => {
        t.ctx.synthetics.push(input)
        release = () => resolve({ id: "syn", sessionID: input.sessionID })
      })
    const first = t.service.fireTimer(t.slug, sub.watch.id, sub.watch.nextDueAt)
    for (let i = 0; i < 100 && !release; i++) await new Promise((r) => setTimeout(r, 10))
    expect(release).toBeTruthy()
    const upcoming = await t.service.upcomingWatches()
    const entry = upcoming.find((u) => u.id === sub.watch.id)
    // The lease must exceed the whole session lookup + synthetic wake timeout budget across fallback sessions.
    expect(entry!.dueAt).toBeGreaterThan(Date.now() + 120_000)
    const dup = await t.service.fireTimer(t.slug, sub.watch.id, sub.watch.nextDueAt)
    expect(dup.fired).not.toBe(true)
    release!()
    const done = await first
    expect(done.fired).toBe(true)
    expect(t.ctx.synthetics.length).toBe(1)
    t.ctx.session.synthetic = original
  })

  test("onIdle verifies a busy session when asked and reclaims a stale finishing claim", async () => {
    const t = await setup("idleverify")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sid = spawn.worker.sessionID
    const info = t.ctx.sessions.get(sid)
    info.time = { created: Date.now() - 1000, busy: Date.now() - 100, idle: Date.now() - 500 }
    const busy = await t.service.onIdle(sid, undefined, { verifyIdle: true })
    expect(busy.handled).toBe(false)
    expect(busy.reschedule).toBe(true)
    info.time = { created: Date.now() - 1000, busy: Date.now() - 500, idle: Date.now() - 100 }
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", taskId)
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "none\n", "utf8")
    const file = path.join(t.store, "state.json")
    const state = JSON.parse(await fsp.readFile(file, "utf8"))
    state.tasks[0].worker.status = "finishing"
    state.tasks[0].worker.finishingSince = Date.now() - 120_000
    await fsp.writeFile(file, JSON.stringify(state, null, 2))
    const res = await t.service.onIdle(sid, undefined, { verifyIdle: true })
    expect(res.handled).toBe(true)
    expect(res.workerStatus).toBe("finished")
  })

  test("spawn clears a stale done file before delivery and keeps a fast new result", async () => {
    const t = await setup("fastdone")
    const taskId = `${t.prefix}-1`
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", taskId)
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "old-result\n", "utf8")
    const original = t.ctx.session.prompt
    t.ctx.session.prompt = async (input: any) => {
      t.ctx.prompts.push(input)
      await fsp.writeFile(doneFile, "fast-result\n", "utf8")
      return { id: "msg_fast", sessionID: input.sessionID }
    }
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    t.ctx.session.prompt = original
    expect(spawn.ok).toBe(true)
    expect((await fsp.readFile(doneFile, "utf8")).trim()).toBe("fast-result")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.supersededLine).toBe("old-result")
    expect(state.tasks[0].worker.handledLine ?? null).toBeNull()
  })

  test("timezone-aware cron keeps local midnight and wall times across DST transitions", async () => {
    expect(nextCronAfter("0 0 * * *", "America/New_York", Date.UTC(2027, 2, 14, 6, 0))).toBe(Date.UTC(2027, 2, 15, 4, 0))
    expect(nextCronAfter("30 1 * * *", "America/New_York", Date.UTC(2027, 2, 14, 5, 0))).toBe(Date.UTC(2027, 2, 14, 6, 30))
    expect(nextCronAfter("0 3 * * *", "America/New_York", Date.UTC(2027, 2, 14, 6, 0))).toBe(Date.UTC(2027, 2, 14, 7, 0))
    expect(nextCronAfter("0 0 * * *", "America/New_York", Date.UTC(2027, 10, 7, 4, 0))).toBe(Date.UTC(2027, 10, 8, 5, 0))
    // Fall-back: the first occurrence of an ambiguous local time is used (Europe transitions before the UTC guess).
    expect(nextCronAfter("30 * * * *", "Europe/Berlin", Date.parse("2027-10-31T00:00:00Z"))).toBe(Date.parse("2027-10-31T00:30:00Z"))
    expect(nextCronAfter("*/15 * * * *", "Europe/London", Date.parse("2027-10-31T00:00:00Z"))).toBe(Date.parse("2027-10-31T00:15:00Z"))
    // A second call after the first repeated occurrence finds the second one.
    expect(nextCronAfter("30 * * * *", "America/New_York", Date.parse("2027-11-07T05:30:00Z"))).toBe(Date.parse("2027-11-07T06:30:00Z"))
    // Spring-forward: a nonexistent local time is skipped to the next valid day/hour.
    expect(nextCronAfter("30 2 * * *", "America/New_York", Date.parse("2027-03-14T05:00:00Z"))).toBe(Date.parse("2027-03-15T06:30:00Z"))
  })

  test("archived projects skip attach workflows and unarchive waits for a valid workspace before resuming", async () => {
    // Archived attach must not switch the shared checkout into a hold branch.
    const t1 = await setup("archivedcheckout")
    const task1 = `${t1.prefix}-1`
    await cmd(t1.repo, ["switch", "-c", `coord/${task1}`])
    await t1.service.projectAction(t1.caller, { slug: t1.slug, action: "archive" })
    const attached1 = await t1.service.projectAction(t1.caller, { slug: t1.slug, action: "attach", wake: false })
    expect(attached1.archived).toBe(true)
    expect(attached1.checkoutRecovery).toBeUndefined()
    expect((await cmd(t1.repo, ["branch", "--show-current"])).trim()).toBe(`coord/${task1}`)

    // Archived attach must not relocate or write bindings into a new workspace.
    const t = await setup("unarchiveguard")
    const taskId = `${t.prefix}-1`
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    await t.service.projectAction(t.caller, { slug: t.slug, action: "archive" })
    await fsp.rm(t.repo, { recursive: true, force: true })
    const existing = await makeRepo("unarchive-target", { "target.txt": "hi\n" })
    const archivedAttach = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false, newWorkspace: existing })
    expect(archivedAttach.archived).toBe(true)
    expect(archivedAttach.relocation).toBeUndefined()
    await expect(fsp.stat(path.join(existing, ".opencode", "opencode-local-project.md"))).rejects.toThrow()
    // Unarchive with the old workspace missing reports the problem and does not resume the task.
    const unarchived = await t.service.projectAction(t.caller, { slug: t.slug, action: "unarchive" })
    expect(unarchived.ok).toBe(true)
    expect(unarchived.workspaceProblem).toBeTruthy()
    expect(unarchived.resumedTasks).toEqual([])
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].status).toBe("In Progress")
    expect(state.tasks[0].archiveStopped).toBe(true)
    // The parked task does not block relocation; it is requeued because its old worktree was never moved.
    const relocated = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false, newWorkspace: existing })
    expect(relocated.relocation.ok).toBe(true)
    expect(relocated.relocation.requeuedTasks).toContain(taskId)
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].status).toBe("Queued")
    expect(state.tasks[0].worker).toBeNull()
    const unarchivedAgain = await t.service.projectAction(t.caller, { slug: t.slug, action: "unarchive" })
    expect(unarchivedAgain.ok).toBe(true)
    expect(unarchivedAgain.workspaceProblem).toBeUndefined()
    // The relocation-requeued task is spawned again on the later unarchive call.
    expect(unarchivedAgain.resumedTasks.some((r: any) => r.taskId === taskId && r.ok)).toBe(true)
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].status).toBe("In Progress")
    expect(state.tasks[0].worker?.sessionID).toBeTruthy()
  })

  test("a transient session lookup failure during attach leaves a running worker alone", async () => {
    const t = await setup("attachfail")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    t.ctx.session.get = async () => {
      throw new Error("transient backend error")
    }
    const attached = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: false })
    expect(attached.reconciled).toBeUndefined()
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.status).toBe("running")
    expect(state.tasks[0].worker.sessionID).toBe(spawn.worker.sessionID)
    expect(t.ctx.synthetics.length).toBe(0)
  })

  test("failed replacement restores the previous worker's unhandled done file", async () => {
    const t = await setup("replrestore")
    const taskId = `${t.prefix}-1`
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", taskId)
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "old-unhandled\n", "utf8")
    // The replacement's new session is the second created session in this fake context.
    t.ctx.failPromptFor.add("ses_r3_2")
    const res = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId, kind: "corrective", replace: true, message: "retry" })
    expect(res.ok).toBe(false)
    expect((await fsp.readFile(doneFile, "utf8")).trim()).toBe("old-unhandled")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.status).toBe("stopped")
    expect(state.tasks[0].worker.handledLine ?? null).toBeNull()
  })

  test("a normal steer addresses the worker's recorded done file path", async () => {
    const t = await setup("donefilepath")
    const taskId = `${t.prefix}-1`
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const file = path.join(t.store, "state.json")
    const state = JSON.parse(await fsp.readFile(file, "utf8"))
    const custom = path.join(t.dataDir, "custom-done", "unique-done-path.txt")
    state.tasks[0].worker.doneFile = custom
    await fsp.writeFile(file, JSON.stringify(state, null, 2))
    const steer = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId, kind: "corrective", message: "continue" })
    expect(steer.ok).toBe(true)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("unique-done-path.txt")
  })

  test("a subscription prompt due before expiry still fires when its first tick is after expiry", async () => {
    const t = await setup("lateexpiry")
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "late",
      prompt: "LATE_PROMPT",
      trigger: { type: "every", every: "1 hour" },
      expires: "in 10 minutes",
    })
    expect(sub.ok).toBe(true)
    const file = path.join(t.store, "state.json")
    const state = JSON.parse(await fsp.readFile(file, "utf8"))
    const w = state.watches.find((x: any) => x.id === sub.watch.id)
    const now = Date.now()
    w.nextDueAt = now - 60_000
    w.expiresAt = now - 10_000
    await fsp.writeFile(file, JSON.stringify(state, null, 2))
    const fired = await t.service.fireTimer(t.slug, w.id, w.nextDueAt)
    expect(fired.fired).toBe(true)
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).toContain("LATE_PROMPT")
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).not.toContain("expired and ended")
    const expiryTick = await t.service.fireTimer(t.slug, w.id, w.expiresAt)
    expect(expiryTick.fired).toBe(true)
    expect(expiryTick.transition).toBe("expired")
  })

  test("unarchive from a new owner session updates the coordinator session", async () => {
    const t = await setup("unarchcoord")
    await t.service.projectAction(t.caller, { slug: t.slug, action: "archive" })
    const newer: Caller = { sessionID: "ses_new_coord", location: t.repo }
    t.ctx.sessions.set("ses_new_coord", { id: "ses_new_coord", location: { directory: t.repo }, time: { created: Date.now() } })
    const un = await t.service.projectAction(newer, { slug: t.slug, action: "unarchive" })
    expect(un.ok).toBe(true)
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.coordinatorSessionID).toBe("ses_new_coord")
  })

  test("add_decision records decisions and non-worker answers respect archive/stop guards", async () => {
    const t = await setup("decisionguard")
    const add = await t.service.taskAction(t.caller, { slug: t.slug, action: "add_decision", text: "use approach A" })
    expect(add.ok).toBe(true)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.decisions.some((d: any) => d.text === "use approach A")).toBe(true)
    const taskId = `${t.prefix}-1`
    state.tasks[0].awaitingOwner = true
    state.tasks[0].ownerQuestion = "Which color?"
    state.ownerStop = true
    await fsp.writeFile(path.join(t.store, "state.json"), JSON.stringify(state, null, 2))
    const refused = await t.service.taskAction(t.caller, { slug: t.slug, action: "answer", taskId, answer: "blue" })
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain("stopped")
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].awaitingOwner).toBe(true)
  })

  test("continue does not re-wake a worker that already finished and is awaiting review", async () => {
    const t = await setup("continuefinished")
    const taskId = `${t.prefix}-1`
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const finished = await finish(t.service, t.ctx, t.slug, taskId, "none", "finished report")
    expect(finished.workerStatus).toBe("finished")
    const stopped = await t.service.projectAction(t.caller, { slug: t.slug, action: "stop" })
    expect(stopped.ok).toBe(true)
    const promptsBefore = t.ctx.prompts.length
    const stateBefore = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const attemptBefore = stateBefore.tasks[0].worker.attempt
    const cont = await t.service.projectAction(t.caller, { slug: t.slug, action: "continue" })
    expect(cont.ok).toBe(true)
    expect(cont.resumedTasks.some((r: any) => r.taskId === taskId)).toBe(false)
    expect(t.ctx.prompts.length).toBe(promptsBefore)
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.attempt).toBe(attemptBefore)
    expect(state.tasks[0].worker.status).toBe("finished")
    expect(state.tasks[0].stoppedByOwner).toBe(false)
  })

  test("a coordinator session without a binding resolves its recorded project slug", async () => {
    const t = await setup("slugresolve")
    const unbound: Caller = { sessionID: "ses_coord", location: path.join(ROOT, "not-a-project") }
    const list = await t.service.taskAction(unbound, { action: "list" })
    expect(list.ok).toBe(true)
    expect(list.project.slug).toBe(t.slug)
  })

  test("worker names strip a leading task id from the derived label", async () => {
    const t = await setup("nameclean", { tasks: [{ title: "NAM 1 Depth pass", goal: "g", doneBar: "d" }] })
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    expect(spawn.ok).toBe(true)
    expect(spawn.worker.name).toBe(`${taskId} (W-1) Depth pass`)
  })

  test("attach wake:true and task list reconcile a missed session-idle hook", async () => {
    const t = await setup("healwake")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sid = spawn.worker.sessionID
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", taskId)
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "none\n", "utf8")
    const info = t.ctx.sessions.get(sid)
    info.time = { created: Date.now() - 5000, busy: Date.now() - 1000, idle: Date.now() - 500 }
    // No onIdle hook is called; attach wake:true must discover the idle worker itself.
    const attached = await t.service.projectAction(t.caller, { slug: t.slug, action: "attach", wake: true })
    expect(attached.reconciled?.some((r: any) => r.taskId === taskId && r.workerStatus === "finished")).toBe(true)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.status).toBe("finished")
    expect(state.tasks[0].worker.handledLine).toBe("none")

    const t2 = await setup("heallist")
    const task2 = `${t2.prefix}-1`
    const spawn2 = await t2.service.workerAction(t2.caller, { slug: t2.slug, action: "spawn", taskId: task2 })
    const done2 = path.join(t2.repo, ".opencode", "local-project-done", task2)
    await fsp.mkdir(path.dirname(done2), { recursive: true })
    await fsp.writeFile(done2, "none\n", "utf8")
    const info2 = t2.ctx.sessions.get(spawn2.worker.sessionID)
    info2.time = { created: Date.now() - 5000, busy: Date.now() - 1000, idle: Date.now() - 500 }
    const listed = await t2.service.taskAction(t2.caller, { slug: t2.slug, action: "list" })
    expect(listed.ok).toBe(true)
    state = JSON.parse(await fsp.readFile(path.join(t2.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.status).toBe("finished")
    expect(state.tasks[0].worker.handledLine).toBe("none")
  })

  test("model variants and project/tag worker-model defaults apply at spawn and replacement", async () => {
    const t = await setup("modeldefaults")
    const task1 = `${t.prefix}-1`
    const setDefault = await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_worker_model",
      model: "opencode-go/deepseek-v4.1-flash#high",
    })
    expect(setDefault.ok).toBe(true)
    const setMedia = await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_worker_model",
      tag: "Media",
      model: "opencode-go/muse-ember-1.1#high",
    })
    expect(setMedia.ok).toBe(true)
    const created = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Audio review", goal: "review audio", doneBar: "reviewed", tag: "media" }],
    })
    expect(created.ok).toBe(true)
    const mediaId = created.created[0].id

    const s1 = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: task1 })
    expect(s1.ok).toBe(true)
    expect(s1.worker.model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" })
    expect(t.ctx.created[0].input.model).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" })

    const s2 = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: mediaId })
    expect(s2.ok).toBe(true)
    expect(s2.worker.model).toEqual({ providerID: "opencode-go", id: "muse-ember-1.1", variant: "high" })

    // A replacement picks up the current tag mapping when no explicit model is passed.
    await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_worker_model",
      tag: "media",
      model: "opencode-go/other-model#low",
    })
    const replaced = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "steer",
      taskId: mediaId,
      kind: "corrective",
      replace: true,
      message: "retry with the new media model",
    })
    expect(replaced.ok).toBe(true)
    expect(replaced.replaced).toBe(true)
    expect(replaced.worker.model).toEqual({ providerID: "opencode-go", id: "other-model", variant: "low" })

    // A normal non-replacing steer rejects a model argument instead of silently ignoring it.
    const badSteer = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "steer",
      taskId: task1,
      message: "switch model without replacing",
      model: "opencode-go/deepseek-v4.1-flash#low",
    })
    expect(badSteer.ok).toBe(false)
    expect(badSteer.error).toContain("replace")

    // The replace action works without a message and normalizes an object id carrying #variant.
    const replacedNoMessage = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "replace",
      taskId: mediaId,
      model: { providerID: "opencode-go", id: "muse-ember-1.1#high" },
    })
    expect(replacedNoMessage.ok).toBe(true)
    expect(replacedNoMessage.replaced).toBe(true)
    expect(replacedNoMessage.worker.model).toEqual({ providerID: "opencode-go", id: "muse-ember-1.1", variant: "high" })
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Continue the task from the current checkout")

    // Explicit string model with a variant wins over project defaults.
    const third = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Manual model", goal: "g", doneBar: "d" }],
    })
    const s3 = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: third.created[0].id,
      model: "opencode-go/third-model#max",
    })
    expect(s3.ok).toBe(true)
    expect(s3.worker.model).toEqual({ providerID: "opencode-go", id: "third-model", variant: "max" })

    const alias = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "update",
      taskId: third.created[0].id,
      patch: { tags: ["Media"] },
    })
    expect(alias.ok).toBe(true)
    expect(alias.task.tag).toBe("media")
    const badPatch = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "update",
      taskId: third.created[0].id,
      patch: { bogus: true },
    })
    expect(badPatch.ok).toBe(false)
    expect(badPatch.error).toContain("Unknown task patch field")

    const cleared = await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_worker_model",
      tag: "media",
      model: null,
    })
    expect(cleared.ok).toBe(true)
    expect(cleared.workerModels.media).toBeUndefined()
  })

  test("reconciliation waits for running background shells and surfaces session provider errors", async () => {
    const t = await setup("bgrunning")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sid = spawn.worker.sessionID
    const info = t.ctx.sessions.get(sid)
    info.time = { created: Date.now() - 5000, busy: Date.now() - 1000, idle: Date.now() - 500 }
    {
      const sf = path.join(t.store, "state.json")
      const s = JSON.parse(await fsp.readFile(sf, "utf8"))
      s.tasks[0].worker.runningSince = Date.now() - 20_000
      await fsp.writeFile(sf, JSON.stringify(s, null, 2))
    }
    t.ctx.contexts.set(sid, [{ type: "shell", status: "running", shellID: "sh_1", command: "long compositing job" }])
    // No done line yet because the worker's background shell is still running: leave it running.
    await t.service.taskAction(t.caller, { slug: t.slug, action: "list" })
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.status).toBe("running")
    expect(t.ctx.synthetics.length).toBe(0)

    // Once the shell exits and the worker writes its done line, normal reconciliation finishes it.
    t.ctx.contexts.set(sid, [
      { type: "shell", status: "exited", shellID: "sh_1", command: "long compositing job" },
      { type: "assistant", content: [{ type: "text", text: "background job finished" }] },
    ])
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", taskId)
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "none\n", "utf8")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "list" })
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.status).toBe("finished")
    expect(state.tasks[0].worker.handledLine).toBe("none")

    // A provider failure with no done line is surfaced in the stopped wake reason.
    const t2 = await setup("providergone")
    const task2 = `${t2.prefix}-1`
    const spawn2 = await t2.service.workerAction(t2.caller, { slug: t2.slug, action: "spawn", taskId: task2 })
    const sid2 = spawn2.worker.sessionID
    t2.ctx.sessions.get(sid2).time = { created: Date.now() - 5000, busy: Date.now() - 1000, idle: Date.now() - 500 }
    {
      const sf2 = path.join(t2.store, "state.json")
      const s2 = JSON.parse(await fsp.readFile(sf2, "utf8"))
      s2.tasks[0].worker.runningSince = Date.now() - 20_000
      await fsp.writeFile(sf2, JSON.stringify(s2, null, 2))
    }
    t2.ctx.contexts.set(sid2, [
      {
        type: "idle",
        outcome: "failed",
        error: { type: "provider.no-route", message: "Model unavailable: opencode-go/muse-ember-1.1#high" },
      },
    ])
    await t2.service.taskAction(t2.caller, { slug: t2.slug, action: "list" })
    const state2 = JSON.parse(await fsp.readFile(path.join(t2.store, "state.json"), "utf8"))
    expect(state2.tasks[0].worker.status).toBe("stopped")
    expect(state2.tasks[0].worker.stoppedReason).toContain("Model unavailable")
    expect(t2.ctx.synthetics[t2.ctx.synthetics.length - 1].text).toContain("Model unavailable")
  })

  test("kickoff avoids duplicate section headings, repeated branch labels, and stripped hyphens", async () => {
    const t = await setup("formatkick", {
      tasks: [{ title: "LAB-14 Research pilot", goal: "g", doneBar: "5", constraints: "c" }],
    })
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    expect(spawn.ok).toBe(true)
    const text = t.ctx.prompts[t.ctx.prompts.length - 1].text
    expect(text).not.toContain("Workers rules:\n# Workers")
    expect(text).not.toContain("Boundaries:\n# Boundaries")
    expect(text).toContain("Workers rules:\n- You are")
    expect(text).toContain("Boundaries:\n- The coordinator")
    expect(text).toContain(`Branch: coord/${taskId} (worktree)`)
    expect(text).not.toContain(`worktree branch coord/${taskId}`)
    expect(text).toContain("Done bar:\n5")
    expect(spawn.worker.name).toBe(`${taskId} (W-1) LAB-14 Research pilot`)

    const t2 = await setup("formatship", { tasks: [{ title: "Ship it", goal: "g", doneBar: "d", shipPr: true }] })
    const task2 = `${t2.prefix}-1`
    const spawn2 = await t2.service.workerAction(t2.caller, { slug: t2.slug, action: "spawn", taskId: task2 })
    expect(spawn2.ok).toBe(true)
    const text2 = t2.ctx.prompts[t2.ctx.prompts.length - 1].text
    expect(text2).not.toContain("PR workflow:\n# Ship")
    expect(text2).toContain("PR workflow:\nUse when")
    expect(text).toContain("isolate per-task user-data")
  })

  test("no-done-line stops surface execution errors, stub labels, and a repeated-stop replace hint", async () => {
    const t = await setup("nodonehint")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sid = spawn.worker.sessionID
    const sf = path.join(t.store, "state.json")
    const makeIdle = async () => {
      t.ctx.sessions.get(sid).time = { created: Date.now() - 10_000, busy: Date.now() - 2_000, idle: Date.now() - 1_000 }
      const s = JSON.parse(await fsp.readFile(sf, "utf8"))
      s.tasks[0].worker.runningSince = Date.now() - 30_000
      await fsp.writeFile(sf, JSON.stringify(s, null, 2))
    }
    await makeIdle()
    t.ctx.contexts.set(sid, [{ type: "assistant", content: [{ type: "text", text: "still retrying" }] }])
    t.service.recordExecutionEvent({
      type: "session.execution.failed",
      data: {
        sessionID: sid,
        error: { type: "provider.invalid-request", message: "request contains 6 videos, exceeding the maximum of 5 allowed" },
      },
    })
    await t.service.taskAction(t.caller, { slug: t.slug, action: "list" })
    let state = JSON.parse(await fsp.readFile(sf, "utf8"))
    expect(state.tasks[0].worker.stoppedReason).toContain("provider.invalid-request")
    expect(state.tasks[0].noDoneStops).toBe(1)
    const firstWake = t.ctx.synthetics[t.ctx.synthetics.length - 1].text
    expect(firstWake).toContain("request contains 6 videos")
    expect(firstWake).toContain("Report (last message — no report written)")
    expect(firstWake).not.toContain("repeated no-done-line stop")

    const steer = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId, message: "try again" })
    expect(steer.ok).toBe(true)
    t.ctx.contexts.set(sid, [{ type: "assistant", content: [{ type: "text", text: "stopped again" }] }])
    await makeIdle()
    await t.service.taskAction(t.caller, { slug: t.slug, action: "list" })
    state = JSON.parse(await fsp.readFile(sf, "utf8"))
    expect(state.tasks[0].noDoneStops).toBe(2)
    const secondWake = t.ctx.synthetics[t.ctx.synthetics.length - 1].text
    expect(secondWake).toContain("repeated no-done-line stop")
    expect(secondWake).toContain("replace")
    expect(secondWake).toContain("fresh concise session")
  })

  test("add_note stores persistent coordinator notes and project add_decision is accepted", async () => {
    const t = await setup("notesalias")
    const taskId = `${t.prefix}-1`
    const decision = await t.service.projectAction(t.caller, { slug: t.slug, action: "add_decision", text: "project alias decision" })
    expect(decision.ok).toBe(true)
    const note = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "add_note",
      taskId,
      text: "Reviewer verified the logs; do not overwrite this with the next attempt report.",
    })
    expect(note.ok).toBe(true)
    expect(note.notesFile).toContain(`${taskId}-coordinator.md`)
    const got = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId, full: true })
    expect(got.coordinatorNotes).toContain("Reviewer verified the logs")
    const st = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(st.decisions.some((d: any) => d.text === "project alias decision")).toBe(true)
  })

  test("background work idle auto-resumes the worker once instead of finalizing", async () => {
    const t = await setup("bgresume")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sid = spawn.worker.sessionID
    const sf = path.join(t.store, "state.json")
    const ageWorker = async () => {
      const s = JSON.parse(await fsp.readFile(sf, "utf8"))
      s.tasks[0].worker.runningSince = Date.now() - 20_000
      await fsp.writeFile(sf, JSON.stringify(s, null, 2))
    }
    await ageWorker()
    const before = t.ctx.prompts.length
    const first = await t.service.onIdle(sid, [{ kind: "shell", sessionID: sid, shellID: "sh_1", command: "long job" }])
    expect(first.handled).toBe(false)
    expect((first as any).autoResumed).toBe(true)
    expect(t.ctx.prompts.length).toBe(before + 1)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Background processes from your session are still running")
    expect(t.ctx.synthetics.length).toBe(0)
    let state = JSON.parse(await fsp.readFile(sf, "utf8"))
    expect(state.tasks[0].worker.status).toBe("running")
    expect(state.tasks[0].worker.backgroundResumes).toBe(1)

    await ageWorker()
    const second = await t.service.onIdle(sid, [{ kind: "shell", sessionID: sid, shellID: "sh_1", command: "long job" }])
    expect(second.handled).toBe(false)
    expect((second as any).autoResumed).toBeUndefined()
    expect(t.ctx.prompts.length).toBe(before + 1)
    expect(t.ctx.synthetics.length).toBe(0)
  })

  test("a backgrounded shell tool with live metadata auto-resumes instead of stopping", async () => {
    const t = await setup("bgmetaresume")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sid = spawn.worker.sessionID
    const sf = path.join(t.store, "state.json")
    const s = JSON.parse(await fsp.readFile(sf, "utf8"))
    s.tasks[0].worker.runningSince = Date.now() - 20_000
    await fsp.writeFile(sf, JSON.stringify(s, null, 2))
    t.ctx.contexts.set(sid, [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "python long_gpu_pass.py", background: true },
              metadata: { status: "running", shellID: "sh_bg", pid: process.pid },
            },
          },
        ],
      },
    ])
    const before = t.ctx.prompts.length
    const res = await t.service.onIdle(sid)
    expect(res.handled).toBe(false)
    expect((res as any).autoResumed).toBe(true)
    expect(t.ctx.prompts.length).toBe(before + 1)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Wait for them in the foreground")
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("do not end your turn while a background command is running")
    expect(t.ctx.synthetics.length).toBe(0)
    const state = JSON.parse(await fsp.readFile(sf, "utf8"))
    expect(state.tasks[0].worker.status).toBe("running")
    expect(state.tasks[0].worker.backgroundResumes).toBe(1)
  })

  test("a transient session error auto-resumes once, then stops on a repeated failure", async () => {
    const t = await setup("transientresume")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sid = spawn.worker.sessionID
    const sf = path.join(t.store, "state.json")
    const ageWorker = async () => {
      const s = JSON.parse(await fsp.readFile(sf, "utf8"))
      s.tasks[0].worker.runningSince = Date.now() - 20_000
      await fsp.writeFile(sf, JSON.stringify(s, null, 2))
    }
    await ageWorker()
    t.ctx.contexts.set(sid, [{ type: "idle", error: { type: "aborted", message: "Step interrupted" } }])
    const before = t.ctx.prompts.length
    const first = await t.service.onIdle(sid)
    expect(first.handled).toBe(false)
    expect((first as any).autoResumed).toBe(true)
    expect(t.ctx.prompts.length).toBe(before + 1)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Step interrupted")
    expect(t.ctx.synthetics.length).toBe(0)
    let state = JSON.parse(await fsp.readFile(sf, "utf8"))
    expect(state.tasks[0].worker.status).toBe("running")
    expect(state.tasks[0].worker.transientResumes).toBe(1)

    await ageWorker()
    const second = await t.service.onIdle(sid)
    expect(second.handled).toBe(true)
    expect(second.workerStatus).toBe("stopped")
    expect(t.ctx.synthetics.length).toBe(1)
    expect(t.ctx.synthetics[0].text).toContain("Step interrupted")
    state = JSON.parse(await fsp.readFile(sf, "utf8"))
    expect(state.tasks[0].worker.status).toBe("stopped")
  })

  test("worker pause interrupts the worker but keeps the task resumable", async () => {
    const t = await setup("pauseworker")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sid = spawn.worker.sessionID
    const paused = await t.service.workerAction(t.caller, { slug: t.slug, action: "stop", taskId })
    expect(paused.ok).toBe(true)
    expect(paused.paused).toBe(true)
    expect(paused.worker.status).toBe("paused")
    expect(paused.task.status).toBe("In Progress")
    expect(t.ctx.interrupts).toContain(sid)
    const idle = await t.service.onIdle(sid)
    expect(idle.handled).toBe(false)
    const got = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId })
    expect(got.task.worker.status).toBe("paused")
    const resumed = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId, kind: "resume", message: "Resume now." })
    expect(resumed.ok).toBe(true)
    expect(resumed.worker.status).toBe("running")
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Resume now.")
  })

  test("task get returns a digest by default and full:true returns goals and notes", async () => {
    const t = await setup("digestget", {
      tasks: [{ title: "Long task", goal: `${"G".repeat(900)} GOALTAIL`, doneBar: "D", constraints: "C" }],
    })
    const taskId = `${t.prefix}-1`
    await t.service.taskAction(t.caller, { slug: t.slug, action: "add_note", taskId, text: "note body" })
    const longNote = await t.service.taskAction(t.caller, { slug: t.slug, action: "add_note", taskId, text: "N".repeat(900) })
    expect(longNote.warning).toContain("800")
    const digest = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId })
    expect(digest.task.goal).toBeUndefined()
    expect(digest.task.doneBar).toBeUndefined()
    expect(digest.task.reportPath).toBe(`internal/${taskId}.md`)
    expect(digest.task.nextAction).toContain("Spawn")
    expect(digest.task.worker).toBeNull()
    expect(digest.coordinatorNotes).toBeUndefined()
    const full = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId, full: true })
    expect(full.task.goal).toContain("GOALTAIL")
    expect(full.coordinatorNotes).toContain("note body")
  })

  test("completion recovers a stray root hash file as the done line and removes it", async () => {
    const t = await setup("straydone")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const sha = (await cmd(t.repo, ["rev-parse", "HEAD"])).trim()
    const stray = path.join(spawn.checkout, sha.slice(0, 7))
    await fsp.writeFile(stray, "", "utf8")
    const sf = path.join(t.store, "state.json")
    const s = JSON.parse(await fsp.readFile(sf, "utf8"))
    s.tasks[0].worker.runningSince = Date.now() - 20_000
    await fsp.writeFile(sf, JSON.stringify(s, null, 2))
    t.ctx.contexts.set(spawn.worker.sessionID, [{ type: "assistant", content: [{ type: "text", text: "done" }] }])
    const res = await t.service.onIdle(spawn.worker.sessionID)
    expect(res.handled).toBe(true)
    expect(res.workerStatus).toBe("finished")
    expect(res.doneLine).toBe(sha)
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].worker.status).toBe("finished")
    expect(state.tasks[0].worker.handledLine).toBe(sha)
    expect(await fsp.stat(stray).then(() => true).catch(() => false)).toBe(false)
  })

  test("completion wake reports a merge-check conflict against the base branch", async () => {
    const t = await setup("mergecheck", { files: { "README.md": "base\n" } })
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    await fsp.writeFile(path.join(spawn.checkout, "README.md"), "branch\n", "utf8")
    await cmd(spawn.checkout, ["add", "README.md"])
    await cmd(spawn.checkout, ["commit", "-m", `${taskId}: branch change`])
    const sha = (await cmd(spawn.checkout, ["rev-parse", "HEAD"])).trim()
    await fsp.writeFile(path.join(t.repo, "README.md"), "main\n", "utf8")
    await cmd(t.repo, ["add", "README.md"])
    await cmd(t.repo, ["commit", "-m", "main change"])
    const res = await finish(t.service, t.ctx, t.slug, taskId, sha, "done")
    expect(res.handled).toBe(true)
    expect(t.ctx.synthetics[t.ctx.synthetics.length - 1].text).toContain("Merge check: CONFLICT against main")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].mergeCheck.conflict).toBe(true)
    expect(state.tasks[0].mergeCheck.behind).toBe(1)
  })

  test("moving a task to For Review flags untracked checkout files", async () => {
    const t = await setup("untrackedreview")
    const taskId = `${t.prefix}-1`
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    await fsp.writeFile(path.join(spawn.checkout, "scratch.txt"), "leftover\n", "utf8")
    await finish(t.service, t.ctx, t.slug, taskId, "none", "done")
    const review = await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId, status: "For Review" })
    expect(review.ok).toBe(true)
    expect(review.warning).toContain("scratch.txt")
    expect(review.task.untrackedFiles).toContain("scratch.txt")
    const digest = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId })
    expect(digest.task.nextAction).toContain("untracked")
  })

  test("task update appends goal and done bar server-side", async () => {
    const t = await setup("appendpatch", { tasks: [{ title: "Append", goal: "Original goal", doneBar: "Original bar" }] })
    const taskId = `${t.prefix}-1`
    const res = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "update",
      taskId,
      patch: { goalAppend: "Extra goal.", doneBarAppend: "Extra bar." },
    })
    expect(res.ok).toBe(true)
    expect(res.task.goal).toBe("Original goal\n\nExtra goal.")
    expect(res.task.doneBar).toBe("Original bar\nExtra bar.")
    const empty = await t.service.taskAction(t.caller, { slug: t.slug, action: "update", taskId, patch: { goalAppend: "  " } })
    expect(empty.ok).toBe(false)
    expect(empty.error).toContain("goalAppend")
  })

  test("wake preview picks a summary line, hides boilerplate, and honors wakePreviewChars", async () => {
    const t = await setup("wakepreview", { tasks: [{ title: "Preview", goal: "g", doneBar: "d" }] })
    const taskId = `${t.prefix}-1`
    const set = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_wake_preview", wakePreviewChars: 60 })
    expect(set.ok).toBe(true)
    expect(set.wakePreviewChars).toBe(60)
    await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    const report = `done: 1 abc1234\nCheckout edited: C:/worktree\n\nSummary: Added the compact preview and verified it with tests.\nExtra detail that should be trimmed.`
    await finish(t.service, t.ctx, t.slug, taskId, "none", report)
    const wake = t.ctx.synthetics[t.ctx.synthetics.length - 1].text
    expect(wake).toContain("Summary: Added the compact preview")
    expect(wake).not.toContain("Checkout edited")
    expect(wake).not.toContain("Extra detail that should be trimmed")
    expect(wake).toContain("Report (preview; full: internal/")
  })

  test("light task get returns worker/joins/mergeCheck without the report digest", async () => {
    const t = await setup("lightget", { tasks: [{ title: "Light", goal: "g", doneBar: "d" }] })
    const taskId = `${t.prefix}-1`
    await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "update",
      taskId,
      patch: { joins: ["OTHER-1"], goalId: "g1" },
    })
    const digest = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId })
    expect(digest.task.joins).toEqual(["OTHER-1"])
    expect(digest.task.goalId).toBe("g1")
    expect(digest.task.reportPath).toContain(taskId)
    const light = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId, light: true })
    expect(light.task.id).toBe(taskId)
    expect(light.task.joins).toEqual(["OTHER-1"])
    expect(light.task.worker).toBeNull()
    expect(light.task.reportPreview).toBeUndefined()
    expect(light.task.reportPath).toBeUndefined()
    expect(light.task.nextAction).toBeUndefined()
  })

  test("merge_local markDone accepts the task in the same call", async () => {
    const t = await setup("mergemarkdone", { tasks: [{ title: "Mark done", goal: "g", doneBar: "d" }] })
    const taskId = `${t.prefix}-1`
    const sp = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    await fsp.writeFile(path.join(sp.checkout, "task.txt"), "work\n", "utf8")
    await cmd(sp.checkout, ["add", "task.txt"])
    await cmd(sp.checkout, ["commit", "-m", `${taskId}: add task`])
    await finish(t.service, t.ctx, t.slug, taskId, "none", "done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId, status: "For Review" })
    await t.service.projectAction(t.caller, { slug: t.slug, action: "set_verify", command: 'node -e "console.log(\'verify ok\')"' })
    const merged = await t.service.prAction(t.caller, {
      slug: t.slug,
      action: "merge_local",
      taskId,
      baseBranch: "main",
      markDone: true,
      verify: true,
    })
    expect(merged.ok).toBe(true)
    expect(merged.done).toBe(true)
    expect(merged.verify.ok).toBe(true)
    expect(merged.verify.status).toBe("pass")
    expect(merged.verify.lines.join("\n")).toContain("verify ok")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].status).toBe("Done")
    expect(state.tasks[0].mergedAt).toBeTruthy()
  })

  test("project goal preamble is prepended to new worker kickoffs", async () => {
    const t = await setup("preamble", { tasks: [{ title: "Preamble", goal: "Task-specific goal.", doneBar: "d" }] })
    const taskId = `${t.prefix}-1`
    const set = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_preamble", text: "STANDING ART RULES.\nUse gothic woodcut." })
    expect(set.ok).toBe(true)
    expect(set.goalPreamble).toContain("STANDING ART RULES.")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    expect(spawn.ok).toBe(true)
    const prompt = t.ctx.prompts[t.ctx.prompts.length - 1].text
    expect(prompt).toContain("Goal:\nSTANDING ART RULES.\nUse gothic woodcut.\n\nTask-specific goal.")
    const cleared = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_preamble", text: "" })
    expect(cleared.ok).toBe(true)
    expect(cleared.goalPreamble).toBeNull()
  })

  test("worker routing windows select a route and quota stops fall through to the next model", async () => {
    expect(workerRouteMatches({ days: "Mon-Fri", start: "08:00", end: "19:00", tz: "UTC", chain: ["a/b"] }, Date.UTC(2026, 11, 30, 12, 0))).toBe(true)
    expect(workerRouteMatches({ days: "Mon-Fri", start: "08:00", end: "19:00", tz: "UTC", chain: ["a/b"] }, Date.UTC(2026, 11, 30, 20, 0))).toBe(false)
    expect(workerRouteMatches({ days: "Mon-Fri", start: "19:00", end: "08:00", tz: "UTC", chain: ["a/b"] }, Date.UTC(2026, 11, 30, 2, 0))).toBe(true)
    expect(workerRouteMatches({ days: "Mon-Fri", start: "08:00", end: "19:00", tz: "UTC", chain: ["a/b"] }, Date.UTC(2026, 11, 30, 2, 0))).toBe(false)
    const t = await setup("routing")
    const taskId = `${t.prefix}-1`
    const set = await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_worker_routing",
      workerRouting: [{ days: "daily", chain: ["opencode-go/primary-one#high", "opencode-go/fallback-two#low"] }],
    })
    expect(set.ok).toBe(true)
    expect(set.workerRouting[0].chain).toEqual(["opencode-go/primary-one#high", "opencode-go/fallback-two#low"])
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId })
    expect(spawn.ok).toBe(true)
    expect(spawn.worker.model).toEqual({ providerID: "opencode-go", id: "primary-one", variant: "high" })
    expect(spawn.worker.route).toEqual({ index: 0, chain: ["opencode-go/primary-one#high", "opencode-go/fallback-two#low"] })
    const sid = spawn.worker.sessionID
    const sf = path.join(t.store, "state.json")
    const ageWorker = async () => {
      const s = JSON.parse(await fsp.readFile(sf, "utf8"))
      s.tasks[0].worker.runningSince = Date.now() - 20_000
      await fsp.writeFile(sf, JSON.stringify(s, null, 2))
    }
    await ageWorker()
    t.ctx.contexts.set(sid, [{ type: "idle", error: { type: "provider.rate_limit", message: "Rate limited" } }])
    const fallback = await t.service.onIdle(sid)
    expect((fallback as any).autoFallback).toBe(true)
    expect(t.ctx.synthetics.length).toBe(0)
    expect(t.ctx.created.length).toBe(2)
    expect(t.ctx.created[1].input.model).toEqual({ providerID: "opencode-go", id: "fallback-two", variant: "low" })
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("fallback-two")
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Handoff: checkout HEAD")
    let state = JSON.parse(await fsp.readFile(sf, "utf8"))
    expect(state.tasks[0].worker.model).toEqual({ providerID: "opencode-go", id: "fallback-two", variant: "low" })
    expect(state.tasks[0].worker.routeIndex).toBe(1)
    expect(state.tasks[0].worker.status).toBe("running")

    // The last route has no next fallback, so the quota stop wakes the coordinator with triage facts.
    const sid2 = state.tasks[0].worker.sessionID
    await ageWorker()
    t.ctx.contexts.set(sid2, [{ type: "idle", error: { type: "provider.rate_limit", message: "Rate limited" } }])
    const finalStop = await t.service.onIdle(sid2)
    expect(finalStop.handled).toBe(true)
    expect(t.ctx.synthetics.length).toBe(1)
    expect(t.ctx.synthetics[0].text).toContain("Rate limited")
    expect(t.ctx.synthetics[0].text).toContain("Checkout: HEAD")
  })

  test("project verify command reports pass, known flakes, and failures", async () => {
    const t = await setup("verifyhook")
    const setToo = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_verify", command: "echo verify-me" })
    expect(setToo.ok).toBe(true)
    const set = await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_verify",
      command: 'node -e "console.log(\'== 3/3 tests passed\')"',
    })
    expect(set.ok).toBe(true)
    const pass = await t.service.prAction(t.caller, { slug: t.slug, action: "verify" })
    expect(pass.ok).toBe(true)
    expect(pass.status).toBe("pass")
    expect(pass.lines.join("\n")).toContain("3/3 tests passed")

    const setFail = await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_verify",
      command: 'node -e "console.log(\'FAIL tests/run_tests.gd :: GRA-30 boss counter pill min-gap\'); console.log(\'== 2 passed, 1 failed\'); process.exit(1)"',
    })
    expect(setFail.ok).toBe(true)
    await t.service.projectAction(t.caller, { slug: t.slug, action: "set_known_flakes", knownFlakes: ["GRA-30"] })
    const flake = await t.service.prAction(t.caller, { slug: t.slug, action: "verify" })
    expect(flake.ok).toBe(true)
    expect(flake.status).toBe("pass-with-known-flake")
    expect(flake.flakes).toContain("GRA-30")
    await t.service.projectAction(t.caller, { slug: t.slug, action: "set_known_flakes", knownFlakes: ["OTHER"] })
    const fail = await t.service.prAction(t.caller, { slug: t.slug, action: "verify" })
    expect(fail.ok).toBe(false)
    expect(fail.status).toBe("fail")
  })

  test("autoStart queued task spawns when its joined task reaches Done", async () => {
    const t = await setup("autostart", { tasks: [{ title: "First", goal: "g", doneBar: "d" }] })
    const task1 = `${t.prefix}-1`
    const created = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Second", goal: "g2", doneBar: "d2", joins: [task1], autoStart: true }],
    })
    const task2 = created.created[0].id
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: task1 })
    expect(spawn.ok).toBe(true)
    await finish(t.service, t.ctx, t.slug, task1, "none", "done")
    const done = await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: task1, status: "Done" })
    expect(done.ok).toBe(true)
    expect(done.autoStarted?.[0]?.taskId).toBe(task2)
    expect(done.autoStarted?.[0]?.ok).toBe(true)
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const second = state.tasks.find((x: any) => x.id === task2)
    expect(second.status).toBe("In Progress")
    expect(second.worker?.status).toBe("running")
  })
})
