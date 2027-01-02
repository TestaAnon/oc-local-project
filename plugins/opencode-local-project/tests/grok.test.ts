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
      const id = `ses_test_${++this.seq}`
      const info = {
        id,
        agent: input.agent,
        title: input.title,
        location: input.location ?? this.location,
        time: { created: Date.now() },
      }
      this.sessions.set(id, info)
      this.created.push({ id, input })
      return info
    },
    prompt: async (input: any) => {
      if (!this.sessions.has(input.sessionID)) throw new Error("session not found: " + input.sessionID)
      this.prompts.push(input)
      return { id: `msg_${this.prompts.length}`, sessionID: input.sessionID, type: "user", delivery: input.delivery ?? "steer" }
    },
    synthetic: async (input: any) => {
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

const ROOT = path.join(os.tmpdir(), `oc-lp-grok-test-${Date.now()}`)
const fakeScript = path.join(import.meta.dir, "fake-grok.ts")
const templatesDir = path.join(import.meta.dir, "..", "templates")
let counter = 0
const services: ProjectService[] = []

afterAll(async () => {
  for (const s of services) await s.dispose().catch(() => {})
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {})
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(fn: () => boolean | Promise<boolean>, label: string, timeout = 6000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    try {
      if (await fn()) return
    } catch {}
    await sleep(25)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function makeRepo(name: string): Promise<string> {
  const dir = path.join(ROOT, `${name}-${++counter}`, "repo")
  await fsp.mkdir(dir, { recursive: true })
  await cmd(dir, ["init", "-b", "main"])
  await fsp.writeFile(path.join(dir, "README.md"), `# ${name}\n`, "utf8")
  await cmd(dir, ["config", "user.name", "Test User"])
  await cmd(dir, ["config", "user.email", "test@example.com"])
  await cmd(dir, ["add", "-A"])
  await cmd(dir, ["commit", "--allow-empty", "-m", "initial"])
  return dir
}

function grokConfig(fakeDir: string, logFile: string, extraEnv: Record<string, string> = {}) {
  return {
    command: process.execPath,
    commandArgs: [fakeScript],
    env: {
      FAKE_GROK_DIR: fakeDir,
      FAKE_GROK_LOG: logFile,
      ...extraEnv,
    },
    requestTimeoutMs: 10_000,
  }
}

async function setup(name: string, opts: { grokEnv?: Record<string, string> } = {}) {
  const repo = await makeRepo(name)
  const dataDir = path.join(ROOT, `${name}-${++counter}`, "data")
  const fakeDir = path.join(ROOT, `${name}-${++counter}`, "fake-grok")
  const logFile = path.join(fakeDir, "log.jsonl")
  const ctx = new FakeCtx(repo)
  ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo } })
  const service = new ProjectService(ctx as any, {
    dataDir,
    templatesDir,
    grok: grokConfig(fakeDir, logFile, opts.grokEnv ?? {}),
  })
  services.push(service)
  const caller: Caller = { sessionID: "ses_coord", location: repo }
  const slug = name
  const created = await service.projectAction(caller, {
    action: "create",
    slug,
    workspace: repo,
    tasks: [{ title: "Build the widget", goal: "Build the widget in the repo", doneBar: "Widget works" }],
  })
  return {
    repo,
    dataDir,
    fakeDir,
    logFile,
    ctx,
    service,
    caller,
    slug,
    created,
    store: created.store as string,
    taskId: created.tasks[0].id as string,
  }
}

async function readLog(logFile: string): Promise<any[]> {
  let text = ""
  try {
    text = await fsp.readFile(logFile, "utf8")
  } catch {
    return []
  }
  const out: any[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {}
  }
  return out
}

async function waitForLog(logFile: string, pred: (e: any) => boolean, label: string, timeout = 6000): Promise<any> {
  let hit: any = null
  await waitFor(async () => {
    const entries = await readLog(logFile)
    hit = entries.find(pred) ?? null
    return Boolean(hit)
  }, `${label} in fake Grok log`)
  return hit
}

async function waitForLogCount(logFile: string, pred: (e: any) => boolean, count: number, label: string, timeout = 6000): Promise<any[]> {
  let hits: any[] = []
  await waitFor(async () => {
    hits = (await readLog(logFile)).filter(pred)
    return hits.length >= count
  }, `${count} ${label} entries in fake Grok log`)
  return hits
}

