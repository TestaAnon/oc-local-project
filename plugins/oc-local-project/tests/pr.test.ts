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
  public contexts = new Map<string, any[]>()
  private seq = 0
  public agent = { list: async () => ({ data: [] as any[] }) }
  session = {
    get: async ({ sessionID }: any) => {
      const s = this.sessions.get(sessionID)
      if (!s) throw new Error("session not found: " + sessionID)
      return s
    },
    create: async (input: any) => {
      const id = `ses_pr_${++this.seq}`
      const info = { id, agent: input.agent, title: input.title, model: input.model, location: input.location ?? { directory: os.tmpdir() }, time: { created: Date.now() } }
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

class FakeGh {
  ownerName = "TestaAnon/testrepo"
  pr: any = {
    state: "OPEN",
    baseRefName: "main",
    headRefOid: "",
    headRefName: "feature",
    isDraft: false,
    author: { login: "TestaAnon" },
    url: "https://github.com/TestaAnon/testrepo/pull/1",
    number: 1,
    mergedAt: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: null,
  }
  checks: any[] = []
  noChecks = false
  runsByWorkflow: Record<string, any[]> = {}
  jobsByRun: Record<string, any[]> = {}
  externalCheckRuns: any[] = []
  externalStatuses: any[] = []
  externalPaginated = false
  threads: any[] = []
  viewer = "TestaAnon"
  failRunList = false
  mergeQueue = false
  calls: any[][] = []
  prViewError: string | null = null
  prViews = 0
  mergeOnPrView = 0

  ok(stdout = "", stderr = ""): any {
    return { ok: true, code: 0, exitCode: 0, stdout, stderr }
  }
  fail(stderr = "", stdout = ""): any {
    return { ok: false, code: 1, exitCode: 1, stdout, stderr }
  }

  async run(_repo: string, args: string[]): Promise<any> {
    this.calls.push(args)
    const a = args.map(String)
    if (a[0] === "repo" && a[1] === "view") return this.ok(this.ownerName + "\n")
    if (a[0] === "pr" && a[1] === "view") {
      if (this.prViewError) return this.fail(this.prViewError)
      this.prViews++
      if (this.mergeOnPrView && this.prViews === this.mergeOnPrView) {
        this.pr.state = "MERGED"
        this.pr.mergedAt = new Date().toISOString()
      }
      return this.ok(JSON.stringify(this.pr))
    }
    if (a[0] === "pr" && a[1] === "checks") {
      if (this.noChecks) return this.fail("no checks reported on the 'feature' branch")
      return this.ok(JSON.stringify(this.checks))
    }
    if (a[0] === "run" && a[1] === "list") {
      if (this.failRunList) return this.fail("HTTP 502: bad gateway")
      const wfIdx = a.indexOf("--workflow")
      const wf = wfIdx >= 0 ? a[wfIdx + 1] : ""
      return this.ok(JSON.stringify(this.runsByWorkflow[wf] ?? []))
    }
    if (a[0] === "run" && a[1] === "view") {
      return this.ok(JSON.stringify({ jobs: this.jobsByRun[a[2]] ?? [] }))
    }
    if (a[0] === "api" && a.some((x) => x.includes("/check-runs"))) {
      if (this.externalPaginated) {
        return this.ok(JSON.stringify([{ total_count: 1, check_runs: [{ name: "other-page", conclusion: "success" }] }, { total_count: 1, check_runs: this.externalCheckRuns }]))
      }
      return this.ok(JSON.stringify({ check_runs: this.externalCheckRuns }))
    }
    if (a[0] === "api" && a.some((x) => x.includes("/statuses"))) {
      if (this.externalPaginated) {
        return this.ok(JSON.stringify([[{ context: "other-status", state: "success" }], this.externalStatuses]))
      }
      return this.ok(JSON.stringify(this.externalStatuses))
    }
    if (a[0] === "api" && a[1] === "graphql") {
      const queryArg = a.find((x) => x.startsWith("query=")) ?? ""
      if (queryArg.includes("reviewThreads")) {
        const nodes = this.threads.map((t) => ({
          id: t.id,
          isResolved: Boolean(t.isResolved),
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: (t.comments ?? []).map((c: any, i: number) => ({ id: c.id ?? `${t.id}-c${i}`, author: { login: c.author } })),
          },
        }))
        return this.ok(
          JSON.stringify({
            data: {
              viewer: { login: this.viewer },
              repository: {
                pullRequest: {
                  author: { login: this.pr.author.login },
                  reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
                },
              },
            },
          }),
        )
      }
      return this.ok(JSON.stringify({ data: {} }))
    }
    if (a[0] === "pr" && a[1] === "merge") {
      if (this.mergeQueue) {
        this.pr.state = "OPEN"
        this.pr.autoMergeRequest = { enabledAt: new Date().toISOString() }
        return this.ok("Pull request will be added to the merge queue when ready")
      }
      this.pr.state = "MERGED"
      this.pr.mergedAt = new Date().toISOString()
      return this.ok("merged")
    }
    return this.fail(`unexpected gh args: ${a.join(" ")}`)
  }
}

const ROOT = path.join(os.tmpdir(), `oc-lp-pr-test-${Date.now()}`)
let counter = 0

async function setupPr(name: string) {
  const baseDir = path.join(ROOT, `${name}-${++counter}`)
  const bare = path.join(baseDir, "remote.git")
  const repo = path.join(baseDir, "repo")
  await fsp.mkdir(baseDir, { recursive: true })
  await cmd(baseDir, ["init", "--bare", bare])
  await fsp.mkdir(repo, { recursive: true })
  await cmd(repo, ["init", "-b", "main"])
  await cmd(repo, ["config", "user.name", "Test User"])
  await cmd(repo, ["config", "user.email", "test@example.com"])
  await fsp.writeFile(path.join(repo, "README.md"), "base content\n", "utf8")
  await cmd(repo, ["add", "-A"])
  await cmd(repo, ["commit", "-m", "initial"])
  await cmd(repo, ["remote", "add", "origin", bare])
  await cmd(repo, ["push", "-u", "origin", "main"])
  const baseSha = (await cmd(repo, ["rev-parse", "HEAD"])).trim()
  // Feature branch with a clean change.
  await cmd(repo, ["switch", "-c", "feature"])
  await fsp.writeFile(path.join(repo, "feature.txt"), "feature work\n", "utf8")
  await cmd(repo, ["add", "-A"])
  await cmd(repo, ["commit", "-m", "feature change"])
  const featureSha = (await cmd(repo, ["rev-parse", "HEAD"])).trim()
  await cmd(repo, ["push", "-u", "origin", "feature"])
  await cmd(bare, ["update-ref", "refs/pull/1/head", featureSha])
  await cmd(repo, ["switch", "main"])

  const dataDir = path.join(baseDir, "data")
  const ctx = new FakeCtx()
  const fake = new FakeGh()
  fake.pr.headRefOid = featureSha
  fake.pr.baseRefName = "main"
  const service = new ProjectService(ctx as any, {
    dataDir,
    templatesDir: path.join(import.meta.dir, "..", "templates"),
    ghRunner: (r: string, args: string[]) => fake.run(r, args),
  })
  ctx.sessions.set("ses_coord", { id: "ses_coord", location: { directory: repo }, time: { created: Date.now() } })
  const caller: Caller = { sessionID: "ses_coord", location: repo }
  const slug = "prtest"
  const created = await service.projectAction(caller, {
    action: "create",
    slug,
    workspace: repo,
    tasks: [{ title: "PR task", goal: "do it", doneBar: "done" }],
  })
  const store = created.store as string
  const spawn = await service.workerAction(caller, { slug, action: "spawn", taskId: "PRT-1", pr: 1 })
  if (!spawn.ok) throw new Error("spawn failed: " + spawn.error)
  return { repo, bare, baseSha, featureSha, dataDir, ctx, fake, service, caller, slug, store, spawn }
}

afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {})
})

