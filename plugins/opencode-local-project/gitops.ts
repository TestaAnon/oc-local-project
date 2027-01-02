import fsp from "node:fs/promises"
import path from "node:path"
import crypto from "node:crypto"
import { execFile } from "node:child_process"
import { absPath, ensureDir, exists, isDirectory, readText, samePath, toPosix } from "./util"

export interface CmdResult {
  ok: boolean
  code: number
  exitCode?: number | null
  errorCode?: string
  timedOut?: boolean
  signal?: string | null
  stdout: string
  stderr: string
  error?: string
}

export function run(cmd: string, args: string[], options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {}): Promise<CmdResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        {
          cwd: options.cwd,
          timeout: options.timeoutMs ?? 60000,
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
          encoding: "utf8",
          env: { ...process.env, ...(options.env ?? {}) },
        },
        (error: any, stdout: any, stderr: any) => {
          const numericExit = error && typeof error.code === "number" ? error.code : null
          const errorCode = error && typeof error.code === "string" ? error.code : undefined
          const signal = error?.signal ? String(error.signal) : null
          const timedOut = Boolean(error && ((error.killed && signal) || errorCode === "ETIMEDOUT"))
          resolve({
            ok: !error,
            code: numericExit ?? (error ? 1 : 0),
            exitCode: numericExit,
            errorCode,
            timedOut,
            signal,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            error: error ? String(error.message ?? error) : undefined,
          })
        },
      )
    } catch (err: any) {
      resolve({
        ok: false,
        code: 1,
        exitCode: null,
        errorCode: "ESPAWN",
        timedOut: false,
        signal: null,
        stdout: "",
        stderr: "",
        error: String(err?.message ?? err),
      })
    }
  })
}

export function git(repo: string, args: string[], options: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<CmdResult> {
  return run("git", ["-C", repo, ...args], { cwd: repo, ...options })
}

export function gitIn(cwd: string, args: string[], options: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<CmdResult> {
  return run("git", args, { cwd, ...options })
}

export async function gh(repo: string, args: string[], options: { timeoutMs?: number } = {}): Promise<CmdResult> {
  return run("gh", args, { cwd: repo, timeoutMs: options.timeoutMs ?? 90000 })
}

export async function isGitCheckout(dir: string): Promise<boolean> {
  if (!(await isDirectory(dir))) return false
  const r = await gitIn(dir, ["rev-parse", "--is-inside-work-tree"])
  return r.ok && r.stdout.trim() === "true"
}

export async function gitToplevel(dir: string): Promise<string | null> {
  const r = await gitIn(dir, ["rev-parse", "--show-toplevel"])
  if (!r.ok) return null
  const top = r.stdout.trim()
  return top ? absPath(top) : null
}

export async function gitInit(dir: string): Promise<CmdResult> {
  return gitIn(dir, ["init"])
}

export async function headSha(repo: string): Promise<string | null> {
  const r = await git(repo, ["rev-parse", "--verify", "HEAD"])
  return r.ok ? r.stdout.trim() : null
}

export async function currentBranch(repo: string): Promise<string | null> {
  const r = await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])
  const b = r.stdout.trim()
  if (!r.ok || !b || b === "HEAD") return null
  return b
}

export async function localBranchExists(repo: string, branch: string): Promise<boolean> {
  const r = await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
  return r.ok
}

export async function resolveCommit(repo: string, ref: string): Promise<string | null> {
  const r = await git(repo, ["rev-parse", "--verify", `${ref}^{commit}`])
  return r.ok ? r.stdout.trim() : null
}

export interface WorktreeEntry {
  path: string
  head?: string
  branch?: string
  detached?: boolean
  bare?: boolean
  locked?: boolean
  prunable?: boolean
}

