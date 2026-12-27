import path from "node:path"
import fsp from "node:fs/promises"
import { readText, toPosix } from "./util"
import type { ProjectState, TaskRecord, WorkerRecord } from "./state"

function fill(text: string, values: Record<string, string>): string {
  let out = text
  for (const [k, v] of Object.entries(values)) out = out.replaceAll(k, v)
  return out
}

export async function loadTemplate(templatesDir: string, name: string): Promise<string> {
  const p = path.join(templatesDir, name)
  const text = await readText(p)
  return text ?? ""
}

function stripLeadingHeading(text: string): string {
  const lines = text.trim().split(/\r?\n/)
  while (lines.length > 0 && /^#\s+/.test(lines[0])) {
    lines.shift()
    while (lines.length > 0 && lines[0].trim() === "") lines.shift()
  }
  return lines.join("\n").trim()
}

export async function buildKickoff(input: {
  templatesDir: string
  storeDir: string
  state: ProjectState
  task: TaskRecord
  workerName: string
  token: number
  checkout: string
  branch: string | null
  doneFile: string
  followUp?: string
}): Promise<string> {
  const { templatesDir, storeDir, state, task, workerName, token, checkout, branch, doneFile, followUp } = input
  const storeWorkers = await readText(path.join(storeDir, "principles", "workers.md"))
  const storeBoundaries = await readText(path.join(storeDir, "principles", "boundaries.md"))
  const workersTpl = storeWorkers?.trim() ? storeWorkers : await loadTemplate(templatesDir, "workers.md")
  const boundariesTpl = storeBoundaries?.trim() ? storeBoundaries : await loadTemplate(templatesDir, "boundaries.md")
  const shipTpl = task.shipPr ? await loadTemplate(templatesDir, "ship-pr.md") : ""

  const values: Record<string, string> = {
    "<WORKER-NAME>": workerName,
    "<TASK-ID>": task.id,
    "<CHECKOUT>": checkout,
    "<BRANCH>": branch || "the currently checked-out branch",
    "<TOKEN>": String(token),
    "<DONE-FILE>": doneFile,
  }
  const workersText = stripLeadingHeading(fill(workersTpl.trim(), values))
  const boundariesText = stripLeadingHeading(boundariesTpl.trim())
  const shipText = stripLeadingHeading(shipTpl.trim())

  const lines: string[] = []
  lines.push(`You are ${workerName} on task ${task.id}. You are a worker. The attempt token is ${token}.`)
  lines.push(`Do the task. Do not spawn subagents.`)
  lines.push("")
  lines.push("Done bar:")
  lines.push(task.doneBar?.trim() || "Complete the task and report what changed.")
  lines.push("")
  lines.push("Goal:")
  lines.push((task.goal?.trim() || task.title).trim())
  if (task.constraints?.trim()) {
    lines.push("")
    lines.push("Constraints:")
    lines.push(task.constraints.trim())
  }
  if (followUp?.trim()) {
    lines.push("")
    lines.push("Follow-up instructions from the coordinator:")
    lines.push(followUp.trim())
  }
  lines.push("")
  lines.push("Task context:")
  lines.push(`- Task id: ${task.id}`)
  lines.push(`- Checkout: ${checkout}`)
  const branchText = branch || "(currently checked out branch)"
  const branchNote =
    task.form === "worktree"
      ? branch === `coord/${task.id}`
        ? " (worktree)"
        : ` (worktree branch coord/${task.id})`
      : " (shared checkout)"
  lines.push(`- Branch: ${branchText}${branchNote}`)
  lines.push(`- Shared repository: ${task.repo}`)
  lines.push(`- Done file: ${doneFile}`)
  lines.push(`- Store docs: ${toPosix(path.join(storeDir, "docs"))}/`)
  lines.push(`- Store internal: ${toPosix(path.join(storeDir, "internal"))}/`)
  if (task.pr?.number) lines.push(`- Pull request: #${task.pr.number}${task.pr.url ? ` (${task.pr.url})` : ""}`)
  if (task.parentId) lines.push(`- Parent task: ${task.parentId}${task.retargetPending ? " (merged; retarget this task to the base branch as the retargeting section says)" : ""}`)
  lines.push("")
  if (task.retargetPending && task.retargetBaseRef) {
    lines.push("Parent retargeting:")
    if (task.retargetRemote) {
      lines.push(
        `Parent task merged. Retarget this child branch to base branch \`${task.retargetBaseRef}\`: run \`git fetch ${task.retargetRemote} "${task.retargetBaseRef}"\`, merge \`FETCH_HEAD\` into your branch (resolve conflicts on your branch), rerun the checks, push${task.pr?.number ? `, and update the pull request base with \`gh pr edit ${task.pr.number} --base "${task.retargetBaseRef}"\`` : task.shipPr ? `, and open the pull request against base branch \`${task.retargetBaseRef}\`` : ""}. Work in the checkout named in this kickoff; do not create another worktree.`,
      )
    } else {
      lines.push(
        `Parent task was merged locally. Retarget this child branch to base branch \`${task.retargetBaseRef}\`: merge the local base branch \`${task.retargetBaseRef}\` into your branch (for example \`git merge ${task.retargetBaseRef}\`), resolve conflicts on your branch, rerun the checks, and commit${task.pr?.number ? `; push and update the pull request base with \`gh pr edit ${task.pr.number} --base "${task.retargetBaseRef}"\`` : task.shipPr ? `, then open the pull request against base branch \`${task.retargetBaseRef}\`` : ""}. Work in the checkout named in this kickoff; do not create another worktree.`,
      )
    }
    lines.push("")
  }
  if (task.joins && task.joins.length > 0) {
    lines.push("Joining task:")
    lines.push(`This task joins these slice tasks: ${task.joins.join(", ")}.`)
    for (const id of task.joins) {
      const slice = state.tasks.find((t) => t.id === id)
      if (!slice) {
        lines.push(`- ${id}: slice task was not found in the store; look for its coord/${id} branch in ${task.repo}.`)
        continue
      }
      const sliceBranch = slice.form === "worktree" ? slice.branch || `coord/${slice.id}` : slice.sharedBranch || slice.branch || "the shared checkout branch"
      const where = slice.checkout ? ` at ${slice.checkout}` : ""
      lines.push(`- ${slice.id} (${slice.title}): branch \`${sliceBranch}\`${where}; status ${slice.status}`)
    }
    lines.push(
      "Merge each slice branch into your own branch (for example `git merge --no-edit <branch>` for each slice), resolve conflicts on your own branch, run the combined flow, checks, and tests the slices were meant to pass together, and fix any breakage on your own branch. You may consult the slice checkouts for context. Do not open a pull request unless the kickoff says so, and do not merge into the shared checkout.",
    )
    lines.push("")
  }
  lines.push("Workers rules:")
  lines.push(workersText)
  lines.push("")
  lines.push("Boundaries:")
  lines.push(boundariesText)
  if (shipText) {
    lines.push("")
    lines.push("PR workflow:")
    lines.push(shipText)
  }
  lines.push("")
  return lines.join("\n")
}

export function buildSteerPrompt(input: {
  task: TaskRecord
  workerName: string
  token: number
  checkout: string
  doneFile: string
  message: string
}): string {
  const { task, workerName, token, checkout, doneFile, message } = input
  return [
    `You are ${workerName} on task ${task.id}. You are a worker. The attempt token is ${token}.`,
    `Do the task. Do not spawn subagents.`,
    "",
    message.trim(),
    "",
    `Task id: ${task.id}`,
    `Checkout: ${checkout}`,
    `Done file: ${doneFile}`,
    "",
    `When this is complete, write one line to the done file (commit hash, none, stopped: <reason>, or stopped: owner: <question>) and report facts starting with \`done: ${token} <line>\`.`,
    "Write to the same done file again after any fix; each report must use the current attempt token.",
    "",
  ].join("\n")
}

export function workerTitle(workerName: string): string {
  return workerName
}

export async function ensureTemplateFile(templatesDir: string, name: string, target: string): Promise<void> {
  const text = await readText(path.join(templatesDir, name))
  if (text === null) return
  await fsp.mkdir(path.dirname(target), { recursive: true })
  await fsp.writeFile(target, text, "utf8")
}