async function readState(store: string): Promise<any> {
  return JSON.parse(await fsp.readFile(path.join(store, "state.json"), "utf8"))
}

async function waitForWorker(store: string, taskId: string, pred: (w: any, task: any) => boolean, label: string, timeout = 6000): Promise<{ state: any; task: any; worker: any }> {
  let out: any = null
  await waitFor(async () => {
    const state = await readState(store)
    const task = state.tasks.find((t: any) => t.id === taskId)
    if (task?.worker && pred(task.worker, task)) {
      out = { state, task, worker: task.worker }
      return true
    }
    return false
  }, label, timeout)
  return out!
}

async function writeDone(repo: string, taskId: string, line: string): Promise<void> {
  const file = path.join(repo, ".opencode", "local-project-done", taskId)
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, line + "\n", "utf8")
}

async function spawnGrok(t: Awaited<ReturnType<typeof setup>>, extra: Record<string, any> = {}) {
  const res = await t.service.workerAction(t.caller, {
    slug: t.slug,
    action: "spawn",
    taskId: t.taskId,
    runtime: "grok-build-cli",
    model: "grok/grok-4.7#high",
    ...extra,
  })
  expect(res.ok).toBe(true)
  return res
}

describe("grok-build-cli worker runtime", () => {
  test("spawns with project runtime/model mapping, completes once, and steers the same session on follow-up", async () => {
    const t = await setup("grokbasic")
    const rt = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_runtime", runtime: "grok-build-cli" })
    expect(rt.ok).toBe(true)
    expect(rt.workerRuntime).toBe("grok-build-cli")
    const md = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_model", model: "xai/grok-4.7#high" })
    expect(md.ok).toBe(true)
    expect(md.workerModel).toBe("xai/grok-4.7#high")

    const spawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: t.taskId })
    expect(spawn.ok).toBe(true)
    expect(spawn.runtime).toBe("grok-build-cli")
    expect(spawn.worker.runtime).toBe("grok-build-cli")
    expect(spawn.worker.model).toEqual({ providerID: "xai", id: "grok-4.7", variant: "high" })
    expect(spawn.worker.status).toBe("running")
    expect(spawn.worker.sessionID.startsWith("fake-grok-session-")).toBe(true)
    expect(t.ctx.created.length).toBe(0)
    expect(t.ctx.prompts.length).toBe(0)

    const start = await waitForLog(t.logFile, (e) => e.type === "process-start", "process-start")
    expect(start.args).toContain("agent")
    expect(start.args).toContain("--always-approve")
    expect(start.args).toContain("--no-leader")
    expect(start.args).toContain("stdio")
    expect(start.args).not.toContain("--reasoning-effort")
    const modelFlagIndex = start.args.indexOf("--model")
    expect(modelFlagIndex).toBeGreaterThanOrEqual(0)
    expect(start.args[modelFlagIndex + 1]).toBe("grok-4.7")
    expect(JSON.parse(start.grokConfig).models.default_reasoning_effort).toBe("high")

    const newEntry = await waitForLog(t.logFile, (e) => e.type === "session/new", "session/new")
    expect(newEntry.params.cwd).toBe(spawn.checkout)
    const p1 = await waitForLog(t.logFile, (e) => e.type === "prompt-start", "first prompt")
    expect(p1.sessionId).toBe(spawn.worker.sessionID)
    expect(p1.text).toContain("The attempt token is 1.")

    await writeDone(t.repo, t.taskId, "none")
    const fin = await waitForWorker(t.store, t.taskId, (w) => w.status === "finished", "worker finished")
    expect(fin.worker.handledLine).toBe("none")
    await waitFor(() => t.ctx.synthetics.length === 1, "first wake")
    expect(t.ctx.synthetics[0].sessionID).toBe("ses_coord")
    expect(t.ctx.synthetics[0].text).toContain("finished")
    expect(t.ctx.synthetics[0].text).toContain("Report from fake Grok")
    const report = await fsp.readFile(path.join(t.store, "internal", `${t.taskId}.md`), "utf8")
    expect(report).toContain("Report from fake Grok")

    // Reconciliation and the OpenCode idle hook must not finalize a Grok worker twice.
    await t.service.reconcileIdleWorkers()
    const idle = await t.service.onIdle(spawn.worker.sessionID)
    expect(idle.handled).toBe(false)
    await sleep(100)
    expect(t.ctx.synthetics.length).toBe(1)

    const review = await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: t.taskId, status: "For Review" })
    expect(review.ok).toBe(true)
    const steer = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "steer",
      taskId: t.taskId,
      message: "Lint failed: fix the lint error.",
    })
    expect(steer.ok).toBe(true)
    expect(steer.replaced).toBe(false)
    expect(steer.token).toBe(2)
    expect(steer.redirects).toBe(1)
    expect(steer.worker.sessionID).toBe(spawn.worker.sessionID)
    expect(steer.worker.status).toBe("running")
    const prompts = await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "prompt-start")
    expect(prompts[1].sessionId).toBe(spawn.worker.sessionID)
    expect(prompts[1].text).toContain("The attempt token is 2.")
    expect(prompts[1].text).toContain("Lint failed")
    expect(await fsp.stat(path.join(t.repo, ".opencode", "local-project-done", t.taskId)).then(() => true).catch(() => false)).toBe(false)
    await sleep(80)
    expect(t.ctx.synthetics.length).toBe(1)

    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished" && w.attempt === 2, "second finish")
    await waitFor(() => t.ctx.synthetics.length === 2, "second wake")
    expect(t.ctx.synthetics[1].text).toContain("finished")
    expect(await fsp.readFile(path.join(t.store, "internal", `${t.taskId}-attempt-1.md`), "utf8")).toContain("Report from fake Grok")
  })

  test("steers a running worker by cancelling the active Grok turn and continuing the same session", async () => {
    const t = await setup("groksteer")
    const spawn = await spawnGrok(t, { model: "grok-4.7#high" })
    expect(spawn.worker.model).toEqual({ providerID: "grok", id: "grok-4.7", variant: "high" })
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "initial prompt")

    const steer = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "steer",
      taskId: t.taskId,
      message: "Change approach now.",
    })
    expect(steer.ok).toBe(true)
    expect(steer.token).toBe(2)
    expect(steer.redirects).toBe(1)
    expect(steer.worker.sessionID).toBe(spawn.worker.sessionID)
    expect(steer.worker.status).toBe("running")
    const prompts = await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "steered prompt")
    expect(prompts[1].sessionId).toBe(spawn.worker.sessionID)
    expect(prompts[1].text).toContain("Change approach now.")
    const cancel = await waitForLog(t.logFile, (e) => e.type === "prompt-cancel", "prompt-cancel")
    expect(cancel.sessionId).toBe(spawn.worker.sessionID)
    expect((await readLog(t.logFile)).some((e) => e.type === "session/load")).toBe(false)
    await sleep(100)
    expect(t.ctx.synthetics.length).toBe(0)

    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished" && w.attempt === 2, "steered turn finished")
    await waitFor(() => t.ctx.synthetics.length === 1, "one result wake")
    expect(t.ctx.synthetics[0].text).toContain("finished")
    expect(t.ctx.synthetics[0].text).not.toContain("stopped")
    await sleep(100)
    expect(t.ctx.synthetics.length).toBe(1)
  })

  test("handles owner questions and answers on the same Grok session", async () => {
    const t = await setup("grokowner")
    const spawn = await spawnGrok(t)
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "initial prompt")
    await writeDone(t.repo, t.taskId, "stopped: owner: Should the button be blue or green?")
    const asked = await waitForWorker(t.store, t.taskId, (w, task) => w.status === "stopped" && task.awaitingOwner, "owner question")
    expect(asked.task.ownerQuestion).toContain("blue or green")
    expect(asked.worker.stoppedReason).toContain("stopped: owner:")
    await waitFor(() => t.ctx.synthetics.length === 1, "owner wake")
    expect(t.ctx.synthetics[0].text).toContain("owner question")

    const rejected = await t.service.workerAction(t.caller, { slug: t.slug, action: "steer", taskId: t.taskId, message: "Try again" })
    expect(rejected.ok).toBe(false)
    expect(rejected.error).toContain("waiting on the owner")

    const answered = await t.service.taskAction(t.caller, { slug: t.slug, action: "answer", taskId: t.taskId, answer: "Blue." })
    expect(answered.ok).toBe(true)
    expect(answered.token).toBe(2)
    expect(answered.worker.sessionID).toBe(spawn.worker.sessionID)
    expect(answered.task.awaitingOwner).toBe(false)
    const prompts = await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "answer prompt")
    expect(prompts[1].sessionId).toBe(spawn.worker.sessionID)
    expect(prompts[1].text).toContain("Blue.")

    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished" && w.attempt === 2, "answer finish")
    await waitFor(() => t.ctx.synthetics.length === 2, "answer wake")
    expect(t.ctx.synthetics[1].text).toContain("finished")
  })

  test("stop closes the Grok process and continue resumes the stored session via session/load", async () => {
    const t = await setup("grokresume")
    const spawn = await spawnGrok(t)
    await waitForLogCount(t.logFile, (e) => e.type === "process-start", 1, "first process")
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "initial prompt")

    const stopped = await t.service.projectAction(t.caller, { slug: t.slug, action: "stop" })
    expect(stopped.ok).toBe(true)
    expect(stopped.ownerStop).toBe(true)
    expect(stopped.interrupted.some((x: any) => x.sessionID === spawn.worker.sessionID && x.ok)).toBe(true)
    expect(stopped.project.inProgress.find((x: any) => x.id === t.taskId).status).toBe("stopped")
    await waitForLog(t.logFile, (e) => e.type === "prompt-cancel", "cancel on stop")
    await waitForLog(t.logFile, (e) => e.type === "process-close", "process closed on stop")
    await sleep(100)
    expect(t.ctx.synthetics.length).toBe(0)

    const cont = await t.service.projectAction(t.caller, { slug: t.slug, action: "continue" })
    expect(cont.ok).toBe(true)
    expect(cont.ownerStop).toBe(false)
    expect(cont.resumedTasks[0].ok).toBe(true)
    await waitForLogCount(t.logFile, (e) => e.type === "process-start", 2, "resumed process")
    const loaded = await waitForLog(t.logFile, (e) => e.type === "session/load", "session/load")
    expect(loaded.params.sessionId).toBe(spawn.worker.sessionID)
    const prompts = await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "resume prompt")
    expect(prompts[1].sessionId).toBe(spawn.worker.sessionID)
    expect(prompts[1].text).toContain("owner said continue")
    const current = await readState(t.store)
    const worker = current.tasks.find((x: any) => x.id === t.taskId).worker
    expect(worker.status).toBe("running")
    expect(worker.sessionID).toBe(spawn.worker.sessionID)

    await waitForLogCount(t.logFile, (e) => e.type === "process-start", 2, "resumed process start")
    const start2 = (await readLog(t.logFile)).filter((e) => e.type === "process-start")[1]
    expect(JSON.parse(start2.grokConfig).models.default_reasoning_effort).toBe("high")
    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished" && w.attempt === 2, "resumed finish")
    await waitFor(() => t.ctx.synthetics.length === 1, "resumed wake")
    expect(t.ctx.synthetics[0].text).toContain("finished")
  })

  test("a failed session/load on resume falls back to a fresh replacement worker", async () => {
    const t = await setup("grokresumefail")
    const spawn = await spawnGrok(t)
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "initial prompt")
    const stopped = await t.service.projectAction(t.caller, { slug: t.slug, action: "stop" })
    expect(stopped.ok).toBe(true)
    await waitForLog(t.logFile, (e) => e.type === "process-close", "process closed")
    // Remove the stored fake session so session/load fails on resume.
    await fsp.rm(path.join(t.fakeDir, "sessions", `${spawn.worker.sessionID}.json`), { force: true })
    const cont = await t.service.projectAction(t.caller, { slug: t.slug, action: "continue" })
    expect(cont.ok).toBe(true)
    const resumed = cont.resumedTasks[0]
    expect(resumed.ok).toBe(true)
    const after = await readState(t.store)
    const worker = after.tasks.find((x: any) => x.id === t.taskId).worker
    expect(worker.sessionID).not.toBe(spawn.worker.sessionID)
    expect(worker.runtime).toBe("grok-build-cli")
    expect(worker.status).toBe("running")
    await waitForLog(t.logFile, (e) => e.type === "session-load-error", "session-load-error")
    const prompts = await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "replacement prompt")
    expect(prompts[1].sessionId).toBe(worker.sessionID)
    expect(prompts[1].text).toContain("owner said continue")
    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished" && w.sessionID === worker.sessionID, "replacement finish")
    await waitFor(() => t.ctx.synthetics.length === 1, "replacement wake")
    expect(t.ctx.synthetics[0].text).toContain("finished")
  })

  test("replace starts a fresh Grok session and stop/cancel/archive stop processes without waking", async () => {
    const t = await setup("grokreplace")
    const spawn = await spawnGrok(t)
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "initial prompt")
    const oldSid = spawn.worker.sessionID

    const rep = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "steer",
      taskId: t.taskId,
      replace: true,
      message: "Retry on a fresh session.",
    })
    expect(rep.ok).toBe(true)
    expect(rep.replaced).toBe(true)
    expect(rep.runtime).toBe("grok-build-cli")
    expect(rep.worker.sessionID).not.toBe(oldSid)
    expect(rep.worker.runtime).toBe("grok-build-cli")
    expect(rep.worker.model).toEqual({ providerID: "grok", id: "grok-4.7", variant: "high" })
    expect(rep.worker.status).toBe("running")
    await waitForLogCount(t.logFile, (e) => e.type === "process-start", 2, "replacement process")
    const prompts = await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "replacement prompt")
    expect(prompts[1].sessionId).toBe(rep.worker.sessionID)
    expect(prompts[1].text).toContain("Retry on a fresh session.")
    await sleep(100)
    expect(t.ctx.synthetics.length).toBe(0)

    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished" && w.sessionID === rep.worker.sessionID, "replacement finish")
    await waitFor(() => t.ctx.synthetics.length === 1, "replacement wake")

    const done = await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: t.taskId, status: "Done" })
    expect(done.ok).toBe(true)

    // A running task canceled through set_status closes its Grok client and never wakes.
    const created2 = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Cancel me", goal: "g", doneBar: "d" }],
    })
    const task2 = created2.created[0].id
    const spawn2 = await spawnGrok(t, { taskId: task2 })
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 3, "second task prompt")
    const canceled = await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: task2, status: "Canceled" })
    expect(canceled.ok).toBe(true)
    expect(canceled.task.worker.status).toBe("cancelled")
    expect(canceled.task.worker.sessionID).toBe(spawn2.worker.sessionID)
    await waitForLogCount(t.logFile, (e) => e.type === "process-close", 2, "canceled process close")
    await sleep(100)
    expect(t.ctx.synthetics.length).toBe(1)

    // Archive stops a third running Grok worker and reports the interruption.
    const created3 = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Archive me", goal: "g", doneBar: "d" }],
    })
    const task3 = created3.created[0].id
    const spawn3 = await spawnGrok(t, { taskId: task3 })
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 4, "third task prompt")
    const archived = await t.service.projectAction(t.caller, { slug: t.slug, action: "archive" })
    expect(archived.ok).toBe(true)
    expect(archived.archived).toBe(true)
    expect(archived.interrupted.some((x: any) => x.sessionID === spawn3.worker.sessionID && x.ok)).toBe(true)
    await sleep(100)
    expect(t.ctx.synthetics.length).toBe(1)
  })

  test("multiple plugin instances sharing a store keep each other's live Grok workers running", async () => {
    const t = await setup("grokmulti")
    const ctx2 = new FakeCtx(t.repo)
    ctx2.sessions.set("ses_coord", { id: "ses_coord", location: { directory: t.repo } })
    const service2 = new ProjectService(ctx2 as any, {
      dataDir: t.dataDir,
      templatesDir,
      grok: grokConfig(t.fakeDir, t.logFile),
    })
    services.push(service2)
    const caller2: Caller = { sessionID: "ses_coord", location: t.repo }

    const spawn = await spawnGrok(t)
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "initial prompt")

    // A second plugin instance for another workspace location in the same server process
    // must see the process-wide live client and must not finalize the worker as lost.
    expect(await service2.reconcileIdleWorkers()).toEqual([])
    const listed = await service2.taskAction(caller2, { slug: t.slug, action: "list" })
    expect(listed.ok).toBe(true)
    await sleep(100)
    expect(ctx2.synthetics.length).toBe(0)
    const live = await readState(t.store)
    expect(live.tasks[0].worker.status).toBe("running")
    expect(live.tasks[0].worker.sessionID).toBe(spawn.worker.sessionID)

    // The other instance can also steer the worker through the shared client.
    const steer = await service2.workerAction(caller2, {
      slug: t.slug,
      action: "steer",
      taskId: t.taskId,
      message: "Steer from the second plugin instance.",
    })
    expect(steer.ok).toBe(true)
    expect(steer.token).toBe(2)
    expect(steer.worker.status).toBe("running")
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-cancel", 1, "cancel from second instance")
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "steer from second instance")
    await sleep(100)
    expect(ctx2.synthetics.length).toBe(0)
    expect(t.ctx.synthetics.length).toBe(0)

    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished" && w.attempt === 2, "steered finish")
    await waitFor(() => ctx2.synthetics.length === 1, "second instance wake")
    expect(ctx2.synthetics[0].text).toContain("finished")
    expect(t.ctx.synthetics.length).toBe(0)
  })

  test("a lost Grok worker after restart produces one stopped wake and can resume by session id", async () => {
    const t = await setup("groklost")
    const spawn = await spawnGrok(t)
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "initial prompt")

    // Simulate the plugin/server restart: dispose the old service without finalizing state.
    await t.service.dispose()
    const stateAfterDispose = await readState(t.store)
    expect(stateAfterDispose.tasks[0].worker.status).toBe("running")

    const ctx2 = new FakeCtx(t.repo)
    ctx2.sessions.set("ses_coord", { id: "ses_coord", location: { directory: t.repo } })
    const service2 = new ProjectService(ctx2 as any, {
      dataDir: t.dataDir,
      templatesDir,
      grok: grokConfig(t.fakeDir, t.logFile),
    })
    services.push(service2)
    const reconciled = await service2.reconcileIdleWorkers()
    expect(reconciled.length).toBe(1)
    expect(reconciled[0].taskId).toBe(t.taskId)
    expect(reconciled[0].workerStatus).toBe("stopped")
    expect(ctx2.synthetics.length).toBe(1)
    expect(ctx2.synthetics[0].text).toContain("stopped")
    expect(ctx2.synthetics[0].text).toContain("Grok worker process was lost")
    const lost = await readState(t.store)
    expect(lost.tasks[0].worker.status).toBe("stopped")
    expect(lost.tasks[0].worker.handledLine).toBeNull()
    expect(lost.tasks[0].worker.stoppedReason).toContain("Grok worker process was lost")

    const again = await service2.reconcileIdleWorkers()
    expect(again.length).toBe(0)
    await sleep(100)
    expect(ctx2.synthetics.length).toBe(1)

    // Resume through the stored Grok session id: a new process session/loads the old session.
    const caller2: Caller = { sessionID: "ses_coord", location: t.repo }
    const resumed = await service2.workerAction(caller2, {
      slug: t.slug,
      action: "steer",
      taskId: t.taskId,
      kind: "resume",
      message: "Continue after restart.",
    })
    expect(resumed.ok).toBe(true)
    expect(resumed.worker.sessionID).toBe(spawn.worker.sessionID)
    expect(resumed.worker.status).toBe("running")
    const loaded = await waitForLog(t.logFile, (e) => e.type === "session/load" && e.params.sessionId === spawn.worker.sessionID, "resume load")
    expect(loaded.params.sessionId).toBe(spawn.worker.sessionID)
    const prompts = await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "resume prompt")
    expect(prompts[1].sessionId).toBe(spawn.worker.sessionID)
    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished" && w.sessionID === spawn.worker.sessionID, "resumed finish")
    await waitFor(() => ctx2.synthetics.length === 2, "resume wake")
    expect(ctx2.synthetics[1].text).toContain("finished")
  })

  test("validates runtime/model settings, rejects non-Grok models, and supports the runtime on task patches", async () => {
    const t = await setup("grokmodel")
    const badRuntime = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_runtime", runtime: "docker" })
    expect(badRuntime.ok).toBe(false)
    expect(badRuntime.error).toContain("Unsupported runtime")
    const okRuntime = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_runtime", runtime: "grok-build-cli" })
    expect(okRuntime.ok).toBe(true)
    const plainModel = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_model", model: "grok-4.7#high" })
    expect(plainModel.ok).toBe(true)
    expect(plainModel.workerModel).toBe("grok/grok-4.7#high")
    const badModel = await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_model", model: "not-a-valid-model" })
    expect(badModel.ok).toBe(false)
    expect(badModel.error).toContain("Invalid model")

    await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_runtime", runtime: "opencode" })
    const opencodeModel = await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_worker_model",
      model: "opencode-go/deepseek-v4.1-flash#medium",
    })
    expect(opencodeModel.ok).toBe(true)

    const mismatch = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: t.taskId,
      runtime: "grok-build-cli",
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.error).toContain("not a Grok model")

    const badPatch = await t.service.taskAction(t.caller, { slug: t.slug, action: "update", taskId: t.taskId, patch: { runtime: "docker" } })
    expect(badPatch.ok).toBe(false)
    const patch = await t.service.taskAction(t.caller, { slug: t.slug, action: "update", taskId: t.taskId, patch: { runtime: "grok-build-cli" } })
    expect(patch.ok).toBe(true)
    expect(patch.task.runtime).toBe("grok-build-cli")

    const badCreate = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Bad runtime", runtime: "docker" }],
    })
    expect(badCreate.ok).toBe(false)

    const badExplicit = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: t.taskId,
      runtime: "grok-build-cli",
      model: "anthropic/claude-sonnet#high",
    })
    expect(badExplicit.ok).toBe(false)
    expect(badExplicit.error).toContain("Invalid Grok model")

    // Explicit Grok model wins over the OpenCode project default and the task runtime is inherited.
    const spawn = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: t.taskId,
      model: "grok/grok-4.7#xhigh",
    })
    expect(spawn.ok).toBe(true)
    expect(spawn.runtime).toBe("grok-build-cli")
    expect(spawn.worker.model).toEqual({ providerID: "grok", id: "grok-4.7", variant: "xhigh" })
    const start = await waitForLog(t.logFile, (e) => e.type === "process-start", "process start")
    expect(JSON.parse(start.grokConfig).models.default_reasoning_effort).toBe("xhigh")
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "prompt start")
    await writeDone(t.repo, t.taskId, "none")
    await waitForWorker(t.store, t.taskId, (w) => w.status === "finished", "finish")
  })

  test("auto-routes resolved models to grok-build-cli or opencode while allowing an explicit runtime override", async () => {
    const t = await setup("grokauthoroute")
    expect((await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_runtime", runtime: "grok-build-cli" })).ok).toBe(true)
    expect((await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_model", model: "xai/grok-4.7#high" })).ok).toBe(true)
    expect((await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_model", tag: "media", model: "opencode-go/muse-ember-1.1#high" })).ok).toBe(true)
    const created = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Media task", tag: "media", goal: "g", doneBar: "d" }],
    })
    const mediaId = created.created[0].id

    // Project default runtime is grok-build-cli, but the tag-mapped non-Grok model routes to opencode.
    const mediaSpawn = await t.service.workerAction(t.caller, { slug: t.slug, action: "spawn", taskId: mediaId })
    expect(mediaSpawn.ok).toBe(true)
    expect(mediaSpawn.runtime).toBeUndefined()
    expect(mediaSpawn.worker.runtime).toBeUndefined()
    expect(mediaSpawn.worker.model).toEqual({ providerID: "opencode-go", id: "muse-ember-1.1", variant: "high" })
    expect(t.ctx.created.length).toBe(1)
    expect(t.ctx.created[0].input.model).toEqual({ providerID: "opencode-go", id: "muse-ember-1.1", variant: "high" })
    let state = await readState(t.store)
    expect(state.tasks.find((x: any) => x.id === mediaId).runtime).toBe("opencode")

    // Project runtime opencode still routes a Grok model through grok-build-cli.
    expect((await t.service.projectAction(t.caller, { slug: t.slug, action: "set_worker_runtime", runtime: "opencode" })).ok).toBe(true)
    const grokSpawn = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: t.taskId,
      model: "grok/grok-4.7#high",
    })
    expect(grokSpawn.ok).toBe(true)
    expect(grokSpawn.runtime).toBe("grok-build-cli")
    expect(t.ctx.created.length).toBe(1)
    await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 1, "auto-routed Grok prompt")
    state = await readState(t.store)
    expect(state.tasks.find((x: any) => x.id === t.taskId).runtime).toBe("grok-build-cli")

    // Explicit runtime still overrides auto-routing when compatible (opencode with the project Grok model).
    const created2 = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Forced OpenCode", goal: "g", doneBar: "d" }],
    })
    const forcedId = created2.created[0].id
    const forced = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: forcedId,
      runtime: "opencode",
    })
    expect(forced.ok).toBe(true)
    expect(forced.runtime).toBeUndefined()
    expect(forced.worker.runtime).toBeUndefined()
    expect(forced.worker.model).toEqual({ providerID: "xai", id: "grok-4.7", variant: "high" })
    expect(t.ctx.created.length).toBe(2)
    expect(t.ctx.created[1].input.model).toEqual({ providerID: "xai", id: "grok-4.7", variant: "high" })
  })

  test("spawn failure rolls back when Grok session/new fails", async () => {
    const t = await setup("groknewfail", { grokEnv: { FAKE_GROK_FAIL_NEW: "1" } })
    const res = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: t.taskId,
      runtime: "grok-build-cli",
      model: "grok/grok-4.7#high",
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe("spawn_failed")
    expect(res.error).toContain("fake session/new failure")
    const state = await readState(t.store)
    expect(state.tasks[0].status).toBe("Queued")
    expect(state.tasks[0].worker ?? null).toBeNull()
    expect(t.ctx.created.length).toBe(0)
    await waitForLog(t.logFile, (e) => e.type === "session-new-error", "session/new error")
  })

  test("a Grok prompt failure finalizes as a stopped result with one error wake", async () => {
    const t = await setup("grokprompter")
    const spawn = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: t.taskId,
      runtime: "grok-build-cli",
      model: "grok/grok-4.7#high",
      goal: "Do the thing [FAKE_PROMPT_ERROR:upstream boom] and finish.",
    })
    expect(spawn.ok).toBe(true)
    const stopped = await waitForWorker(t.store, t.taskId, (w) => w.status === "stopped", "stopped worker")
    expect(stopped.worker.handledLine).toBeNull()
    expect(stopped.worker.stoppedReason).toContain("upstream boom")
    await waitFor(() => t.ctx.synthetics.length === 1, "error wake")
    expect(t.ctx.synthetics[0].text).toContain("stopped")
    expect(t.ctx.synthetics[0].text).toContain("upstream boom")
    await sleep(100)
    expect(t.ctx.synthetics.length).toBe(1)
  })

  test("a transient Grok prompt error auto-resumes once and finishes normally", async () => {
    const t = await setup("groktransient")
    const spawn = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: t.taskId,
      runtime: "grok-build-cli",
      model: "grok/grok-4.7#high",
      goal: "Do the thing [FAKE_PROMPT_ERROR:Step interrupted] and finish.",
    })
    expect(spawn.ok).toBe(true)
    const prompts = await waitForLogCount(t.logFile, (e) => e.type === "prompt-start", 2, "auto-resume prompt")
    expect(prompts[1].text).toContain("Step interrupted")
    expect(t.ctx.synthetics.length).toBe(0)
    await writeDone(t.repo, t.taskId, "none")
    const done = await waitForWorker(t.store, t.taskId, (w) => w.status === "finished", "auto-resumed worker finish")
    expect(done.worker.attempt).toBe(1)
    expect(done.worker.transientResumes).toBe(1)
    await waitFor(() => t.ctx.synthetics.length === 1, "finished wake")
    expect(t.ctx.synthetics[0].text).toContain("finished")
  })

  test("a rate-limited Grok route falls back to the next scheduled model", async () => {
    const t = await setup("grokroutefallback")
    const routed = await t.service.projectAction(t.caller, {
      slug: t.slug,
      action: "set_worker_routing",
      workerRouting: [{ days: "daily", chain: ["grok/grok-4.7#high", "opencode-go/muse-ember-1.1#high"] }],
    })
    expect(routed.ok).toBe(true)
    const spawn = await t.service.workerAction(t.caller, {
      slug: t.slug,
      action: "spawn",
      taskId: t.taskId,
      goal: "Do the thing [FAKE_PROMPT_ERROR:Rate limited] and finish.",
    })
    expect(spawn.ok).toBe(true)
    expect(spawn.worker.model).toEqual({ providerID: "grok", id: "grok-4.7", variant: "high" })
    const fallback = await waitForWorker(
      t.store,
      t.taskId,
      (w) => w.model?.id === "muse-ember-1.1" && w.status === "running",
      "route fallback worker",
    )
    expect(fallback.worker.runtime).toBeUndefined()
    expect(fallback.worker.routeIndex).toBe(1)
    expect(t.ctx.synthetics.length).toBe(0)
    expect(t.ctx.created.length).toBe(1)
    expect(t.ctx.created[0].input.model).toEqual({ providerID: "opencode-go", id: "muse-ember-1.1", variant: "high" })
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("quota/rate-limit")
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("Handoff: checkout HEAD")
  })
})