export async function worktreeList(repo: string): Promise<WorktreeEntry[]> {
  const r = await git(repo, ["worktree", "list", "--porcelain"])
  if (!r.ok) return []
  const entries: WorktreeEntry[] = []
  let cur: WorktreeEntry | null = null
  for (const rawLine of r.stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line) {
      if (cur) {
        entries.push(cur)
        cur = null
      }
      continue
    }
    const [key, ...rest] = line.split(" ")
    const value = rest.join(" ")
    if (key === "worktree") {
      if (cur) entries.push(cur)
      cur = { path: absPath(value) }
    } else if (!cur) {
      continue
    } else if (key === "HEAD") cur.head = value
    else if (key === "branch") cur.branch = value.replace(/^refs\/heads\//, "")
    else if (key === "detached") cur.detached = true
    else if (key === "bare") cur.bare = true
    else if (key === "locked") cur.locked = true
    else if (key === "prunable") cur.prunable = true
  }
  if (cur) entries.push(cur)
  return entries
}

export async function statusPorcelain(cwd: string): Promise<{ ok: boolean; paths: string[]; raw: string; error?: string }> {
  const r = await git(cwd, ["status", "--porcelain"])
  if (!r.ok) return { ok: false, paths: [], raw: "", error: r.stderr || r.stdout || r.error }
  const raw = r.stdout
  const paths = raw
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => l.slice(3).trim())
  return { ok: true, paths, raw }
}

export async function ensureExclude(repo: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  const r = await git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  if (!r.ok) return { ok: false, error: r.stderr || r.stdout || r.error }
  const excludePath = r.stdout.trim()
  if (!excludePath) return { ok: false, error: "git did not report an exclude path" }
  await ensureDir(path.dirname(excludePath))
  const current = (await readText(excludePath)) ?? ""
  const lines = current.split(/\r?\n/).map((l) => l.trim())
  const wanted = [".opencode/opencode-local-project.md", ".opencode/worktrees/", ".opencode/local-project-done/"]
  const missing = wanted.filter((w) => !lines.includes(w))
  if (missing.length > 0) {
    const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : ""
    await fsp.writeFile(excludePath, current + prefix + missing.join("\n") + "\n", "utf8")
  }
  return { ok: true, path: excludePath }
}

const SECRET_PATTERNS = [/^\.env$/i, /^\.env\./i, /\.pem$/i, /\.key$/i, /^credentials\.json$/i]

export function isSecretBasename(basename: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(basename))
}

function basenameOf(p: string): string {
  const norm = p.replace(/\\/g, "/")
  const i = norm.lastIndexOf("/")
  return i >= 0 ? norm.slice(i + 1) : norm
}

export interface GitIdentityResult {
  ok: boolean
  repo: string
  hasHead?: boolean
  identity?: { name: string; email: string; setName: boolean; setEmail: boolean }
  needsApproval?: boolean
  files?: string[]
  secrets?: string[]
  createdGitignore?: boolean
  message?: string
}

