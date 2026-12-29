import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"

// "5h", "7d" or a model's own weekly window such as "7d Opus".
export type Limit = { label: string; percent: number; resetsAt?: number }
export type Usage = { fetchedAt: number; limits: Limit[] }

const run = promisify(execFile)

// OpenCode hands Claude Code the folder with `~/` expanded and resolved, except the default folder, which it leaves unnamed.
const absolute = (folder: string) => resolve(folder.startsWith("~/") ? join(homedir(), folder.slice(2)) : folder)

// Claude Code names a folder's Keychain entry after a hash of its path, and the unnamed default folder's without one.
export const keychainService = (dir: string) => {
  const unnamed = dir === join(homedir(), ".claude") && process.env.CLAUDE_CONFIG_DIR === undefined
  return `Claude Code-credentials${unnamed ? "" : `-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`}`
}

// The login sits in the macOS Keychain, elsewhere (or when the Keychain has none) in a file inside the folder.
const credentials = async (dir: string) => {
  if (process.platform === "darwin") {
    const found = await run("security", ["find-generic-password", "-s", keychainService(dir), "-w"]).catch(() => undefined)
    if (found) return found.stdout
  }
  return readFile(join(dir, ".credentials.json"), "utf8")
}

const WINDOWS: Record<string, string> = { session: "5h", weekly: "7d" }

// Rejects with a reason that is shown to the user as it is.
export const fetchUsage = async (folder: string): Promise<Usage> => {
  const oauth = await credentials(absolute(folder))
    .then((stored) => JSON.parse(stored).claudeAiOauth)
    .catch(() => undefined)
  if (typeof oauth?.accessToken !== "string") throw new Error("no Claude subscription login found in the folder")
  // An expired token is left alone: only Claude Code may refresh it, or the folder's login breaks.
  if (oauth.expiresAt <= Date.now()) throw new Error("login token expired, Claude Code renews it when the account is next used")

  const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: { authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => {
    throw new Error("Anthropic could not be reached")
  })
  if (!response.ok) throw new Error(`Anthropic answered with status ${response.status}`)
  const body = (await response.json()) as { limits?: unknown }
  const limits = (Array.isArray(body.limits) ? body.limits : []).flatMap((raw): Limit[] => {
    if (typeof raw?.percent !== "number") return []
    const window = WINDOWS[raw.group] ?? String(raw.kind)
    const model = raw.scope?.model?.display_name
    const resetsAt = Date.parse(raw.resets_at)
    return [{ label: model ? `${window} ${model}` : window, percent: raw.percent, ...(resetsAt ? { resetsAt } : {}) }]
  })
  if (limits.length === 0) throw new Error("Anthropic reported no limits")
  return { fetchedAt: Date.now(), limits }
}

// A window whose reset time has passed is empty again, which keeps an old result truthful.
export const settle = (usage: Usage, now = Date.now()): Usage => ({
  ...usage,
  limits: usage.limits.map((limit) => (limit.resetsAt && limit.resetsAt <= now ? { label: limit.label, percent: 0 } : limit)),
})

// The two largest units that are not zero: "4d 16h", "3h 32m", "53m".
export const span = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  const parts = [`${Math.floor(minutes / 1440)}d`, `${Math.floor((minutes % 1440) / 60)}h`, `${minutes % 60}m`]
  return parts.filter((part) => !part.startsWith("0")).slice(0, 2).join(" ")
}
