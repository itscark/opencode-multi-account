import { once, Refusal, type Limit, type Usage } from "./usage.js"

// The sign-in methods of OpenCode's openai integration that use a ChatGPT plan.
export const CODEX_METHODS = new Set(["chatgpt-browser", "chatgpt-headless", "chatgpt-token-sharing"])

export type ChatGPTLogin = { access: string; expires: number; metadata?: Record<string, unknown> }

type Window = { used_percent?: unknown; limit_window_seconds?: unknown; reset_at?: unknown } | null | undefined

// 18000 -> "5h", 604800 -> "7d". Plans differ in which windows they have, so the length names them.
export const windowLabel = (seconds: number) => {
  const hours = Math.round(seconds / 3600)
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`
}

// "marc" for marc@example.com in the access token, else the credential's label.
export const codexName = (access: string, label: string) => {
  try {
    const claims = JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString())
    const email = claims["https://api.openai.com/profile"]?.email ?? claims.email
    return typeof email === "string" && email.includes("@") ? email.split("@")[0] : label
  } catch {
    return label
  }
}

const limit = (window: Window): Limit[] => {
  if (typeof window?.used_percent !== "number" || typeof window.limit_window_seconds !== "number") return []
  const resetsAt = typeof window.reset_at === "number" ? window.reset_at * 1000 : 0
  return [
    {
      label: windowLabel(window.limit_window_seconds),
      percent: Math.min(100, Math.max(0, window.used_percent)),
      ...(resetsAt ? { resetsAt } : {}),
    },
  ]
}

// shortcut: chatgpt.com/backend-api/wham/usage is undocumented (the endpoint Codex itself polls); switch to a
// documented one if OpenAI publishes it.
const ask = async (login: ChatGPTLogin): Promise<Usage> => {
  // An expired token is left alone: ChatGPT refresh tokens rotate, so only OpenCode may renew it.
  if (login.expires <= Date.now()) throw new Error("login token expired, OpenCode renews it when the account is next used")
  const accountID = login.metadata?.accountID
  const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
    headers: {
      authorization: `Bearer ${login.access}`,
      accept: "application/json",
      ...(typeof accountID === "string" ? { "chatgpt-account-id": accountID } : {}),
    },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => {
    throw new Error("OpenAI could not be reached")
  })
  if (!response.ok) {
    throw new Refusal(`OpenAI answered with status ${response.status}`, Number(response.headers.get("retry-after")) * 1000 || 0)
  }
  const body = (await response.json()) as { rate_limit?: { primary_window?: Window; secondary_window?: Window } }
  const limits = [...limit(body.rate_limit?.primary_window), ...limit(body.rate_limit?.secondary_window)]
  if (limits.length === 0) throw new Refusal("OpenAI reported no limits")
  return { fetchedAt: Date.now(), limits }
}

// Rejects with a reason that is shown to the user as it is.
export const fetchCodexUsage = (credentialID: string, login: ChatGPTLogin) => once(credentialID, () => ask(login))
