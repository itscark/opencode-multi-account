import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, type TestContext } from "node:test"
import plugin from "./index.js"
import { keychainService } from "./usage.js"

type Handler = (event: any) => Promise<void> | void

const PRIVATE = "~/.claude-opencode-private"
const WORK = "~/.claude-opencode-work"

// The plugin reads Claude Code logins from the account folders: an empty home keeps real ones out of the tests.
const HOME = mkdtempSync(join(tmpdir(), "multi-account-"))
process.env.HOME = HOME
delete process.env.CLAUDE_CONFIG_DIR

// OpenCode's database, which holds the account each chat uses. It only exists in the tests that write one.
process.env.XDG_DATA_HOME = join(HOME, "data")
const DATABASE = join(HOME, "data", "opencode", "opencode.db")
// The key prefix of the claude-agent provider's storage, copied from a real opencode.db.
const CLAUDE_AGENT_STORE =
  "plugin:006f00700065006e0063006f00640065002e00700072006f00760069006400650072002e0063006c0061007500640065002d006100670065006e0074:"

// Writes what OpenCode records: per key, the account folder (under the home) as an absolute path.
const record = (entries: Record<string, string>) => {
  mkdirSync(join(HOME, "data", "opencode"), { recursive: true })
  const db = new DatabaseSync(DATABASE)
  db.exec("create table kv (key text primary key, value text not null)")
  const put = db.prepare("insert into kv (key, value) values (?, ?)")
  for (const [key, folder] of Object.entries(entries)) put.run(CLAUDE_AGENT_STORE + key, JSON.stringify(join(HOME, folder)))
  db.close()
}

// Stands in for Claude Code: `auth login` signs the folder in, except a folder whose name ends in "refused".
const CLAUDE = join(HOME, "claude")
writeFileSync(
  CLAUDE,
  `#!/bin/sh
[ "$1 $2" = "auth login" ] || exit 64
case "$CLAUDE_CONFIG_DIR" in *refused) echo "Login failed: access denied" >&2; exit 1 ;; esac
echo '{"claudeAiOauth":{"accessToken":"t","expiresAt":32503680000000}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
`,
  { mode: 0o755 },
)
process.env.OPENCODE_CLAUDE_PATH = CLAUDE

const MINUTE = 60_000
const HOUR = 60 * MINUTE

// Signs a folder in by writing the credentials file Claude Code would. Returns the folder as configured.
const login = (name: string, expiresAt = Date.now() + HOUR) => {
  mkdirSync(join(HOME, `.claude-${name}`))
  writeFileSync(join(HOME, `.claude-${name}`, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt } }))
  return `~/.claude-${name}`
}

const usageRequests: string[] = []
let usageStatus = 200
let usageHeaders: Record<string, string> = {}
// Makes Anthropic answer the usage request with a 429 for the rest of a test.
const refuse = (t: TestContext, retryAfter: string) => {
  usageStatus = 429
  usageHeaders = { "retry-after": retryAfter }
  t.after(() => {
    usageStatus = 200
    usageHeaders = {}
  })
}
const limit = (group: string, percent: number, resetsIn: number, model?: string) => ({
  kind: model ? `${group}_scoped` : group,
  group,
  percent,
  resets_at: new Date(Date.now() + resetsIn).toISOString(),
  scope: model ? { model: { display_name: model } } : null,
})
// ChatGPT's usage answer for Codex logins, and the requests it got.
const codexRequests: { url: string; headers: Headers }[] = []
const codexWindow = (percent: number, seconds: number, resetsIn: number) => ({
  used_percent: percent,
  limit_window_seconds: seconds,
  reset_at: Math.floor((Date.now() + resetsIn) / 1000),
})
const plusPlan = () => ({ rate_limit: { primary_window: codexWindow(12, 18000, HOUR), secondary_window: codexWindow(31, 604800, 74 * HOUR) } })
let codexStatus = 200
let codexBody: (() => unknown) | undefined
// Makes ChatGPT answer differently for the rest of a test.
const answerCodex = (t: TestContext, status: number, body?: () => unknown) => {
  codexStatus = status
  codexBody = body
  t.after(() => {
    codexStatus = 200
    codexBody = undefined
  })
}
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (String(url).includes("chatgpt.com")) {
    codexRequests.push({ url: String(url), headers: new Headers(init?.headers) })
    return new Response(JSON.stringify((codexBody ?? plusPlan)()), { status: codexStatus })
  }
  usageRequests.push(url)
  const limits = [limit("session", 44, 53 * MINUTE), limit("weekly", 51, 112 * HOUR), limit("weekly", 4, 112 * HOUR, "Opus")]
  return new Response(JSON.stringify({ limits }), { status: usageStatus, headers: usageHeaders })
}) as typeof fetch