describe("PR sync and merge", () => {
  test("compares base-only failures (Actions and external checks), ignores cancelled checks, and accepts a viewer reply", async () => {
    const t = await setupPr("basecmp")
    t.fake.checks = [
      { name: "test", workflow: "CI", event: "pull_request", bucket: "fail", state: "FAILURE" },
      { name: "Vercel CI", workflow: "", bucket: "fail", state: "FAILURE" },
      { name: "matrix-sibling", workflow: "CI", event: "pull_request", bucket: "cancel", state: "CANCELLED" },
    ]
    // Two runs on the base commit for workflow CI; the failure is in the first, not the latest. Base runs are
    // normally push-triggered even though the PR check reports event pull_request.
    t.fake.runsByWorkflow["CI"] = [
      { databaseId: 11, headSha: t.baseSha, status: "completed", conclusion: "failure", event: "push" },
      { databaseId: 12, headSha: t.baseSha, status: "completed", conclusion: "success", event: "push" },
    ]
    t.fake.jobsByRun["11"] = [{ name: "test", conclusion: "failure" }]
    t.fake.jobsByRun["12"] = [{ name: "lint", conclusion: "success" }]
    t.fake.externalCheckRuns = [{ name: "Vercel CI", conclusion: "failure" }]
    t.fake.threads = [
      { id: "TH1", isResolved: false, comments: [{ author: "reviewer", id: "c1" }, { author: "TestaAnon", id: "c2" }] },
      { id: "TH2", isResolved: true, comments: [{ author: "reviewer", id: "c3" }] },
    ]
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(true)
    expect(res.ready).toBe(true)
    expect(res.action).toBe("ready")
    expect(res.ci.baseFailing.sort()).toEqual(["Vercel CI", "test"].sort())
    expect(res.ci.prOnlyFailing).toEqual([])
    expect(res.ci.cancelled).toContain("matrix-sibling")
    expect(res.threads.unresolvedNoReply).toEqual([])
    expect(t.ctx.prompts.length).toBe(1) // only the spawn kickoff; no steer
  })

  test("paginated external base checks excuse PR failures", async () => {
    const t = await setupPr("externalpages")
    t.fake.checks = [{ name: "Vercel CI", workflow: "", bucket: "fail", state: "FAILURE" }]
    t.fake.externalPaginated = true
    t.fake.externalCheckRuns = [{ name: "Vercel CI", conclusion: "failure" }]
    const pass = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(pass.ok).toBe(true)
    expect(pass.action).toBe("ready")
    expect(pass.ci.baseFailing).toContain("Vercel CI")
    expect(pass.ci.unclassifiedFailing).toEqual([])
  })

  test("a malformed gh run list response stays unclassified", async () => {
    const t2 = await setupPr("badrunlist")
    t2.fake.checks = [{ name: "unit", workflow: "CI", event: "pull_request", bucket: "fail", state: "FAILURE" }]
    t2.fake.runsByWorkflow["CI"] = { unexpected: true } as any
    const bad = await t2.service.prAction(t2.caller, { slug: t2.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(bad.ok).toBe(true)
    expect(bad.action).toBe("unclassified_ci")
    expect(bad.ci.unclassifiedFailing).toContain("unit")
    expect(bad.ci.prOnlyFailing).toEqual([])
    expect(t2.ctx.prompts.length).toBe(1)
  })

  test("external base checks use the latest result per context, so a superseded failure does not excuse the PR", async () => {
    const t = await setupPr("latestexternal")
    t.fake.checks = [{ name: "Vercel CI", workflow: "", bucket: "fail", state: "FAILURE" }]
    // Newest-first with identical timestamps: the higher status id is the newest result.
    t.fake.externalStatuses = [
      { context: "Vercel CI", state: "success", updated_at: "2026-01-02T00:00:00Z", id: 2 },
      { context: "Vercel CI", state: "failure", updated_at: "2026-01-02T00:00:00Z", id: 1 },
    ]
    t.fake.externalCheckRuns = [
      { name: "Vercel CI", conclusion: "failure", completed_at: "2026-01-01T00:00:00Z", id: 1 },
      { name: "Vercel CI", conclusion: "success", completed_at: "2026-01-02T00:00:00Z", id: 2 },
    ]
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(true)
    expect(res.ready).toBe(false)
    expect(res.action).toBe("steered")
    expect(res.ci.prOnlyFailing).toContain("Vercel CI")
    expect(res.ci.baseFailing).toEqual([])
  })

  test("merge succeeds when the PR is already merged or merges between sync and the live re-read", async () => {
    const t = await setupPr("mergealready")
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "PRT-1")
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "none\n", "utf8")
    await t.service.onIdle(t.spawn.worker.sessionID)
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "PRT-1", status: "For Review" })
    t.fake.checks = []
    t.fake.noChecks = true
    t.fake.pr.state = "MERGED"
    t.fake.pr.mergedAt = "2026-12-26T11:00:00.000Z"
    const already = await t.service.prAction(t.caller, { slug: t.slug, action: "merge", taskId: "PRT-1", pr: 1, allowNoChecks: true })
    expect(already.ok).toBe(true)
    expect(already.merged).toBe(true)
    expect(already.action).toBe("merged")
    const state1 = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state1.tasks[0].pr.mergedAt).toBe(Date.parse("2026-12-26T11:00:00.000Z"))
    expect(state1.tasks[0].mergedAt).toBeGreaterThan(0)

    // A second setup where the PR turns MERGED only when merge's live re-read runs.
    const t2 = await setupPr("mergeliverace")
    const done2 = path.join(t2.repo, ".opencode", "local-project-done", "PRT-1")
    await fsp.mkdir(path.dirname(done2), { recursive: true })
    await fsp.writeFile(done2, "none\n", "utf8")
    await t2.service.onIdle(t2.spawn.worker.sessionID)
    await t2.service.taskAction(t2.caller, { slug: t2.slug, action: "set_status", taskId: "PRT-1", status: "For Review" })
    t2.fake.checks = []
    t2.fake.noChecks = true
    t2.fake.pr.mergeable = "MERGEABLE"
    t2.fake.prViews = 0
    t2.fake.mergeOnPrView = 2
    const race = await t2.service.prAction(t2.caller, { slug: t2.slug, action: "merge", taskId: "PRT-1", pr: 1, allowNoChecks: true })
    expect(race.ok).toBe(true)
    expect(race.merged).toBe(true)
    expect(race.alreadyMerged).toBe(true)
    const state2 = JSON.parse(await fsp.readFile(path.join(t2.store, "state.json"), "utf8"))
    expect(state2.tasks[0].pr.mergedAt).toBeGreaterThan(0)
  })

  test("observed MERGED during sync records the merge, removes watches, and retargets children", async () => {
    const t = await setupPr("observedmerged")
    const child = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Child task", goal: "follow up", doneBar: "done", parentId: "PRT-1" }],
    })
    expect(child.ok).toBe(true)
    const childId = child.tasks?.[0]?.id ?? child.created?.[0]?.id
    expect(childId).toBe("PRT-2")
    const watch = await t.service.watchAction(t.caller, { slug: t.slug, action: "add_pr", taskId: "PRT-1", pr: 1 })
    expect(watch.ok).toBe(true)
    t.fake.pr.state = "MERGED"
    t.fake.pr.mergedAt = "2026-12-26T10:00:00.000Z"
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(true)
    expect(res.action).toBe("merged")
    expect(res.merged).toBe(true)
    expect(res.childrenMarkedForRetarget).toContain("PRT-2")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    const parent = state.tasks.find((x: any) => x.id === "PRT-1")
    const kid = state.tasks.find((x: any) => x.id === "PRT-2")
    expect(parent.pr.mergedAt).toBe(Date.parse("2026-12-26T10:00:00.000Z"))
    expect(parent.mergeBaseBranch).toBe("main")
    expect(kid.retargetPending).toBe(true)
    expect(kid.retargetBaseRef).toBe("main")
    expect(kid.retargetRemote).toBe("origin")
    expect(res.mergedAt).toBe(Date.parse("2026-12-26T10:00:00.000Z"))
    expect(state.watches.some((w: any) => w.kind === "pr" && !w.ended)).toBe(false)
    // Re-syncing the same merged PR is idempotent and does not re-arm a consumed retarget flag.
    kid.retargetPending = false
    await fsp.writeFile(path.join(t.store, "state.json"), JSON.stringify(state, null, 2))
    const again = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(again.ok).toBe(true)
    expect(again.action).toBe("merged")
    expect(again.alreadyMerged).toBe(true)
    expect(again.childrenMarkedForRetarget).toEqual([])
    const stateAgain = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(stateAgain.tasks.find((x: any) => x.id === "PRT-2").retargetPending).toBe(false)
  })

  test("an empty gh pr checks JSON array is treated as no checks reported", async () => {
    const t = await setupPr("emptychecks")
    t.fake.checks = []
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(true)
    expect(res.ready).toBe(false)
    expect(res.action).toBe("no_checks")
    expect(res.noChecksReported).toBe(true)
    const allowed = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1, allowNoChecks: true })
    expect(allowed.ok).toBe(true)
    expect(allowed.ready).toBe(true)
  })

  test("a Done task still records an externally merged PR and retargets children", async () => {
    const t = await setupPr("donemerged")
    const child = await t.service.taskAction(t.caller, {
      slug: t.slug,
      action: "create",
      tasks: [{ title: "Child task", goal: "follow up", doneBar: "done", parentId: "PRT-1" }],
    })
    expect(child.ok).toBe(true)
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "PRT-1")
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "none\n", "utf8")
    await t.service.onIdle(t.spawn.worker.sessionID)
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "PRT-1", status: "Done" })
    t.fake.pr.state = "MERGED"
    t.fake.pr.mergedAt = "2026-12-26T12:00:00.000Z"
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(true)
    expect(res.action).toBe("merged")
    expect(res.merged).toBe(true)
    expect(res.childrenMarkedForRetarget).toContain("PRT-2")
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks.find((x: any) => x.id === "PRT-1").pr.mergedAt).toBeGreaterThan(0)
    expect(state.tasks.find((x: any) => x.id === "PRT-2").retargetPending).toBe(true)
  })

  test("draft PR and no-checks-reported are not ready", async () => {
    const t = await setupPr("draft")
    t.fake.pr.isDraft = true
    const draft = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(draft.ok).toBe(true)
    expect(draft.ready).toBe(false)
    expect(draft.action).toBe("draft")
    t.fake.pr.isDraft = false
    t.fake.noChecks = true
    const noChecks = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(noChecks.ok).toBe(true)
    expect(noChecks.ready).toBe(false)
    expect(noChecks.action).toBe("no_checks")
    expect(noChecks.noChecksReported).toBe(true)
    expect(t.ctx.prompts.length).toBe(1)
  })

  test("PR-only failures steer once, wait while In Progress, and replace on the second redirect", async () => {
    const t = await setupPr("steer")
    t.fake.checks = [{ name: "unit", workflow: "CI", event: "pull_request", bucket: "fail", state: "FAILURE" }]
    t.fake.runsByWorkflow["CI"] = [{ databaseId: 21, headSha: t.baseSha, status: "completed", conclusion: "success", event: "pull_request" }]
    t.fake.jobsByRun["21"] = [{ name: "unit", conclusion: "success" }]
    const first = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(first.ok).toBe(true)
    expect(first.action).toBe("steered")
    expect(first.issueRedirects).toBe(1)
    expect(first.ci.prOnlyFailing).toContain("unit")
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("unit")
    expect(t.ctx.prompts.length).toBe(2)
    const again = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(again.action).toBe("waiting_in_progress")
    expect(t.ctx.prompts.length).toBe(2)
    const second = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(second.action).toBe("waiting_in_progress")
    // Finish and accept to For Review; the next same-failure sync is the second redirect and replaces the worker.
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "PRT-1")
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "none\n", "utf8")
    await t.service.onIdle(t.spawn.worker.sessionID)
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "PRT-1", status: "For Review" })
    const replace = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(replace.ok).toBe(true)
    expect(replace.replaced).toBe(true)
    expect(replace.action).toBe("replaced")
    expect(replace.issueRedirects).toBe(0)
    expect(t.ctx.created.length).toBe(2)
    expect(t.ctx.interrupts).toContain(t.spawn.worker.sessionID)
  })

  test("unclassified base failure never steers and blocks ready", async () => {
    const t = await setupPr("unclass")
    t.fake.checks = [{ name: "flaky", workflow: "CI", event: "pull_request", bucket: "fail", state: "FAILURE" }]
    t.fake.failRunList = true
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(true)
    expect(res.ready).toBe(false)
    expect(res.action).toBe("unclassified_ci")
    expect(res.ci.unclassifiedFailing).toContain("flaky")
    expect(res.ci.prOnlyFailing).toEqual([])
    expect(t.ctx.prompts.length).toBe(1)
  })

  test("conflicts count across new heads and replace after the second conflict steer", async () => {
    const t = await setupPr("conflict")
    // Make feature conflict with main by changing README on both sides.
    await cmd(t.repo, ["switch", "feature"])
    await fsp.writeFile(path.join(t.repo, "README.md"), "feature version\n", "utf8")
    await cmd(t.repo, ["add", "-A"])
    await cmd(t.repo, ["commit", "-m", "feature readme"])
    const h1 = (await cmd(t.repo, ["rev-parse", "HEAD"])).trim()
    await cmd(t.repo, ["push", "origin", "feature", "--force"])
    await cmd(t.bare, ["update-ref", "refs/pull/1/head", h1])
    await cmd(t.repo, ["switch", "main"])
    await fsp.writeFile(path.join(t.repo, "README.md"), "main version\n", "utf8")
    await cmd(t.repo, ["add", "-A"])
    await cmd(t.repo, ["commit", "-m", "main readme"])
    await cmd(t.repo, ["push", "origin", "main"])
    t.fake.pr.headRefOid = h1
    t.fake.checks = []
    const first = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(first.ok).toBe(true)
    expect(first.conflict).toBe(true)
    expect(first.action).toBe("steered")
    expect(first.conflictRedirects).toBe(1)
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("merge conflict")
    // New head, still conflicting: second conflict redirect replaces the worker.
    await cmd(t.repo, ["switch", "feature"])
    await fsp.writeFile(path.join(t.repo, "extra.txt"), "extra\n", "utf8")
    await cmd(t.repo, ["add", "-A"])
    await cmd(t.repo, ["commit", "-m", "feature extra"])
    const h2 = (await cmd(t.repo, ["rev-parse", "HEAD"])).trim()
    await cmd(t.repo, ["push", "origin", "feature", "--force"])
    await cmd(t.bare, ["update-ref", "refs/pull/1/head", h2])
    await cmd(t.repo, ["switch", "main"])
    t.fake.pr.headRefOid = h2
    const second = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(second.ok).toBe(true)
    expect(second.conflict).toBe(true)
    expect(second.action).toBe("replaced")
    expect(second.replaced).toBe(true)
    expect(second.conflictRedirects).toBe(0)
    expect(t.ctx.created.length).toBe(2)
    const state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].conflictRedirects).toBe(0)
    expect(state.tasks[0].conflictHead).toBe(h2)
  })

  test("merge queue confirmation: gh exit 0 without MERGED reports queued, keeps the task unmerged and watches armed", async () => {
    const t = await setupPr("mergequeue")
    t.fake.checks = []
    t.fake.noChecks = true
    // Accept the worker result and move to For Review.
    const doneFile = path.join(t.repo, ".opencode", "local-project-done", "PRT-1")
    await fsp.mkdir(path.dirname(doneFile), { recursive: true })
    await fsp.writeFile(doneFile, "none\n", "utf8")
    await t.service.onIdle(t.spawn.worker.sessionID)
    await t.service.taskAction(t.caller, { slug: t.slug, action: "set_status", taskId: "PRT-1", status: "For Review" })
    await t.service.watchAction(t.caller, { slug: t.slug, action: "add_pr", taskId: "PRT-1", pr: 1 })
    t.fake.mergeQueue = true
    const queued = await t.service.prAction(t.caller, { slug: t.slug, action: "merge", taskId: "PRT-1", pr: 1, allowNoChecks: true })
    expect(queued.ok).toBe(true)
    expect(queued.merged).toBe(false)
    expect(queued.queued).toBe(true)
    let state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].pr?.mergedAt ?? null).toBeNull()
    expect(state.watches.some((w: any) => w.kind === "pr" && !w.ended)).toBe(true)
    // Now a normal immediate merge.
    t.fake.mergeQueue = false
    const merged = await t.service.prAction(t.caller, { slug: t.slug, action: "merge", taskId: "PRT-1", pr: 1, allowNoChecks: true })
    expect(merged.ok).toBe(true)
    expect(merged.merged).toBe(true)
    state = JSON.parse(await fsp.readFile(path.join(t.store, "state.json"), "utf8"))
    expect(state.tasks[0].pr.mergedAt).toBeGreaterThan(0)
    expect(state.watches.some((w: any) => w.kind === "pr" && !w.ended)).toBe(false)
  })

  test("merge refuses a task that is not For Review before syncing or steering", async () => {
    const t = await setupPr("notreview")
    t.fake.checks = [{ name: "unit", workflow: "CI", event: "pull_request", bucket: "fail", state: "FAILURE" }]
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "merge", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(false)
    expect(res.merged).toBe(false)
    expect(res.error).toContain("For Review")
    expect(t.fake.pr.state).toBe("OPEN")
    expect(t.ctx.prompts.length).toBe(1)
  })

  test("a reviewer follow-up after an author reply reopens the thread token and steers", async () => {
    const t = await setupPr("threads")
    t.fake.checks = []
    t.fake.threads = [
      {
        id: "TH9",
        isResolved: false,
        comments: [
          { author: "reviewer", id: "a1" },
          { author: "TestaAnon", id: "a2" },
          { author: "reviewer", id: "a3" },
        ],
      },
    ]
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(true)
    expect(res.action).toBe("steered")
    expect(res.tokens).toContain("thread:TH9:a3")
    expect(res.threads.unresolvedNoReply).toContain("thread:TH9:a3")
    expect(t.ctx.prompts[t.ctx.prompts.length - 1].text).toContain("TH9")
  })

  test("a bot-authored PR can be answered by the authenticated viewer account", async () => {
    const t = await setupPr("botpr")
    t.fake.pr.author.login = "dependabot"
    t.fake.viewer = "TestaAnon"
    t.fake.checks = [{ name: "ok", workflow: "CI", event: "pull_request", bucket: "pass", state: "SUCCESS" }]
    t.fake.threads = [
      {
        id: "THB",
        isResolved: false,
        comments: [
          { author: "reviewer", id: "b1" },
          { author: "TestaAnon", id: "b2" },
        ],
      },
    ]
    const res = await t.service.prAction(t.caller, { slug: t.slug, action: "sync", taskId: "PRT-1", pr: 1 })
    expect(res.ok).toBe(true)
    expect(res.ready).toBe(true)
    expect(res.threads.unresolvedNoReply).toEqual([])
  })
})
