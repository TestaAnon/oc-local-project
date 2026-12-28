import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import readline from "node:readline"
import fsp from "node:fs/promises"
import path from "node:path"

export interface GrokSessionOptions {
  cwd: string
  modelID?: string | null
  effort?: string | null
  resumeSessionID?: string | null
  command?: string | null
  commandArgs?: string[] | null
  env?: Record<string, string | undefined> | null
  requestTimeoutMs?: number
}

export interface GrokTurnResult {
  text: string
  stopReason?: string
}

export interface GrokClientLike {
  readonly sessionID: string
  readonly alive: boolean
  readonly busy: boolean
  prompt(text: string): Promise<GrokTurnResult>
  cancelTurn(timeoutMs?: number): Promise<boolean>
  interrupt(waitMs?: number): Promise<void>
  close(): Promise<void>
}

function textFromContent(content: any): string {
  if (!content) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map(textFromContent).join("")
  if (typeof content.text === "string") return content.text
  if (Array.isArray(content.content)) return content.content.map(textFromContent).join("")
  return ""
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    ;(timer as any).unref?.()
  })
}

function buildGrokEnv(base: NodeJS.ProcessEnv, extra: Record<string, string | undefined> | null | undefined, effort?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...(extra ?? {}) }
  const level = effort ? String(effort).trim() : ""
  if (!level) return env
  let cfg: any = {}
  if (typeof env.GROK_CONFIG === "string" && env.GROK_CONFIG.trim()) {
    try {
      const parsed = JSON.parse(env.GROK_CONFIG)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cfg = parsed
    } catch {
      cfg = {}
    }
  }
  const models = cfg.models && typeof cfg.models === "object" && !Array.isArray(cfg.models) ? cfg.models : {}
  cfg = { ...cfg, models: { ...models, default_reasoning_effort: level } }
  env.GROK_CONFIG = JSON.stringify(cfg)
  return env
}