const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`

// A saved credential of the openai integration and what OpenCode resolves it to.
type OpenAILogin = {
  connection: { type: "credential"; id: string; label: string; method: string }
  value: any
  unreadable?: boolean
}

// A ChatGPT sign-in as OpenCode saves it.
const chatgpt = (
  id: string,
  options: { email?: string; expires?: number; method?: string; unreadable?: boolean; metadata?: Record<string, unknown>; label?: string } = {},
): OpenAILogin => ({
  connection: { type: "credential", id, label: options.label ?? id.toUpperCase(), method: "oauth" },
  value: {
    type: "oauth",
    methodID: options.method ?? "chatgpt-browser",
    access: jwt({ "https://api.openai.com/profile": { email: options.email } }),
    refresh: "r",
    expires: options.expires ?? Date.now() + HOUR,
    metadata: options.metadata ?? { accountID: `acc-${id}` },
  },
  unreadable: options.unreadable,
})

function fakeContext(
  credentialIDs: string[],
  activeID: string,
  folders: string[] = [],
  store = new Map<string, unknown>(),
  openai: OpenAILogin[] = [],
) {
  let active = activeID
  let activeOpenAI = openai[0]?.connection.id
  // Read on every call, so a test can connect a login after setup.
  const openaiConnections = () => openai.map((login) => login.connection)
  // The openai logins resolved, in order: resolving can make OpenCode renew a token.
  const resolved: string[] = []
  const hooks = new Map<string, Handler>()
  const tools = new Map<string, (input: unknown) => Promise<{ content: string }>>()
  const activated: string[] = []
  const commands = new Map<string, (input: any) => Promise<void>>()
  const rpc: Record<string, (input: any) => Promise<any>> = {}
  const synthetic: string[] = []
  const forms: any[] = []
  const modelReloads = { count: 0 }
  let formAnswer: string | undefined
  let modelTransform: ((editor: any) => void) | undefined
  let providerTransform: ((editor: any) => void) | undefined
  const connections = credentialIDs.map((id) => ({ type: "credential", id, label: id.toUpperCase(), method: "key" }))
  const ctx: any = {
    options: {},
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
    },
    provider: {
      transform: async (cb: (editor: any) => void) => void (providerTransform = cb),
      get: async () => ({ data: { settings: folders.length ? { configDir: folders } : undefined } }),
    },
    model: {
      transform: async (cb: (editor: any) => void) => void (modelTransform = cb),
      reload: async () => void modelReloads.count++,
    },
    session: {
      // A session named "fork:<id>" is a fork of session <id>.
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        ...(sessionID.startsWith("fork:") ? { fork: { sessionID: sessionID.slice(5), boundary: "end" } } : {}),
      }),
      hook: async (name: string, handler: Handler) => void hooks.set(name, handler),
      synthetic: async ({ text }: { text: string }) => void synthetic.push(text),
      form: {
        create: async (form: any) => (forms.push(form), { id: "f1" }),
        get: async () => ({
          state: formAnswer ? { status: "answered", answer: { account: formAnswer } } : { status: "cancelled" },
        }),
        cancel: async () => {},
      },
    },
    command: {
      transform: async (cb: (editor: any) => void) =>
        cb({ add: (command: any) => void commands.set(command.name, command.execute) }),
    },
    integration: {
      get: async ({ integrationID }: { integrationID: string }) =>
        integrationID === "openai"
          ? { data: { id: "openai", connections: openaiConnections() } }
          : { data: { id: "anthropic", connections } },
      list: async () => ({
        data: [{ id: "anthropic", connections }, ...(openai.length ? [{ id: "openai", connections: openaiConnections() }] : [])],
      }),
      connection: {
        active: async (integrationID: string) =>
          integrationID === "openai"
            ? activeOpenAI && { type: "credential", id: activeOpenAI }
            : { type: "credential", id: active },
        resolve: async (connection: { id: string }) => {
          resolved.push(connection.id)
          const login = openai.find((candidate) => candidate.connection.id === connection.id)
          if (!login || login.unreadable) throw new Error("credential store unavailable")
          return login.value
        },
      },
    },
    credential: {
      activate: async ({ credentialID }: { credentialID: string }) => {
        activated.push(credentialID)
        if (openaiConnections().some((connection) => connection.id === credentialID)) activeOpenAI = credentialID
        else active = credentialID
      },
    },
    tool: {
      // Tools are called from chat "s1".
      transform: async (cb: (editor: any) => void) =>
        cb({ add: (tool: any) => void tools.set(tool.name, (input) => tool.execute(input, { sessionID: "s1" })) }),
    },
    rpc: { register: async (_definition: unknown, handlers: typeof rpc) => void Object.assign(rpc, handlers) },
  }
  // Replays the plugin's model transform on a claude-agent model configured with all folders.
  const configDirAfterTransform = () => {
    let result: unknown = folders
    modelTransform?.({
      list: () => [{ id: "sonnet" }],
      update: (_provider: string, _id: string, fn: (draft: any) => void) => {
        const draft = { settings: { configDir: folders } }
        fn(draft)
        result = draft.settings.configDir
      },
    })
    return result
  }
  // Replays the plugin's provider transform on a claude-agent record that holds the given built-in models.
  const providerAfterTransform = (builtIn: { id: string }[] = []) => {
    let added: any
    providerTransform?.({
      get: () => ({
        provider: { id: "claude-agent", activation: "auto" },
        models: new Map(builtIn.map((model) => [model.id, model])),
        sourceConnection: { type: "credential", id: "gone" },
      }),
      add: (input: any) => void (added = input),
    })
    return added
  }
  return {
    ctx,
    resolved,
    hooks,
    providerAfterTransform,
    tools,
    activated,
    commands,
    rpc,
    synthetic,
    forms,
    store,
    modelReloads,
    configDirAfterTransform,
    answerWith: (index?: string) => void (formAnswer = index),
  }
}

const sendRequest = (hooks: Map<string, Handler>, sessionID: string) =>
  hooks.get("http.request")!({ sessionID, model: { providerID: "anthropic", id: "m" } })

const failWith429 = async (hooks: Map<string, Handler>, sessionID: string) => {
  const event: any = {
    sessionID,
    model: { providerID: "anthropic", id: "m" },
    error: { status: 429 },
    attempt: 1,
    decision: { retry: false },
  }
  await hooks.get("retry")!(event)
  return event
}

test("429 activates the next credential and retries immediately", async () => {
  const { ctx, hooks, activated } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  await sendRequest(hooks, "s1")
  const event = await failWith429(hooks, "s1")
  assert.deepEqual(activated, ["b"])
  assert.deepEqual(event.decision, { retry: true, delay: 0 })
})

test("a concurrent 429 from the old credential does not cool down the new one", async () => {
  const { ctx, hooks, activated } = fakeContext(["a", "b", "c"], "a")
  await plugin.setup(ctx)
  await sendRequest(hooks, "s1")
  await sendRequest(hooks, "s2")
  await failWith429(hooks, "s1")
  await failWith429(hooks, "s2")
  assert.deepEqual(activated, ["b"])
})

test("with every credential cooling, the default retry decision stays", async () => {
  const { ctx, hooks } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  await sendRequest(hooks, "s1")
  await failWith429(hooks, "s1")
  await sendRequest(hooks, "s1")
  const event = await failWith429(hooks, "s1")
  assert.deepEqual(event.decision, { retry: false })
})

test("non-429 errors and single credentials are left alone", async () => {
  const single = fakeContext(["a"], "a")
  await plugin.setup(single.ctx)
  await sendRequest(single.hooks, "s1")
  assert.deepEqual((await failWith429(single.hooks, "s1")).decision, { retry: false })

  const multi = fakeContext(["a", "b"], "a")
  await plugin.setup(multi.ctx)
  await sendRequest(multi.hooks, "s1")
  const event: any = { sessionID: "s1", model: { providerID: "anthropic" }, error: { status: 500 }, decision: { retry: false } }
  await multi.hooks.get("retry")!(event)
  assert.deepEqual(multi.activated, [])
})

test("account_status marks active and cooling credentials; account_switch activates by label", async () => {
  const { ctx, hooks, tools, activated } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  await sendRequest(hooks, "s1")
  await failWith429(hooks, "s1")

  const status = (await tools.get("account_status")!({})).content
  assert.match(status, /^\*\*anthropic\*\*\n\n- A \(`a`\) · rate-limited, \d+s left\n- B \(`b`\) · active$/)

  await tools.get("account_switch")!({ account: "A" })
  assert.deepEqual(activated, ["b", "a"])
})

test("account_switch tool lists the available accounts when nothing matches", async () => {
  const { ctx, tools } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  assert.match((await tools.get("account_switch")!({ account: "zzz" })).content, /Available: anthropic: A \(current\), anthropic: B/)
})

test("/account_status relays the status", async () => {
  const { ctx, commands, synthetic } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  await commands.get("account_status")!({ sessionID: "s1", prompt: { text: "" } })
  assert.match(synthetic[0], /- A \(`a`\) · active/)
})

test("/account_switch matches id, label or a unique substring without asking", async () => {
  const { ctx, commands, activated, forms } = fakeContext(["alpha", "beta"], "alpha")
  await plugin.setup(ctx)
  await commands.get("account_switch")!({ sessionID: "s1", prompt: { text: " BETA " } })
  assert.deepEqual(activated, ["beta"])
  assert.equal(forms.length, 0)
})

test("/account_switch without argument asks which account and activates the answer", async () => {
  const { ctx, commands, activated, forms, answerWith, synthetic } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  answerWith("1")
  await commands.get("account_switch")!({ sessionID: "s1", prompt: { text: "" } })
  assert.equal(forms.length, 1)
  assert.deepEqual(forms[0].fields[0].options.map((o: any) => o.label), ["anthropic: A (current)", "anthropic: B"])
  assert.deepEqual(activated, ["b"])
  assert.match(synthetic[0], /Switched anthropic to B/)
})

test("/account_switch with an unknown name offers the available accounts", async () => {
  const { ctx, commands, activated, forms, answerWith } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  answerWith("0")
  await commands.get("account_switch")!({ sessionID: "s1", prompt: { text: "zzz" } })
  assert.match(forms[0].title, /No account "zzz"/)
  assert.equal(forms[0].fields[0].options.length, 2)
  assert.deepEqual(activated, ["a"])
})

test("a cancelled form changes nothing", async () => {
  const { ctx, commands, activated, synthetic } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  await commands.get("account_switch")!({ sessionID: "s1", prompt: { text: "" } })
  assert.deepEqual(activated, [])
  assert.match(synthetic[0], /No account selected/)
})

test("claude-agent folders show up as accounts and are automatic by default", async () => {
  const { ctx, tools, configDirAfterTransform } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)
  const status = (await tools.get("account_status")!({})).content
  assert.match(status, /^\*\*claude-agent\*\* · automatic, rotates on a usage limit\n\n\| Account \|\n\| --- \|\n\| private \|\n\| work \|\n\n/)
  assert.deepEqual(configDirAfterTransform(), [PRIVATE, WORK])
})

test("switching to a folder pins configDir to it; auto restores rotation", async () => {
  const { ctx, tools, store, configDirAfterTransform } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)

  assert.equal((await tools.get("account_switch")!({ account: "work" })).content, "claude-agent pinned to work.")
  assert.equal(store.get("pin"), WORK)
  assert.deepEqual(configDirAfterTransform(), [WORK])
  assert.match((await tools.get("account_status")!({})).content, /pinned to \*\*work\*\*\n\n\| Account \|\n\| --- \|\n\| private \|\n\| \*\*work\*\* \(pinned\) \|\n/)

  assert.equal((await tools.get("account_switch")!({ account: "auto" })).content, "claude-agent set to automatic rotation.")
  assert.equal(store.has("pin"), false)
  assert.deepEqual(configDirAfterTransform(), [PRIVATE, WORK])
})

test("a stored pin is applied on load and ignored once its folder is gone from the config", async () => {
  const pinned = fakeContext([], "", [PRIVATE, WORK])
  pinned.store.set("pin", PRIVATE)
  await plugin.setup(pinned.ctx)
  assert.deepEqual(pinned.configDirAfterTransform(), [PRIVATE])

  const stale = fakeContext([], "", [WORK])
  stale.store.set("pin", PRIVATE)
  await plugin.setup(stale.ctx)
  assert.deepEqual(stale.configDirAfterTransform(), [WORK])
})

test("the selection form marks the current claude-agent choice", async () => {
  const { ctx, commands, forms, answerWith } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)
  await commands.get("account_switch")!({ sessionID: "s1", prompt: { text: "work" } })
  answerWith("0")
  await commands.get("account_switch")!({ sessionID: "s1", prompt: { text: "" } })
  assert.deepEqual(forms[0].fields[0].options.map((o: any) => o.label), [
    "claude-agent: automatic (rotate on limit)",
    "claude-agent: private",
    "claude-agent: work (current)",
  ])
})

test("claude-agent is re-added enabled and unbound so it works without a saved connection", async () => {
  const { ctx, providerAfterTransform } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)
  const added = providerAfterTransform([{ id: "sonnet" }])
  assert.equal(added.info.activation, "enabled")
  assert.equal(added.sourceConnection, undefined)
  assert.deepEqual(added.models, [{ id: "sonnet" }])
})

test("the last claude-agent model list is replayed once the connection is gone", async () => {
  const store = new Map<string, unknown>()
  const connected = fakeContext([], "", [PRIVATE, WORK], store)
  await plugin.setup(connected.ctx)
  connected.providerAfterTransform([{ id: "sonnet" }, { id: "haiku" }])

  const disconnected = fakeContext([], "", [PRIVATE, WORK], store)
  await plugin.setup(disconnected.ctx)
  assert.deepEqual(disconnected.providerAfterTransform().models, [{ id: "sonnet" }, { id: "haiku" }])
})

test("account_status shows each claude-agent account's usage and does not ask for it again right away", async () => {
  const { ctx, tools } = fakeContext([], "", [login("max"), login("team")])
  await plugin.setup(ctx)
  usageRequests.length = 0

  const status = (await tools.get("account_status")!({})).content
  assert.match(
    status,
    /\n\n\| Account \| 5h \| 7d \| 7d Opus \|\n\| --- \| --- \| --- \| --- \|\n\| max \| 44% · resets in 53m \| 51% · resets in 4d 16h \| 4% · resets in 4d 16h \|\n\| team \| 44% /,
  )
  await tools.get("account_status")!({})
  assert.equal(usageRequests.length, 2)
})

test("an account whose usage cannot be read says why, and is not asked again right away", async () => {
  const { ctx, tools, rpc } = fakeContext([], "", [login("denied"), "~/.claude-nobody"])
  await plugin.setup(ctx)
  usageRequests.length = 0
  usageStatus = 401
  const status = (await tools.get("account_status")!({})).content
  const { accounts } = await rpc.usage({})
  usageStatus = 200

  assert.match(
    status,
    /\| denied \|\n\| nobody \|\n\n- ⚠️ \*\*denied\*\*: usage not updated – Anthropic answered with status 401\n- ⚠️ \*\*nobody\*\*: usage not updated – no Claude subscription login found in the folder$/,
  )
  assert.deepEqual(accounts.map((account: any) => account.error), [
    "Anthropic answered with status 401",
    "no Claude subscription login found in the folder",
  ])
  assert.equal(usageRequests.length, 1)
})

test("an expired login is not used; the last known usage stays, with windows past their reset emptied", async () => {
  const idle = login("idle", Date.now() - 1)
  const known = {
    fetchedAt: Date.now() - 3 * HOUR,
    limits: [
      { label: "5h", percent: 80, resetsAt: Date.now() - MINUTE },
      { label: "7d", percent: 97, resetsAt: Date.now() + 16 * HOUR },
    ],
  }
  const { ctx, tools } = fakeContext([], "", [idle, login("fresh")], new Map([[`usage:${idle}`, known]]))
  await plugin.setup(ctx)
  usageRequests.length = 0

  const status = (await tools.get("account_status")!({})).content
  // The fresh account has a limit the idle one's stored usage lacks.
  assert.match(status, /\n\| idle · 3h ago \| 0% \| 97% · resets in 16h \| – \|\n\| fresh \| 44% /)
  assert.match(status, /\n\n- ⚠️ \*\*idle\*\*: usage not updated – login token expired, Claude Code renews it when the account is next used$/)
  assert.equal(usageRequests.length, 1)
})

test("the default folder's Keychain entry carries no folder hash", () => {
  assert.equal(keychainService(join(HOME, ".claude")), "Claude Code-credentials")
  assert.match(keychainService(join(HOME, ".claude-work")), /^Claude Code-credentials-[0-9a-f]{8}$/)
})

test("the usage RPC lists the accounts with their limits, and its switch pins one", async () => {
  const [one, two] = [login("one"), login("two")]
  const { ctx, rpc, configDirAfterTransform } = fakeContext([], "", [one, two])
  await plugin.setup(ctx)

  assert.deepEqual(await rpc.switch({ account: two }), { message: "claude-agent pinned to two." })
  assert.deepEqual(configDirAfterTransform(), [two])
  const { accounts } = await rpc.usage({})
  assert.deepEqual(
    accounts.map((account: any) => [account.name, account.pinned, account.limits.map((l: any) => `${l.label} ${l.percent}`)]),
    [
      ["one", false, ["5h 44", "7d 51", "7d Opus 4"]],
      ["two", true, ["5h 44", "7d 51", "7d Opus 4"]],
    ],
  )
})

test("chats asking at the same moment share one usage request per account", async () => {
  const { ctx, rpc } = fakeContext([], "", [login("alpha"), login("beta")])
  await plugin.setup(ctx)
  usageRequests.length = 0

  await Promise.all([rpc.usage({}), rpc.usage({}), rpc.usage({})])
  assert.equal(usageRequests.length, 2)
})

// The names of the accounts the plugin says a chat uses.
const chatAccounts = async (rpc: Record<string, (input: any) => Promise<any>>, sessionID?: string) =>
  (await rpc.usage({ sessionID })).accounts.filter((account: any) => account.chat).map((account: any) => account.name)

test("without OpenCode's record no account is claimed for a chat", async () => {
  const { ctx, rpc } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)
  assert.deepEqual(await chatAccounts(rpc, "s1"), [])
})

test("a chat uses the account OpenCode recorded for it, else its fork source's, else the one that worked last", async (t) => {
  record({ "accounts/s1": ".claude-opencode-work", "last-account": ".claude-opencode-private" })
  t.after(() => rmSync(DATABASE))
  const { ctx, rpc } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)

  assert.deepEqual(await chatAccounts(rpc, "s1"), ["work"])
  assert.deepEqual(await chatAccounts(rpc, "fork:s1"), ["work"])
  assert.deepEqual(await chatAccounts(rpc, "s2"), ["private"])
  assert.deepEqual(await chatAccounts(rpc), ["private"])
})

test("a recorded account that is no longer configured leaves the chat on the first one, as OpenCode does", async (t) => {
  record({ "accounts/s1": ".claude-opencode-gone" })
  t.after(() => rmSync(DATABASE))
  const { ctx, rpc } = fakeContext([], "", [WORK, PRIVATE])
  await plugin.setup(ctx)
  assert.deepEqual(await chatAccounts(rpc, "s1"), ["work"])
})

test("account_status names the account the asking chat uses", async (t) => {
  record({ "accounts/s1": ".claude-opencode-work", "last-account": ".claude-opencode-private" })
  t.after(() => rmSync(DATABASE))
  const { ctx, tools } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)
  const status = (await tools.get("account_status")!({})).content
  assert.match(status, /^\*\*claude-agent\*\* · automatic, rotates on a usage limit · this chat uses \*\*work\*\*\n\n\| Account \|/)
})

test("a pinned account is the one every chat uses, whatever it used before", async (t) => {
  record({ "accounts/s1": ".claude-opencode-work", "last-account": ".claude-opencode-work" })
  t.after(() => rmSync(DATABASE))
  const { ctx, tools, rpc } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)
  await tools.get("account_switch")!({ account: "private" })

  assert.deepEqual(await chatAccounts(rpc, "s1"), ["private"])
  assert.match((await tools.get("account_status")!({})).content, /^\*\*claude-agent\*\* · pinned to \*\*private\*\*\n\n/)
})

const addAccount = (commands: Map<string, (input: any) => Promise<void>>, name: string) =>
  commands.get("account_add")!({ sessionID: "s1", prompt: { text: name } })

test("/account_add signs a new folder in through Claude Code and puts it into the rotation", async () => {
  const { ctx, commands, synthetic, tools, configDirAfterTransform } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)
  await addAccount(commands, " client ")

  assert.match(synthetic[0], /Added claude-agent account client/)
  assert.equal(existsSync(join(HOME, ".claude-opencode-client", ".credentials.json")), true)
  assert.deepEqual(configDirAfterTransform(), [PRIVATE, WORK, "~/.claude-opencode-client"])
  assert.match((await tools.get("account_status")!({})).content, /\n\| client \| 44% /)
})

test("an added account survives a restart, and is gone once its folder is deleted", async () => {
  const store = new Map<string, unknown>()
  const first = fakeContext([], "", [PRIVATE, WORK], store)
  await plugin.setup(first.ctx)
  await addAccount(first.commands, "kept")

  const restarted = fakeContext([], "", [PRIVATE, WORK], store)
  await plugin.setup(restarted.ctx)
  assert.deepEqual(restarted.configDirAfterTransform(), [PRIVATE, WORK, "~/.claude-opencode-kept"])

  rmSync(join(HOME, ".claude-opencode-kept"), { recursive: true })
  assert.doesNotMatch((await restarted.tools.get("account_status")!({})).content, /kept/)
  assert.deepEqual(restarted.configDirAfterTransform(), [PRIVATE, WORK])
})

test("the first added account joins Claude Code's own folder when no configDir is set", async () => {
  const { ctx, commands, configDirAfterTransform } = fakeContext([], "", [])
  await plugin.setup(ctx)
  await addAccount(commands, "second")
  assert.deepEqual(configDirAfterTransform(), ["~/.claude", "~/.claude-opencode-second"])
})

test("/account_add says why a sign-in failed and adds nothing", async () => {
  const { ctx, commands, synthetic, store, configDirAfterTransform } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)
  await addAccount(commands, "refused")

  assert.match(synthetic[0], /refused was not added: Login failed: access denied/)
  assert.equal(store.has("folders"), false)
  assert.deepEqual(configDirAfterTransform(), [PRIVATE, WORK])
})

test("/account_add takes no name that leaves the account folders, and none that is taken", async () => {
  const { ctx, commands, synthetic, store } = fakeContext([], "", [PRIVATE, WORK])
  await plugin.setup(ctx)

  await addAccount(commands, "../escaped")
  assert.equal(existsSync(join(HOME, "escaped")), false)
  await addAccount(commands, "work")
  assert.match(synthetic[1], /work already exists/)
  await addAccount(commands, "")
  assert.equal(synthetic.length, 3)
  assert.equal(store.has("folders"), false)
})

test("an account added in one project folder joins the rotation of the others, and their additions add up", async () => {
  // OpenCode runs one copy of the plugin per project folder, all on the same storage.
  const store = new Map<string, unknown>()
  const here = fakeContext([], "", [PRIVATE, WORK], store)
  const there = fakeContext([], "", [PRIVATE, WORK], store)
  await plugin.setup(here.ctx)
  await plugin.setup(there.ctx)

  await addAccount(here.commands, "one-more")
  await there.rpc.usage({})
  assert.deepEqual(there.configDirAfterTransform(), [PRIVATE, WORK, "~/.claude-opencode-one-more"])
  assert.equal(there.modelReloads.count, 1)

  await addAccount(there.commands, "and-another")
  assert.deepEqual(store.get("folders"), ["~/.claude-opencode-one-more", "~/.claude-opencode-and-another"])
})

test("usage is asked for again only once the last answer is five minutes old", async () => {
  const [recent, old] = [login("recent"), login("old")]
  const known = (minutes: number) => ({ fetchedAt: Date.now() - minutes * MINUTE, limits: [{ label: "5h", percent: 80 }] })
  const store = new Map<string, unknown>([
    [`usage:${recent}`, known(4)],
    [`usage:${old}`, known(6)],
  ])
  const { ctx, rpc } = fakeContext([], "", [recent, old], store)
  await plugin.setup(ctx)
  usageRequests.length = 0

  const { accounts } = await rpc.usage({})
  assert.equal(usageRequests.length, 1)
  assert.deepEqual(accounts.map((account: any) => account.limits[0].percent), [80, 44])
})

test("a refusal holds back every project folder's copy of the plugin for as long as Anthropic asks", async (t) => {
  const folder = login("limited")
  const store = new Map<string, unknown>()
  const here = fakeContext([], "", [folder], store)
  const there = fakeContext([], "", [folder], store)
  await plugin.setup(here.ctx)
  await plugin.setup(there.ctx)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  refuse(t, "600")
  usageRequests.length = 0

  await here.rpc.usage({})
  const { accounts } = await there.rpc.usage({})
  assert.equal(usageRequests.length, 1)
  assert.equal(accounts[0].error, "Anthropic answered with status 429")

  t.mock.timers.tick(9 * MINUTE)
  await here.rpc.usage({})
  assert.equal(usageRequests.length, 1)

  t.mock.timers.tick(2 * MINUTE)
  await there.rpc.usage({})
  assert.equal(usageRequests.length, 2)
})

test("a refusal that names no wait, as Anthropic's often do, is left alone for five minutes", async (t) => {
  const { ctx, rpc } = fakeContext([], "", [login("throttled")])
  await plugin.setup(ctx)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  refuse(t, "0")
  usageRequests.length = 0

  await rpc.usage({})
  t.mock.timers.tick(4 * MINUTE)
  await rpc.usage({})
  assert.equal(usageRequests.length, 1)

  t.mock.timers.tick(2 * MINUTE)
  await rpc.usage({})
  assert.equal(usageRequests.length, 2)
})

test("a folder that is signed in after the fact shows its usage a minute later", async (t) => {
  const { ctx, rpc } = fakeContext([], "", ["~/.claude-latecomer"])
  await plugin.setup(ctx)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  assert.equal((await rpc.usage({})).accounts[0].error, "no Claude subscription login found in the folder")

  login("latecomer")
  t.mock.timers.tick(MINUTE)
  assert.deepEqual((await rpc.usage({})).accounts[0].limits.map((limit: any) => limit.percent), [44, 51, 4])
})

// [provider, id, name, active, limits] of each account the usage RPC lists.
const listed = async (rpc: Record<string, (input: any) => Promise<any>>) =>
  (await rpc.usage({})).accounts.map((account: any) => [
    account.provider,
    account.id,
    account.name,
    account.active,
    account.limits.map((limit: any) => `${limit.label} ${limit.percent}`),
  ])

test("a ChatGPT sign-in is listed after the Claude accounts with its plan usage", async () => {
  const { ctx, rpc } = fakeContext([], "", [login("work")], new Map(), [chatgpt("cred_a", { email: "marc@example.com", label: "OpenAI" })])
  await plugin.setup(ctx)

  assert.deepEqual(await listed(rpc), [
    ["claude-agent", "~/.claude-work", "work", false, ["5h 44", "7d 51", "7d Opus 4"]],
    ["openai", "cred_a", "marc", true, ["5h 12", "7d 31"]],
  ])
})

test("the usage request carries the login's token and ChatGPT account id", async () => {
  const account = chatgpt("cred_a")
  const { ctx, rpc } = fakeContext([], "", [], new Map(), [account])
  await plugin.setup(ctx)
  codexRequests.length = 0

  await rpc.usage({})
  assert.equal(codexRequests.length, 1)
  assert.equal(codexRequests[0].url, "https://chatgpt.com/backend-api/wham/usage")
  assert.equal(codexRequests[0].headers.get("authorization"), `Bearer ${account.value.access}`)
  assert.equal(codexRequests[0].headers.get("chatgpt-account-id"), "acc-cred_a")
})

test("an API key and other OAuth logins of openai get no usage; an expired ChatGPT login is not used", async () => {
  const key: OpenAILogin = {
    connection: { type: "credential", id: "cred_k", label: "KEY", method: "key" },
    value: { type: "key", key: "sk" },
  }
  const openai = [key, chatgpt("cred_o", { method: "other" }), chatgpt("cred_x", { expires: Date.now() - 1 })]
  const { ctx, rpc } = fakeContext([], "", [], new Map(), openai)
  await plugin.setup(ctx)
  codexRequests.length = 0

  const { accounts } = await rpc.usage({})
  assert.deepEqual(
    accounts.map((account: any) => [account.id, account.error, account.limits]),
    [["cred_x", "login token expired, OpenCode renews it when the account is next used", []]],
  )
  assert.equal(codexRequests.length, 0)
})

test("Codex windows are labelled by their length; a missing window is left out and figures over 100 are capped", async (t) => {
  answerCodex(t, 200, () => ({ rate_limit: { primary_window: codexWindow(140, 604800, 50 * HOUR), secondary_window: null } }))
  const { ctx, rpc } = fakeContext([], "", [], new Map(), [chatgpt("cred_a")])
  await plugin.setup(ctx)

  assert.deepEqual(await listed(rpc), [["openai", "cred_a", "CRED_A", true, ["7d 100"]]])
  const { windowLabel } = await import("./chatgpt.js")
  assert.equal(windowLabel(10800), "3h")
  assert.equal(windowLabel(86400 * 30), "30d")
})

test("a ChatGPT refusal says why and is not asked again within five minutes", async (t) => {
  answerCodex(t, 401)
  const { ctx, rpc } = fakeContext([], "", [], new Map(), [chatgpt("cred_a")])
  await plugin.setup(ctx)
  codexRequests.length = 0

  await rpc.usage({})
  const { accounts } = await rpc.usage({})
  assert.equal(accounts[0].error, "OpenAI answered with status 401")
  assert.equal(codexRequests.length, 1)
})

test("a login that cannot be read is listed with a reason without hiding the others", async () => {
  const openai = [
    chatgpt("cred_u", { unreadable: true }),
    chatgpt("cred_1", { email: "marc@a.com", label: "OpenAI" }),
    chatgpt("cred_2", { email: "marc@b.com", label: "OpenAI" }),
  ]
  const { ctx, rpc } = fakeContext([], "", [login("solo")], new Map(), openai)
  await plugin.setup(ctx)

  const { accounts } = await rpc.usage({})
  assert.deepEqual(accounts.map((account: any) => account.id), ["~/.claude-solo", "cred_u", "cred_1", "cred_2"])
  assert.deepEqual(accounts.map((account: any) => account.name), ["solo", "CRED_U", "marc", "marc"])
  assert.equal(accounts[1].error, "the login could not be read, connect it again with /connect")
})

test("account_status adds a usage table under openai", async () => {
  const { ctx, tools } = fakeContext([], "", [], new Map(), [chatgpt("cred_a", { email: "marc@example.com", label: "OpenAI" })])
  await plugin.setup(ctx)

  const status = (await tools.get("account_status")!({})).content
  assert.match(
    status,
    /\*\*openai\*\*\n\n- OpenAI \(`cred_a`\) · active\n\n\| Account \| 5h \| 7d \|\n\| --- \| --- \| --- \|\n\| \*\*marc\*\* \(active\) \| 12% · resets in 1h \| 31% · resets in 3d 2h \|/,
  )
})

test("the usage RPC's switch activates a Codex account by id", async () => {
  const { ctx, rpc, activated } = fakeContext([], "", [], new Map(), [chatgpt("cred_a"), chatgpt("cred_b")])
  await plugin.setup(ctx)

  assert.deepEqual(await rpc.switch({ account: "cred_b" }), { message: "Switched openai to CRED_B." })
  assert.deepEqual(activated, ["cred_b"])
  const { accounts } = await rpc.usage({})
  assert.deepEqual(accounts.map((account: any) => [account.id, account.active]), [["cred_b", true], ["cred_a", false]])
})

// A "Sign in with ChatGPT" login: its token only works for api.openai.com and carries no email, its metadata does.
const shared = (id: string) =>
  chatgpt(id, { label: "OpenAI", method: "chatgpt-token-sharing", metadata: { clientID: "client", scopes: [], email: "marc@example.com" } })

test("a Sign in with ChatGPT login is named by its email, points to ChatGPT's usage page and is not asked", async () => {
  const { ctx, rpc } = fakeContext([], "", [], new Map(), [shared("cred_s")])
  await plugin.setup(ctx)
  codexRequests.length = 0

  const { accounts } = await rpc.usage({})
  assert.deepEqual(
    accounts.map((account: any) => [account.id, account.name, account.active, account.limits, account.error, account.usageURL]),
    [["cred_s", "marc", true, [], undefined, "https://chatgpt.com/settings/usage"]],
  )
  assert.equal(codexRequests.length, 0)
})

test("account_status points a Sign in with ChatGPT login to ChatGPT's usage page", async () => {
  const { ctx, tools } = fakeContext([], "", [], new Map(), [shared("cred_s")])
  await plugin.setup(ctx)

  const status = (await tools.get("account_status")!({})).content
  assert.match(status, /\| \*\*marc\*\* \(active\) \|\n\n- \*\*marc\*\*: usage only at https:\/\/chatgpt\.com\/settings\/usage$/)
})

test("a login renamed in OpenCode keeps the name it was given", async () => {
  const openai = [chatgpt("cred_r", { email: "x7relay@example.com", label: "Sandra" }), shared("cred_s")]
  const { ctx, rpc } = fakeContext([], "", [], new Map(), openai)
  await plugin.setup(ctx)

  assert.deepEqual((await rpc.usage({})).accounts.map((account: any) => account.name), ["Sandra", "marc"])
})

test("the usage RPC sends no field without a value, as OpenCode refuses those against its schema", async () => {
  const { ctx, rpc } = fakeContext([], "", [login("full")], new Map(), [chatgpt("cred_a"), shared("cred_s")])
  await plugin.setup(ctx)

  for (const account of (await rpc.usage({})).accounts) {
    for (const [key, value] of Object.entries(account)) assert.notEqual(value, undefined, `${account.id}.${key}`)
  }
})

test("a known Codex login is read again only when its usage is due", async (t) => {
  const { ctx, rpc, resolved } = fakeContext([], "", [], new Map(), [chatgpt("cred_a")])
  await plugin.setup(ctx)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })

  await rpc.usage({})
  await rpc.usage({})
  t.mock.timers.tick(4 * MINUTE)
  await rpc.usage({})
  assert.deepEqual(resolved, ["cred_a"])

  t.mock.timers.tick(2 * MINUTE)
  await rpc.usage({})
  assert.deepEqual(resolved, ["cred_a", "cred_a"])
})

test("a Sign in with ChatGPT login is read once", async () => {
  const { ctx, rpc, resolved } = fakeContext([], "", [], new Map(), [shared("cred_s")])
  await plugin.setup(ctx)

  await rpc.usage({})
  await rpc.usage({})
  assert.deepEqual(resolved, ["cred_s"])
})

test("a login OpenAI refused stays listed and says to connect it again", async () => {
  const refused = chatgpt("cred_r", { expires: 0, metadata: { accountID: "acc-cred_r", rejected: true } })
  refused.value.access = ""
  const { ctx, rpc } = fakeContext([], "", [], new Map(), [refused])
  await plugin.setup(ctx)
  codexRequests.length = 0

  const { accounts } = await rpc.usage({})
  assert.deepEqual(accounts.map((account: any) => [account.id, account.error]), [["cred_r", "OpenAI refused the login, connect it again with /connect"]])
  assert.equal(codexRequests.length, 0)
})

test("Claude usage still shows when the openai logins cannot be listed", async () => {
  const { ctx, rpc } = fakeContext([], "", [login("steady")], new Map(), [chatgpt("cred_a")])
  ctx.integration.list = async () => {
    throw new Error("integrations unavailable")
  }
  await plugin.setup(ctx)

  assert.deepEqual((await rpc.usage({})).accounts.map((account: any) => account.name), ["steady"])
})

test("a login connected or renamed while the plugin runs shows up on the next refresh", async () => {
  const openai: OpenAILogin[] = []
  const { ctx, rpc } = fakeContext([], "", [login("early")], new Map(), openai)
  await plugin.setup(ctx)
  const shown = async () => (await rpc.usage({})).accounts.map((account: any) => [account.name, account.limits.length])
  assert.deepEqual(await shown(), [["early", 3]])

  const late = chatgpt("cred_late", { email: "late@example.com", label: "OpenAI" })
  openai.push(late)
  assert.deepEqual(await shown(), [["early", 3], ["late", 2]])

  late.connection.label = "Late"
  assert.deepEqual(await shown(), [["early", 3], ["Late", 2]])
})

// Usage as the plugin stored it a moment ago, so it is not asked again.
const stored = (...limits: { label: string; percent: number; resetsAt?: number }[]) => ({ fetchedAt: Date.now(), limits })

test("a Claude account at its 7d limit cannot be pinned", async () => {
  const [full, free] = [login("spent"), login("spare")]
  const store = new Map<string, unknown>([[`usage:${full}`, stored({ label: "5h", percent: 20 }, { label: "7d", percent: 100, resetsAt: Date.now() + 14 * HOUR })]])
  const { ctx, rpc, configDirAfterTransform } = fakeContext([], "", [full, free], store)
  await plugin.setup(ctx)

  assert.deepEqual(await rpc.switch({ account: full }), { message: "spent has reached its 7d limit (resets in 14h), not switched." })
  assert.deepEqual(configDirAfterTransform(), [full, free])
})

test("an OpenAI login at its 5h limit cannot be activated", async () => {
  const store = new Map<string, unknown>([["usage:cred_b", stored({ label: "5h", percent: 100, resetsAt: Date.now() + HOUR })]])
  const { ctx, rpc, activated } = fakeContext([], "", [], store, [chatgpt("cred_a"), chatgpt("cred_b")])
  await plugin.setup(ctx)

  assert.deepEqual(await rpc.switch({ account: "cred_b" }), { message: "CRED_B has reached its 5h limit (resets in 1h), not switched." })
  assert.deepEqual(activated, [])
})

test("a full model-only limit does not block switching", async () => {
  const [busy, other] = [login("fabled"), login("plain")]
  const store = new Map<string, unknown>([[`usage:${busy}`, stored({ label: "7d", percent: 40 }, { label: "7d Fable", percent: 100 })]])
  const { ctx, rpc, configDirAfterTransform } = fakeContext([], "", [busy, other], store)
  await plugin.setup(ctx)

  assert.deepEqual(await rpc.switch({ account: busy }), { message: "claude-agent pinned to fabled." })
  assert.deepEqual(configDirAfterTransform(), [busy])
})

test("a limit past its reset no longer blocks switching", async () => {
  const [rested, other] = [login("rested"), login("fresh2")]
  const store = new Map<string, unknown>([[`usage:${rested}`, stored({ label: "5h", percent: 100, resetsAt: Date.now() - MINUTE })]])
  const { ctx, rpc } = fakeContext([], "", [rested, other], store)
  await plugin.setup(ctx)

  assert.deepEqual(await rpc.switch({ account: rested }), { message: "claude-agent pinned to rested." })
})
