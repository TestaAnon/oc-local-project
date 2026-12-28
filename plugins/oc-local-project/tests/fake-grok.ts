import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import readline from "node:readline"

// Minimal fake Grok ACP server used by grok.test.ts. It speaks JSON-RPC over stdio,
// persists session ids under FAKE_GROK_DIR, and holds each prompt open until the done
// file named in the prompt appears (or the turn is cancelled).

const stateDir = process.env.FAKE_GROK_DIR || path.join(process.cwd(), ".fake-grok")
const logFile = process.env.FAKE_GROK_LOG || path.join(stateDir, "log.jsonl")
const args = process.argv.slice(2)

function argValue(name: string): string | null {
  const idx = args.indexOf(name)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null
}

const modelFlag = argValue("--model") ?? argValue("-m")

async function log(entry: Record<string, any>): Promise<void> {
  logSync(entry)
}

function logSync(entry: Record<string, any>): void {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + "\n", "utf8")
  } catch {}
}

let seq = Date.now() % 100000
const sessionId = `fake-grok-session-${process.pid}-${++seq}`

function send(message: any): void {
  process.stdout.write(JSON.stringify(message) + "\n")
}

let activePrompt: {
  id: any
  sessionId: string
  timer: ReturnType<typeof setInterval> | null
  cancelled: boolean
  finished: boolean
  finish: (result?: any, error?: any) => void
} | null = null

function doneFilePath(prompt: string): string | null {
  const m = /^Done file:\s*(.+)$/m.exec(prompt)
  return m ? m[1].trim() : null
}

function noDoneFilePath(prompt: string): string | null {
  const m = /^- Done file:\s*(.+)$/m.exec(prompt)
  return m ? m[1].trim() : null
}

async function sessionFile(id: string): Promise<string> {
  return path.join(stateDir, "sessions", `${id}.json`)
}

async function createSession(id: string, params: any): Promise<void> {
  const file = await sessionFile(id)
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, JSON.stringify({ id, cwd: params?.cwd, createdAt: Date.now() }) + "\n", "utf8")
}

async function loadSession(id: string): Promise<boolean> {
  try {
    await fsp.access(await sessionFile(id))
    return true
  } catch {
    return false
  }
}

async function startPrompt(id: any, params: any): Promise<void> {
  if (activePrompt) {
    send({ jsonrpc: "2.0", id, error: { code: -32001, message: "a prompt is already running" } })
    await log({ type: "prompt-rejected", sessionId: params?.sessionId })
    return
  }
  const sid = String(params?.sessionId ?? "")
  const blocks: any[] = Array.isArray(params?.prompt) ? params.prompt : []
  const text = blocks.map((b: any) => (typeof b === "string" ? b : String(b?.text ?? ""))).join("\n")
  const record = {
    id,
    sessionId: sid,
    timer: null as ReturnType<typeof setInterval> | null,
    cancelled: false,
    finished: false,
    finish: (_result?: any, _error?: any) => {},
  }
  activePrompt = record
  await log({ type: "prompt-start", sessionId: sid, id, text, modelFlag, grokConfig: process.env.GROK_CONFIG ?? null })

  const failMatch = /\[FAKE_PROMPT_ERROR(?::([^\]]*))?\]/.exec(text)
  if (failMatch) {
    const message = (failMatch[1] || "fake prompt failure").trim()
    record.finished = true
    if (activePrompt === record) activePrompt = null
    send({ jsonrpc: "2.0", id, error: { code: -32000, message } })
    await log({ type: "prompt-error", sessionId: sid, id, message })
    return
  }

  const doneFile = noDoneFilePath(text) ?? doneFilePath(text)
  const finish = (result?: any, error?: any) => {
    if (record.finished) return
    record.finished = true
    if (record.timer) clearInterval(record.timer)
    if (activePrompt === record) activePrompt = null
    if (error) send({ jsonrpc: "2.0", id, error })
    else send({ jsonrpc: "2.0", id, result: result ?? { stopReason: "end_turn" } })
  }
  record.finish = finish

  if (!doneFile) {
    await log({ type: "prompt-error", sessionId: sid, id, message: "no done file in prompt" })
    finish(undefined, { code: -32000, message: "no done file in prompt" })
    return
  }

  let doneWritten = false
  let lastContent = ""
  record.timer = setInterval(async () => {
    if (record.finished || record.cancelled) return
    try {
      const textDone = await fsp.readFile(doneFile, "utf8")
      const line = textDone.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0]?.trim() ?? ""
      if (line && line !== lastContent) {
        lastContent = line
        doneWritten = true
      }
      if (doneWritten) {
        const reply = line.startsWith("stopped:")
          ? `Stopped: ${line}. Report from fake Grok for ${sid}.`
          : `done: ${line} Report from fake Grok for ${sid}.`
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } },
        })
        await log({ type: "prompt-end", sessionId: sid, id, doneLine: line, stopReason: "end_turn" })
        finish({ stopReason: "end_turn" })
      }
    } catch {
      // The done file does not exist yet.
    }
  }, 25)
}

