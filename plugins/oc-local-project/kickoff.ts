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
  const workersText = fill(workersTpl.trim(), values)
  const boundariesText = boundariesTpl.trim()
  const shipText = shipTpl.trim()

  const lines: string[] = []
  lines.push(`You are ${workerName} on task ${task.id}. You are a worker. The attempt token is ${token}.`)
  lines.push(`Do the task. Do not spawn subagents.`)
  lines.push("")
  lines.push(`Done bar: ${task.doneBar?.trim() || "Complete the task and report what changed."}`)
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
  lines.push(`- Branch: ${branch || "(currently checked out branch)"}${task.form === "worktree" ? ` (worktree branch coord/${task.id})` : " (shared checkout)"}`)
  lines.push(`- Shared repository: ${task.repo}`)
  lines.push(`- Done file: ${doneFile}`)
  lines.push(`- Store docs: ${toPosix(path.join(storeDir, "docs"))}/`)
  lines.push(`- Store internal: ${toPosix(path.join(storeDir, "internal"))}/`)
  if (task.pr?.number) lines.push(`- Pull request: #${task.pr.number}${task.pr.url ? ` (${task.pr.url})` : ""}`)
  lines.push("")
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