export async function ensureGitIdentity(
  repo: string,
  slug: string,
  options: { gitName?: string; gitEmail?: string } = {},
): Promise<GitIdentityResult> {
  if (!(await isGitCheckout(repo))) {
    return { ok: false, repo, message: `${repo} is not a git checkout` }
  }
  let name = (await git(repo, ["config", "--local", "--get", "user.name"])).stdout.trim()
  let email = (await git(repo, ["config", "--local", "--get", "user.email"])).stdout.trim()
  let setName = false
  let setEmail = false
  if (!name) {
    name = options.gitName?.trim() || "Local Project"
    const set = await git(repo, ["config", "--local", "user.name", name])
    if (!set.ok) return { ok: false, repo, message: `git config user.name failed: ${set.stderr || set.error}` }
    setName = true
  }
  if (!email) {
    email = options.gitEmail?.trim() || `${slug}@localhost`
    const set = await git(repo, ["config", "--local", "user.email", email])
    if (!set.ok) return { ok: false, repo, message: `git config user.email failed: ${set.stderr || set.error}` }
    setEmail = true
  }
  const identity = { name, email, setName, setEmail }
  const exclude = await ensureExclude(repo)
  if (!exclude.ok) return { ok: false, repo, identity, message: `could not update info/exclude: ${exclude.error}` }

  if (await headSha(repo)) {
    return { ok: true, repo, hasHead: true, identity }
  }

  const status = await statusPorcelain(repo)
  if (!status.ok) return { ok: false, repo, identity, message: `git status failed: ${status.error}` }
  if (status.paths.length === 0) {
    const commit = await git(repo, ["commit", "--allow-empty", "-m", "Initial commit"])
    if (!commit.ok) return { ok: false, repo, identity, message: `initial commit failed: ${commit.stderr || commit.stdout || commit.error}` }
    return { ok: true, repo, hasHead: true, identity }
  }

  const clear = await git(repo, ["read-tree", "--empty"])
  if (!clear.ok) return { ok: false, repo, identity, message: `git read-tree --empty failed: ${clear.stderr || clear.error}` }

  const listRes = await git(repo, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"])
  if (!listRes.ok) return { ok: false, repo, identity, message: `listing untracked files failed: ${listRes.stderr || listRes.error}` }
  const listed = listRes.stdout.split("\0").filter((p) => p.length > 0)
  const secrets = listed.filter((p) => isSecretBasename(basenameOf(p)))
  const gitignorePath = path.join(repo, ".gitignore")
  let createdGitignore = false
  if (!(await exists(gitignorePath))) {
    await fsp.writeFile(
      gitignorePath,
      [".env", ".env.*", "*.pem", "*.key", "credentials.json", ".opencode/local-project-done/", ""].join("\n"),
      "utf8",
    )
    createdGitignore = true
  }
  const nonSecret = listed.filter((p) => !isSecretBasename(basenameOf(p)))
  if (nonSecret.length > 0) {
    return {
      ok: false,
      repo,
      hasHead: false,
      identity,
      needsApproval: true,
      files: nonSecret,
      secrets,
      createdGitignore,
      message: "The repository has no initial commit and contains existing untracked files; the owner must agree before committing them.",
    }
  }
  if (createdGitignore) {
    const add = await git(repo, ["add", "--", ".gitignore"])
    if (!add.ok) return { ok: false, repo, identity, createdGitignore, secrets, message: `git add .gitignore failed: ${add.stderr || add.error}` }
    const commit = await git(repo, ["commit", "-m", "Initial commit"])
    if (!commit.ok) return { ok: false, repo, identity, createdGitignore, secrets, message: `initial commit failed: ${commit.stderr || commit.stdout || commit.error}` }
  } else {
    const commit = await git(repo, ["commit", "--allow-empty", "-m", "Initial commit"])
    if (!commit.ok) return { ok: false, repo, identity, createdGitignore, secrets, message: `initial commit failed: ${commit.stderr || commit.stdout || commit.error}` }
  }
  return { ok: true, repo, hasHead: true, identity, secrets, createdGitignore }
}

export async function approveInitialCommit(
  repo: string,
  files: string[],
  createdGitignore: boolean,
): Promise<{ ok: boolean; message?: string }> {
  if (!files.length) return { ok: false, message: "no approved files were recorded" }
  const existing: string[] = []
  for (const f of files) {
    if (await exists(path.join(repo, f))) existing.push(f)
  }
  if (existing.length !== files.length) {
    return { ok: false, message: "the files waiting for initial-commit approval have changed; run spawn again to review them" }
  }
  const addArgs = ["add", "--", ...existing]
  if (createdGitignore) addArgs.push(".gitignore")
  const add = await git(repo, addArgs)
  if (!add.ok) return { ok: false, message: `git add failed: ${add.stderr || add.stdout || add.error}` }
  const commit = await git(repo, ["commit", "-m", "Initial commit"])
  if (!commit.ok) return { ok: false, message: `initial commit failed: ${commit.stderr || commit.stdout || commit.error}` }
  return { ok: true }
}

export interface WorktreeResult {
  ok: boolean
  path?: string
  branch?: string
  reused?: boolean
  movedStaleTo?: string
  code?: string
  message?: string
}

export async function prepareWorktree(repo: string, taskId: string, start = "HEAD"): Promise<WorktreeResult> {
  const branch = `coord/${taskId}`
  const tree = absPath(path.join(repo, ".opencode", "worktrees", taskId))
  await git(repo, ["worktree", "prune"])
  let list = await worktreeList(repo)
  const branchEntry = list.find((e) => e.branch === branch)
  if (branchEntry) {
    if (samePath(branchEntry.path, repo)) {
      return { ok: false, code: "branch_in_shared", message: `branch ${branch} is checked out at the shared workspace` }
    }
    const top = await gitToplevel(branchEntry.path)
    if (top && samePath(top, branchEntry.path)) {
      return { ok: true, path: branchEntry.path, branch, reused: true }
    }
    if (branchEntry.locked) await git(repo, ["worktree", "unlock", branchEntry.path])
    await git(repo, ["worktree", "prune"])
    list = await worktreeList(repo)
    const again = list.find((e) => e.branch === branch)
    if (again) {
      return {
        ok: false,
        code: "branch_registration_broken",
        message: `branch ${branch} is registered to ${again.path}, which is not a valid worktree; unlock or remove that registration before the task can run`,
      }
    }
  }

  let movedStaleTo: string | undefined
  if (await exists(tree)) {
    const entry = list.find((e) => samePath(e.path, tree))
    const top = await gitToplevel(tree)
    if (entry && top && samePath(top, tree)) {
      const b = await currentBranch(tree)
      if (b === branch) return { ok: true, path: tree, branch, reused: true }
      return { ok: false, code: "tree_wrong_branch", message: `worktree ${tree} is on branch ${b ?? "detached HEAD"}, expected ${branch}` }
    }
    const dirEntries = await fsp.readdir(tree).catch(() => null)
    if (dirEntries && dirEntries.length === 0) {
      await fsp.rmdir(tree).catch(() => {})
    } else {
      let candidate = `${tree}.stale`
      let n = 2
      while (await exists(candidate)) candidate = `${tree}.stale-${n++}`
      await fsp.rename(tree, candidate)
      movedStaleTo = candidate
    }
    if (entry) {
      if (entry.locked) await git(repo, ["worktree", "unlock", entry.path])
      await git(repo, ["worktree", "prune"])
    }
  }

  list = await worktreeList(repo)
  const afterEntry = list.find((e) => e.branch === branch)
  if (afterEntry) {
    return {
      ok: false,
      code: "branch_registration_broken",
      message: `branch ${branch} is still registered to ${afterEntry.path}, which is not a valid worktree`,
      movedStaleTo,
    }
  }
  if (await localBranchExists(repo, branch)) {
    const add = await git(repo, ["worktree", "add", tree, branch], { timeoutMs: 120000 })
    if (!add.ok) return { ok: false, code: "worktree_add_failed", message: add.stderr || add.stdout || add.error, movedStaleTo }
    return { ok: true, path: tree, branch, reused: false, movedStaleTo }
  }
  const startSha = await resolveCommit(repo, start)
  if (!startSha) return { ok: false, code: "start_not_resolved", message: `${start} does not resolve locally`, movedStaleTo }
  const add = await git(repo, ["worktree", "add", "-b", branch, tree, startSha], { timeoutMs: 120000 })
  if (!add.ok) return { ok: false, code: "worktree_add_failed", message: add.stderr || add.stdout || add.error, movedStaleTo }
  return { ok: true, path: tree, branch, reused: false, movedStaleTo }
}

export async function removeWorktree(repo: string, worktreePath: string, force = false): Promise<{ ok: boolean; message?: string }> {
  const list = await worktreeList(repo)
  const entry = list.find((e) => samePath(e.path, worktreePath))
  if (entry?.locked) await git(repo, ["worktree", "unlock", worktreePath])
  const args = ["worktree", "remove", worktreePath]
  if (force) args.push("--force")
  const r = await git(repo, args, { timeoutMs: 120000 })
  if (r.ok) return { ok: true }
  return { ok: false, message: r.stderr || r.stdout || r.error }
}

export async function isAncestor(repo: string, branch: string, base: string): Promise<boolean> {
  const r = await git(repo, ["merge-base", "--is-ancestor", branch, base])
  return r.ok
}

export async function deleteBranch(repo: string, branch: string, force = false): Promise<{ ok: boolean; message?: string }> {
  const r = await git(repo, ["branch", force ? "-D" : "-d", "--", branch])
  if (r.ok) return { ok: true }
  return { ok: false, message: r.stderr || r.stdout || r.error }
}

export async function switchBranch(repo: string, branch: string): Promise<{ ok: boolean; message?: string }> {
  const r = await git(repo, ["switch", branch], { timeoutMs: 60000 })
  if (r.ok) return { ok: true }
  return { ok: false, message: r.stderr || r.stdout || r.error }
}

export async function fetchRef(repo: string, refspec: string, remote = "origin"): Promise<CmdResult> {
  return git(repo, ["fetch", remote, refspec], { timeoutMs: 120000 })
}

/**
 * Fetch a ref into a unique temporary ref and resolve that ref, so concurrent fetches in the same repository
 * never race over the shared FETCH_HEAD file.
 */
export async function fetchResolvedCommit(
  repo: string,
  remote: string,
  refspec: string,
): Promise<{ ok: true; sha: string } | { ok: false; error: string }> {
  const tmpRef = `refs/oc-lp/fetch-${process.pid}-${crypto.randomBytes(6).toString("hex")}`
  const fetched = await git(repo, ["fetch", "--no-tags", remote, `${refspec}:${tmpRef}`], { timeoutMs: 120000 })
  if (!fetched.ok) {
    return { ok: false, error: `git fetch ${remote} ${refspec} failed: ${(fetched.stderr || fetched.stdout || fetched.error || "").trim()}` }
  }
  try {
    const resolved = await git(repo, ["rev-parse", "--verify", `${tmpRef}^{commit}`])
    const sha = resolved.ok ? resolved.stdout.trim() : ""
    if (!sha) return { ok: false, error: `fetched ${refspec} from ${remote} did not resolve to a commit` }
    return { ok: true, sha }
  } finally {
    await git(repo, ["update-ref", "-d", tmpRef]).catch(() => {})
  }
}

/** Parse owner/repo from HTTP(S), SSH or scp-style git remotes on any host (github.com, GitHub Enterprise, etc.). */
function networkRemoteSlug(url: string): string | null {
  const s = String(url ?? "").trim()
  if (!s) return null
  if (/^file:\/\//i.test(s)) return null
  const isNetwork = /^(?:https?|ssh|git):\/\//i.test(s) || /^[^@\s/]+@[^:\s/]+:/.test(s)
  if (!isNetwork) return null
  const stripped = s.replace(/^[a-z]+:\/\//i, "").replace(/^[^@/]+@/, "")
  const parts = stripped.split(/[:\/]/).filter(Boolean)
  if (parts.length < 3) return null
  const repo = parts[parts.length - 1].replace(/\.git$/i, "")
  const owner = parts[parts.length - 2]
  return owner && repo ? `${owner}/${repo}` : null
}

/** Pick the local remote whose owner/name matches the repository gh resolves (upstream beats origin, etc.). */
export async function resolveRemoteForOwner(repo: string, nameWithOwner: string): Promise<string | null> {
  const target = String(nameWithOwner ?? "").trim().toLowerCase()
  if (!target) return null
  const list = await git(repo, ["remote"])
  if (!list.ok) return null
  const names = list.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  let localFallback: string | null = null
  let sawNetworkRemote = false
  for (const name of names) {
    const urlRes = await git(repo, ["remote", "get-url", name])
    if (!urlRes.ok) continue
    const url = urlRes.stdout.trim()
    const slug = networkRemoteSlug(url)
    if (slug) {
      sawNetworkRemote = true
      if (slug.toLowerCase() === target) return name
    } else if (!localFallback) {
      // Local filesystem remote (mirror/test): acceptable only when no network remote exists at all.
      localFallback = name
    }
  }
  if (!sawNetworkRemote && localFallback) return localFallback
  return null
}

export function isHoldBranch(branch: string): boolean {
  return branch.startsWith("hold/")
}

export function isCoordBranch(branch: string): boolean {
  return branch.startsWith("coord/")
}

export async function repoNameWithOwner(repo: string): Promise<string | null> {
  const r = await gh(repo, ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])
  if (!r.ok) return null
  const s = r.stdout.trim()
  return s || null
}

export async function writeFileEnsured(file: string, content: string): Promise<void> {
  await ensureDir(path.dirname(file))
  await fsp.writeFile(file, content, "utf8")
}

export async function fileSize(file: string): Promise<number> {
  try {
    return (await fsp.stat(file)).size
  } catch {
    return 0
  }
}

export function normBranchForTask(branch: string | undefined | null): string | null {
  return branch ? branch.replace(/^refs\/heads\//, "") : null
}

export function toRepoPath(p: string): string {
  return toPosix(absPath(p))
}