function cancelPrompt(sid: string, custom?: any): void {
  const active = activePrompt
  if (!active || active.sessionId !== sid) return
  active.cancelled = true
  // Optionally report a custom follow-up chunk before ending the turn.
  if (custom && typeof custom === "object") {
    const content = custom?.params ?? custom
    if (content?.update) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, ...content } })
    }
  }
  logSync({ type: "prompt-cancel", sessionId: sid, id: active.id })
  active.finish({ stopReason: "cancelled" })
}

async function handleMessage(message: any): Promise<void> {
  if (!message || typeof message !== "object") return
  const method = String(message.method ?? "")
  const params = message.params ?? {}
  if (method === "session/cancel") {
    cancelPrompt(String(params.sessionId ?? ""), params)
    return
  }
  if (message.id === undefined) return
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } } })
    await log({ type: "initialize", args })
    return
  }
  if (method === "session/new") {
    if (process.env.FAKE_GROK_FAIL_NEW === "1") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "fake session/new failure" } })
      await log({ type: "session-new-error" })
      return
    }
    await createSession(sessionId, params)
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId, modes: { currentModeId: "default" }, models: { currentModelId: modelFlag ?? "grok-4.7" }, configOptions: [] } })
    await log({ type: "session/new", params, result: sessionId })
    return
  }
  if (method === "session/load") {
    if (process.env.FAKE_GROK_FAIL_LOAD === "1") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "fake session/load failure" } })
      await log({ type: "session-load-error", params })
      return
    }
    const wanted = String(params?.sessionId ?? "")
    if (!(await loadSession(wanted))) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32004, message: `unknown session ${wanted}` } })
      await log({ type: "session-load-error", params })
      return
    }
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: wanted, modes: { currentModeId: "default" }, configOptions: [] } })
    await log({ type: "session/load", params, result: wanted })
    return
  }
  if (method === "session/prompt") {
    await startPrompt(message.id, params)
    return
  }
  if (method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: message.id, result: { configOptions: [] } })
    return
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `method not found: ${method}` } })
}

async function main(): Promise<void> {
  await fsp.mkdir(stateDir, { recursive: true })
  await log({
    type: "process-start",
    pid: process.pid,
    args,
    cwd: process.cwd(),
    modelFlag,
    grokConfig: process.env.GROK_CONFIG ?? null,
  })
  const rl = readline.createInterface({ input: process.stdin })
  rl.on("line", (line) => {
    let message: any
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    void handleMessage(message).catch(async (err) => {
      await log({ type: "server-error", message: String(err?.message ?? err) }).catch(() => {})
    })
  })
  rl.on("close", () => {
    if (activePrompt?.timer) clearInterval(activePrompt.timer)
    logSync({ type: "process-close", pid: process.pid })
    process.exit(0)
  })
}

void main()
