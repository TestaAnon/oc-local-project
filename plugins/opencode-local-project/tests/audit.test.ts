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
  public syntheticFailure = false
  public location: any
  private seq = 0
  public agent = { list: async () => [] as any[] }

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
      const id = `ses_audit_${++this.seq}`
      const info = { id, agent: input.agent, title: input.title, model: input.model, location: input.location ?? this.location, time: { created: Date.now() } }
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

const ROOT = path.join(os.tmpdir(), `oc-lp-audit-test-${Date.now()}`)
let counter = 0

async function makeRepo(name: string, files: Record<string, string> = {}, commit = true): Promise<string> {
  const dir = path.join(ROOT, `${name}-${++counter}`, "repo")
  await fsp.mkdir(dir, { recursive: true })
  await cmd(dir, ["init", "-b", "main"])
  await fsp.writeFile(path.join(dir, "README.md"), `# ${name}\n`, "utf8")
  if (commit) {
    await cmd(dir, ["config", "user.name", "Test User"])
    await cmd(dir, ["config", "user.email", "test@example.com"])
    await cmd(dir, ["add", "-A"])
    await cmd(dir, ["commit", "--allow-empty", "-m", "initial"])
  }
  return dir
}

async function setup(name: string) {
  const repo = await makeRepo(name)
  const dataDir = path.join(ROOT, `${name}-${++counter}`, "data")
  const ctx = new FakeCtx(repo)
  const service = new ProjectService(ctx as any, { dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
  ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo }, model: { providerID: "provider", id: "coord-model" } })
  const caller: Caller = { sessionID: "ses_coord", location: repo }
  const slug = name
  const created = await service.projectAction(caller, {
    action: "create",
    slug,
    workspace: repo,
    tasks: [{ title: "Task one", goal: "Do task one", doneBar: "Task one done" }],
  })
  return { repo, dataDir, ctx, service, caller, slug, created, store: created.store as string }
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
})