class AcpGrokClient implements GrokClientLike {
  public sessionID = ""
  private proc: ChildProcessWithoutNullStreams | null = null
  private rl: readline.Interface | null = null
  private closed = false
  private processExited = false
  private nextId = 0
  private stderrTail = ""
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>()
  private active: { chunks: string[]; settled: Promise<void> } | null = null
  private readonly requestTimeoutMs: number

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly options: GrokSessionOptions,
    private readonly env: NodeJS.ProcessEnv,
  ) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000
  }

  get alive(): boolean {
    return Boolean(this.proc && !this.closed && !this.processExited && this.proc.exitCode === null)
  }

  get busy(): boolean {
    return this.active !== null
  }

  async initialize(): Promise<this> {
    this.proc = spawn(this.command, this.args, {
      cwd: this.options.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    this.rl = readline.createInterface({ input: this.proc.stdout })
    this.rl.on("line", (line) => this.onLine(line))
    this.proc.stderr.on("data", (chunk: any) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-4000)
    })
    this.proc.on("error", (err: any) => {
      this.failAll(new Error(`grok process error: ${String(err?.message ?? err)}`))
    })
    this.proc.on("exit", (code, signal) => {
      this.processExited = true
      if (!this.closed) {
        const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ")}` : ""
        this.failAll(new Error(`grok process exited (${code ?? signal ?? "unknown"})${detail}`))
      }
    })

    await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      },
    })

    if (this.options.resumeSessionID) {
      const wanted = String(this.options.resumeSessionID)
      const loaded = await this.request("session/load", {
        sessionId: wanted,
        cwd: this.options.cwd,
        mcpServers: [],
        _meta: { yoloMode: true },
      })
      this.sessionID = String(loaded?.sessionId ?? wanted)
      if (this.sessionID !== wanted) throw new Error(`grok session/load returned unexpected session id ${this.sessionID}`)
    } else {
      const created = await this.request("session/new", {
        cwd: this.options.cwd,
        mcpServers: [],
        _meta: { yoloMode: true },
      })
      if (!created?.sessionId) throw new Error("grok session/new returned no sessionId")
      this.sessionID = String(created.sessionId)
    }
    return this
  }

  private write(message: any): void {
    if (!this.proc || this.closed || this.processExited || !this.proc.stdin.writable) throw new Error("grok process is not running")
    this.proc.stdin.write(JSON.stringify(message) + "\n")
  }

  private request(method: string, params: any, timeoutMs = this.requestTimeoutMs): Promise<any> {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const entry: { resolve: (value: any) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> } = {
        resolve,
        reject,
      }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`${method} timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        ;(entry.timer as any).unref?.()
      }
      this.pending.set(id, entry)
      try {
        this.write({ jsonrpc: "2.0", id, method, params })
      } catch (err) {
        if (entry.timer) clearTimeout(entry.timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private fulfill(id: any, result: any): void {
    try {
      this.write({ jsonrpc: "2.0", id, result })
    } catch {}
  }

  private fail(id: any, code: number, message: string): void {
    try {
      this.write({ jsonrpc: "2.0", id, error: { code, message } })
    } catch {}
  }

  private failAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(err)
    }
  }

  private async handleServerRequest(message: any): Promise<void> {
    const method = String(message?.method ?? "")
    const params = message?.params ?? {}
    if (method === "session/request_permission") {
      const options: any[] = Array.isArray(params.options) ? params.options : []
      const pick =
        options.find((o) => /allow.*always|always.*allow/i.test(String(o?.kind ?? o?.optionId ?? o?.name ?? ""))) ??
        options.find((o) => /allow|approve|yes/i.test(String(o?.kind ?? o?.optionId ?? o?.name ?? ""))) ??
        options[0]
      this.fulfill(message.id, pick ? { outcome: { outcome: "selected", optionId: pick.optionId } } : { outcome: { outcome: "cancelled" } })
      return
    }
    if (method === "fs/read_text_file") {
      try {
        const content = await fsp.readFile(String(params.path ?? ""), "utf8")
        this.fulfill(message.id, { content })
      } catch (err: any) {
        this.fail(message.id, -32000, String(err?.message ?? err))
      }
      return
    }
    if (method === "fs/write_text_file") {
      try {
        const file = String(params.path ?? "")
        await fsp.mkdir(path.dirname(file), { recursive: true })
        await fsp.writeFile(file, String(params.content ?? ""), "utf8")
        this.fulfill(message.id, null)
      } catch (err: any) {
        this.fail(message.id, -32000, String(err?.message ?? err))
      }
      return
    }
    this.fail(message.id, -32601, `Unsupported client method: ${method}`)
  }

  private onLine(line: string): void {
    let message: any
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message?.id !== undefined && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id)!
      this.pending.delete(message.id)
      if (entry.timer) clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(String(message.error.message ?? message.error.data ?? "Grok request failed")))
      else entry.resolve(message.result)
      return
    }
    if (message?.id !== undefined && message?.method) {
      void this.handleServerRequest(message)
      return
    }
    if (message?.method === "session/update") {
      const params = message.params ?? {}
      if (this.sessionID && params.sessionId && params.sessionId !== this.sessionID) return
      const update = params.update ?? {}
      const kind = String(update.sessionUpdate ?? "")
      if (this.active && (kind === "agent_message_chunk" || kind === "agent_message")) {
        const text = textFromContent(update.content)
        if (text) this.active.chunks.push(text)
      }
    }
  }

  prompt(text: string): Promise<GrokTurnResult> {
    if (!this.alive) throw new Error("grok session is not running")
    if (this.active) throw new Error("a Grok prompt is already running for this worker")
    const chunks: string[] = []
    let markSettled: () => void = () => {}
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve
    })
    const active = { chunks, settled }
    this.active = active
    let req: Promise<any>
    try {
      req = this.request("session/prompt", { sessionId: this.sessionID, prompt: [{ type: "text", text }] }, 0)
    } catch (err) {
      if (this.active === active) this.active = null
      markSettled()
      throw err
    }
    const turn = req
      .then((result) => ({
        text: active.chunks.join(""),
        stopReason: typeof result?.stopReason === "string" ? result.stopReason : undefined,
      }))
      .finally(() => {
        if (this.active === active) this.active = null
        markSettled()
      })
    // Observe rejections without turning a cancelled/settled turn into an unhandled rejection; callers still get the original promise.
    void turn.catch(() => {})
    return turn
  }

  async cancelTurn(timeoutMs = 30_000): Promise<boolean> {
    if (!this.active) return true
    if (!this.alive) return false
    const active = this.active
    try {
      this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionID } })
    } catch {
      return false
    }
    const done = await Promise.race([
      active.settled.then(() => true),
      delay(timeoutMs).then(() => false),
    ])
    return done
  }

  async interrupt(waitMs = 2_000): Promise<void> {
    if (this.closed) return
    if (this.active && this.alive) {
      try {
        this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionID } })
      } catch {}
      if (waitMs > 0) {
        await Promise.race([this.active.settled, delay(waitMs)])
      }
    }
    await this.close()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const proc = this.proc
    try {
      this.rl?.close()
    } catch {}
    try {
      proc?.stdin.end()
    } catch {}
    if (proc && proc.exitCode === null && !this.processExited) {
      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(done, 150)
        ;(timer as any).unref?.()
        proc.once("exit", done)
      })
    }
    if (proc && proc.exitCode === null) {
      try {
        proc.kill()
      } catch {}
    }
    this.failAll(new Error("grok session closed"))
  }
}

export async function startGrokSession(options: GrokSessionOptions): Promise<GrokClientLike> {
  const command = String(options.command || process.env.OC_LP_GROK_BIN || "grok")
  const args: string[] = [...(options.commandArgs ?? [])]
  args.push("agent", "--always-approve", "--no-leader")
  const modelID = options.modelID ? String(options.modelID).trim() : ""
  if (modelID) args.push("--model", modelID)
  const effort = options.effort ? String(options.effort).trim() : ""
  // ACP sessions run through Grok's background service, where --reasoning-effort is ignored.
  // GROK_CONFIG's models.default_reasoning_effort overlay is the documented way to set it for `grok agent stdio`.
  args.push("stdio")
  const env = buildGrokEnv(process.env, options.env, effort || null)
  const client = new AcpGrokClient(command, args, options, env)
  try {
    await client.initialize()
    return client
  } catch (err) {
    await client.close().catch(() => {})
    throw err
  }
}