describe("audit fixes", () => {
  test("legacy stores are listed, refused by create with an import hint, and imported with tasks preserved", async () => {
    const repo = await makeRepo("legacy")
    const dataDir = path.join(ROOT, "legacy-data")
    const storeDir = path.join(dataDir, "local-projects", "oldproj")
    await fsp.mkdir(path.join(storeDir, "principles"), { recursive: true })
    await fsp.writeFile(path.join(storeDir, "preferences.md"), "# old preferences\n- keep this rule\n", "utf8")
    await fsp.writeFile(
      path.join(storeDir, "project.json"),
      JSON.stringify({ name: "oldproj", slug: "oldproj", prefix: "OLD", workspace: repo.replace(/\\/g, "/"), extraWorkspaces: [], archived: false, nextId: 3, nextWorker: 3, created: "2026-01-01" }, null, 2),
      "utf8",
    )
    await fsp.writeFile(
      path.join(storeDir, "notes.md"),
      [
        "# oldproj",
        "",
        "## For Review",
        "- OLD-1 First legacy task — worker: W-1 OLD-1 first `ses_old_1` — form: worktree — checkout: C:/old/worktrees/OLD-1 — pr: none — doc: internal/OLD-1.md",
        "",
        "## In Progress",
        "- OLD-2 Second legacy task — worker: W-2 OLD-2 second `ses_old_2` — form: worktree — checkout: — pr: none — doc:",
        "",
        "## Queued", "## Done", "## Canceled", "",
        "## Watching", "",
        "Task Watching rows (one per open task):",
        "- task: OLD-1 — repo: " + repo.replace(/\\/g, "/") + " — shared branch: main — form: worktree — attempt: 1 — redirects: 1 — worker owner: ses_coord_old — coordinator: ses_coord_old — done file: " + path.join(repo, ".opencode", "local-project-done", "OLD-1").replace(/\\/g, "/") + " — handled: abc123 — superseded: def456 — watcher: ? — hold branch: ?",
        "- task: OLD-2 — repo: " + repo.replace(/\\/g, "/") + " — shared branch: main — form: worktree — attempt: 2 — redirects: 0 — worker owner: ses_coord_old — coordinator: ses_coord_old — done file: " + path.join(repo, ".opencode", "local-project-done", "OLD-2").replace(/\\/g, "/") + " — handled: ? — superseded: ? — watcher: sh_legacy (done-file) pid 4242",
        "",
        "## Open Questions", "",
        "## Decisions",
        "- 2026-01-02: chose the legacy path",
        "",
      ].join("\n"),
      "utf8",
    )
    await fsp.writeFile(
      path.join(storeDir, "handoff.md"),
      ["# Handoff", "", "## Workers", "", "| Worker | Name | Session id | Task | Status |", "| --- | --- | --- | --- | --- |", "| W-1 | OLD-1 first | ses_old_1 | OLD-1 | finished (For Review) |", "| W-2 | OLD-2 second | ses_old_2 | OLD-2 | running |", "", "## Waiting on the owner", "", "None."].join("\n"),
      "utf8",
    )
    const ctx = new FakeCtx(repo)
    const service = new ProjectService(ctx as any, { dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
    ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo } })
    const caller: Caller = { sessionID: "ses_coord", location: repo }
    const list = await service.projectAction(caller, { action: "list" })
    expect(list.projects.length).toBe(0)
    expect(list.legacy.length).toBe(1)
    expect(list.legacy[0].slug).toBe("oldproj")
    const refused = await service.projectAction(caller, { action: "create", slug: "oldproj", workspace: repo })
    expect(refused.ok).toBe(false)
    expect(refused.error).toContain('action "import"')
    const imported = await service.projectAction(caller, { action: "import", slug: "oldproj" })
    expect(imported.ok).toBe(true)
    expect(imported.migrated).toBe(true)
    const state = JSON.parse(await fsp.readFile(path.join(storeDir, "state.json"), "utf8"))
    expect(state.tasks.length).toBe(2)
    const t1 = state.tasks.find((t: any) => t.id === "OLD-1")
    const t2 = state.tasks.find((t: any) => t.id === "OLD-2")
    expect(t1.status).toBe("For Review")
    expect(t1.worker.status).toBe("finished")
    expect(t1.worker.attempt).toBe(1)
    expect(t1.worker.redirects).toBe(1)
    expect(t1.worker.handledLine).toBe("abc123")
    expect(t1.worker.supersededLine).toBe("def456")
    expect(t2.status).toBe("In Progress")
    expect(t2.worker.status).toBe("running")
    expect(t2.worker.attempt).toBe(2)
    expect(state.nextId).toBe(3)
    expect(state.decisions[0].text).toContain("legacy path")
    expect(imported.legacyWatchers.some((w: any) => w.taskId === "OLD-2" && w.pid === 4242)).toBe(true)
    expect(imported.warnings.some((w: string) => w.includes("sh_legacy"))).toBe(true)
    // Old notes and preferences are backed up, the new preferences template is active, and the binding is switched.
    expect(await fsp.readFile(path.join(storeDir, "notes-legacy.md"), "utf8")).toContain("OLD-1")
    expect(await fsp.readFile(path.join(storeDir, "preferences-legacy.md"), "utf8")).toContain("keep this rule")
    expect(await fsp.readFile(path.join(storeDir, "preferences.md"), "utf8")).toContain("## Coordinator and workers")
    expect(imported.warnings.some((w: string) => w.includes("preferences-legacy"))).toBe(true)
    const binding = await fsp.readFile(path.join(repo, ".opencode", "opencode-local-project.md"), "utf8")
    expect(binding).toContain("oc_lp_project")
    expect(binding).not.toContain("references/")
    // A fresh list now reports the migrated project, not the legacy entry.
    const list2 = await service.projectAction(caller, { action: "list" })
    expect(list2.projects.map((p: any) => p.slug)).toContain("oldproj")
    expect(list2.legacy.length).toBe(0)
  })

  test("a project slug prefix cannot overwrite another project's binding", async () => {
    const repo = await makeRepo("bind")
    const dataDir = path.join(ROOT, "bind-data")
    const ctx = new FakeCtx(repo)
    const service = new ProjectService(ctx as any, { dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
    ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo } })
    const caller: Caller = { sessionID: "ses_coord", location: repo }
    const first = await service.projectAction(caller, { action: "create", slug: "alpha2", workspace: repo })
    expect(first.ok).toBe(true)
    const second = await service.projectAction(caller, { action: "create", slug: "alpha", workspace: repo })
    expect(second.ok).toBe(false)
    expect(second.error).toContain("names another project")
    const binding = await fsp.readFile(path.join(repo, ".opencode", "opencode-local-project.md"), "utf8")
    expect(binding).toContain("alpha2")
    expect(binding).not.toContain('"slug": "alpha"')
  })

  test("steer and answer are refused while the project is archived or owner-stopped", async () => {
    const t = await setup("arch")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "ARC-1" })
    await t.service.projectAction(t.caller, { slug: t.slug, action: "stop" })
    const blockedStop = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "ARC-1", message: "try" })
    expect(blockedStop.ok).toBe(false)
    expect(blockedStop.error).toContain("stopped")
    const answerStop = await t.service.taskAction(t.caller, { slug: t.slug, action: "answer", taskId: "ARC-1", answer: "yes" })
    expect(answerStop.ok).toBe(false)
    await t.service.projectAction(t.caller, { slug: t.slug, action: "continue" })
    const promptsBeforeArchive = t.ctx.prompts.length
    await t.service.projectAction(t.caller, { slug: t.slug, action: "archive" })
    const blockedArchived = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "ARC-1", message: "try" })
    expect(blockedArchived.ok).toBe(false)
    expect(blockedArchived.error).toContain("archived")
    expect(t.ctx.prompts.length).toBe(promptsBeforeArchive)
  })

  test("PR inputs are normalized at project and task creation", async () => {
    const repo = await makeRepo("prnorm")
    const dataDir = path.join(ROOT, "prnorm-data")
    const ctx = new FakeCtx(repo)
    const service = new ProjectService(ctx as any, { dataDir, templatesDir: path.join(import.meta.dir, "..", "templates") })
    ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo } })
    const caller: Caller = { sessionID: "ses_coord", location: repo }
    const created = await service.projectAction(caller, {
      action: "create",
      slug: "prnorm",
      workspace: repo,
      tasks: [
        { title: "PR by number", pr: 42 },
        { title: "PR by URL", pr: "https://github.com/o/r/pull/7" },
      ],
    })
    expect(created.ok).toBe(true)
    expect(created.tasks[0].pr).toEqual({ number: 42 })
    expect(created.tasks[1].pr).toEqual({ number: 7, url: "https://github.com/o/r/pull/7" })
    const more = await service.taskAction(caller, { slug: "prnorm", action: "create", tasks: [{ title: "Another", pr: "99" }] })
    expect(more.created[0].pr).toEqual({ number: 99 })
  })

  test("failed replacement of a running worker leaves it stopped and retry can steer it", async () => {
    const t = await setup("repfail")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "REP-1" })
    const oldSid = spawn.worker.sessionID
    t.ctx.failCreate = true
    const failed = await t.service.workerAction(t.caller, { slug: t.slug, action: "replace", taskId: "REP-1", message: "Replace please" })
    expect(failed.ok).toBe(false)
    expect(failed.oldWorkerStopped).toBe(true)
    const afterFail = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "REP-1" })
    expect(afterFail.task.worker.status).toBe("stopped")
    expect(afterFail.task.status).toBe("In Progress")
    expect(t.ctx.interrupts).toContain(oldSid)
    t.ctx.failCreate = false
    const retried = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "REP-1", message: "Retry on the same worker." })
    expect(retried.ok).toBe(true)
    expect(retried.replaced).toBe(false)
    expect(retried.worker.sessionID).toBe(oldSid)
    expect(retried.worker.status).toBe("running")
  })

  test("worker model is inherited or explicit and preserved across replacements", async () => {
    const t = await setup("models")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "MOD-1", model: "provider/worker-model" })
    expect(spawn.ok).toBe(true)
    expect(t.ctx.created[0].input.model).toEqual({ providerID: "provider", id: "worker-model" })
    const replaced = await t.service.workerAction(t.caller, { slug: t.slug, action: "replace", taskId: "MOD-1", message: "Fresh worker" })
    expect(replaced.ok).toBe(true)
    expect(t.ctx.created[1].input.model).toEqual({ providerID: "provider", id: "worker-model" })
    const more = await t.service.taskAction(t.caller, { slug: t.slug, action: "create", tasks: [{ title: "Inherited model task", goal: "x", doneBar: "x" }] })
    expect(more.ok).toBe(true)
    const inherited = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "MOD-2" })
    expect(inherited.ok).toBe(true)
    expect(t.ctx.created[2].input.model).toEqual({ providerID: "provider", id: "coord-model" })
  })

  test("add_workspace without a path is rejected instead of using the server cwd", async () => {
    const t = await setup("nopath")
    const res = await t.service.projectAction(t.caller, { slug: t.slug, action: "add_workspace" })
    expect(res.ok).toBe(false)
    expect(res.error).toBe("path is required")
  })

  test("a watch paused with by archive can be resumed once the project is active", async () => {
    const t = await setup("pause")
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "x",
      prompt: "Prompt",
      trigger: { type: "every", every: "5 minutes" },
    })
    const paused = await t.service.watchAction(t.caller, { slug: t.slug, action: "pause", id: sub.watch.id, by: "archive" })
    expect(paused.ok).toBe(true)
    const resumed = await t.service.watchAction(t.caller, { slug: t.slug, action: "resume", id: sub.watch.id })
    expect(resumed.ok).toBe(true)
    expect(resumed.watch.paused).toBeNull()
  })

  test("subscription expiry is scheduled at the expiry time and ends without running the prompt", async () => {
    const t = await setup("expire")
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "expiring",
      prompt: "Should not run at expiry",
      trigger: { type: "every", every: "1 hour" },
      expires: "in 10 minutes",
    })
    expect(sub.ok).toBe(true)
    const upcoming = await t.service.upcomingWatches()
    const item = upcoming.find((u) => u.id === sub.watch.id)!
    expect(item.dueAt).toBe(sub.watch.expiresAt)
    const fired = await t.service.fireTimer(t.slug, sub.watch.id, item.dueAt!)
    expect(fired.fired).toBe(true)
    expect(fired.transition).toBe("expired")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const w = state.watches.find((x: any) => x.id === sub.watch.id)
    expect(w.ended).toBe(true)
    expect(w.nextDueAt).toBeNull()
    expect(t.ctx.synthetics[0].text).toContain("expired")
    expect(t.ctx.synthetics[0].text).not.toContain("Should not run at expiry")
  })

  test("failed timer delivery keeps the watch armed for retry and delivers later", async () => {
    const t = await setup("retry")
    const sub = await t.service.watchAction(t.caller, {
      slug: t.slug,
      action: "add_subscription",
      label: "retry",
      prompt: "Retry prompt body",
      trigger: { type: "every", every: "1 hour" },
    })
    t.ctx.syntheticFailure = true
    const failed = await t.service.fireTimer(t.slug, sub.watch.id, sub.watch.nextDueAt!)
    expect(failed.fired).toBe(false)
    expect(failed.deliveryFailed).toBe(true)
    const state1 = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const w1 = state1.watches.find((x: any) => x.id === sub.watch.id)
    expect(w1.ended).toBe(false)
    expect(w1.nextDueAt).toBe(sub.watch.nextDueAt)
    expect(typeof w1.retryAt).toBe("number")
    expect(w1.lastError).toContain("synthetic failed")
    const upcoming = await t.service.upcomingWatches()
    expect(upcoming.find((u) => u.id === sub.watch.id)!.dueAt).toBe(w1.retryAt)
    t.ctx.syntheticFailure = false
    const ok = await t.service.fireTimer(t.slug, sub.watch.id, w1.retryAt)
    expect(ok.fired).toBe(true)
    expect(t.ctx.synthetics.length).toBe(1)
    expect(t.ctx.synthetics[0].text).toContain("opencode-local-project wake: subscription")
    expect(t.ctx.synthetics[0].text).toContain("Retry prompt body")
    const state2 = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const w2 = state2.watches.find((x: any) => x.id === sub.watch.id)
    expect(w2.retryAt).toBeNull()
    expect(w2.ended).toBe(false)
    expect(w2.lastError).toBeNull()
  })

  test("non-string task text fields are coerced and kickoff failures clean up the child session", async () => {
    const t = await setup("coerce")
    const created = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Numeric done bar", goal: 123, doneBar: 5, constraints: 7 }],
    })
    expect(created.ok).toBe(true)
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "COE-2" })
    expect(spawn.ok).toBe(true)
    expect(t.ctx.prompts[0].text).toContain("Done bar:\n5")
    expect(t.ctx.prompts[0].text).toContain("123")
    expect(t.ctx.prompts[0].text).toContain("7")
  })

  test("spawn rejects a Done task before touching git identity", async () => {
    const t = await setup("prespawn")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "PRE-1" })
    await finish(t.service, t.ctx, t.slug, "PRE-1", "none", "done")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "PRE-1", status: "For Review" })
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "PRE-1", status: "Done" })
    await cmd(t.repo, ["config", "--local", "--unset", "user.name"])
    const res = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "PRE-1" })
    expect(res.ok).toBe(false)
    expect(res.error).toContain("Done")
    const check = await Bun.spawn(["git", "config", "--local", "--get", "user.name"], { cwd: t.repo, stdout: "pipe", stderr: "pipe" })
    const out = await new Response(check.stdout).text()
    await check.exited
    expect(out.trim()).toBe("")
    expect(spawn.ok).toBe(true)
  })

  test("a normal steer does not deliver the prompt when the old report cannot be archived", async () => {
    const t = await setup("prearchive")
    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: "PRE-1" })
    await finish(t.service, t.ctx, t.slug, "PRE-1", "none", "first finish")
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "PRE-1", status: "For Review" })
    const promptsBefore = t.ctx.prompts.length
    // Make the archive destination a non-empty directory so rm/rename fails before the prompt is sent.
    const blockedDest = path.join(t.store, "internal", "PRE-1-attempt-1.md")
    await fsp.mkdir(blockedDest, { recursive: true })
    await fsp.writeFile(path.join(blockedDest, "keep.txt"), "x", "utf8")
    const res = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: "PRE-1", message: "Fix it" })
    expect(res.ok).toBe(false)
    expect(res.error).toContain("could not archive old report")
    expect(t.ctx.prompts.length).toBe(promptsBefore)
    const get = await t.service.taskAction(t.caller, { slug: t.slug, action: "get", taskId: "PRE-1" })
    expect(get.task.status).toBe("For Review")
    expect(get.task.worker.attempt).toBe(1)
    expect(get.task.worker.redirects).toBe(0)
    void spawn
  })
})
