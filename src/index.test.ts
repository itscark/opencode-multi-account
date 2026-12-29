import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin from "./index.js"
import { keychainService } from "./usage.js"

type Handler = (event: any) => Promise<void> | void

const PRIVATE = "~/.claude-opencode-private"
const WORK = "~/.claude-opencode-work"

// The plugin reads Claude Code logins from the account folders: an empty home keeps real ones out of the tests.
const HOME = mkdtempSync(join(tmpdir(), "multi-account-"))
process.env.HOME = HOME
delete process.env.CLAUDE_CONFIG_DIR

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
const limit = (group: string, percent: number, resetsIn: number, model?: string) => ({
  kind: model ? `${group}_scoped` : group,
  group,
  percent,
  resets_at: new Date(Date.now() + resetsIn).toISOString(),
  scope: model ? { model: { display_name: model } } : null,
})
globalThis.fetch = (async (url: string) => {
  usageRequests.push(url)
  const limits = [limit("session", 44, 53 * MINUTE), limit("weekly", 51, 112 * HOUR), limit("weekly", 4, 112 * HOUR, "Opus")]
  return new Response(JSON.stringify({ limits }), { status: usageStatus })
}) as typeof fetch

function fakeContext(
  credentialIDs: string[],
  activeID: string,
  folders: string[] = [],
  store = new Map<string, unknown>(),
) {
  let active = activeID
  const hooks = new Map<string, Handler>()
  const tools = new Map<string, (input: unknown) => Promise<{ content: string }>>()
  const activated: string[] = []
  const commands = new Map<string, (input: any) => Promise<void>>()
  const rpc: Record<string, (input: any) => Promise<any>> = {}
  const synthetic: string[] = []
  const forms: any[] = []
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
      reload: async () => {},
    },
    session: {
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
      get: async () => ({ data: { id: "anthropic", connections } }),
      list: async () => ({ data: [{ id: "anthropic", connections }] }),
      connection: { active: async () => ({ type: "credential", id: active }) },
    },
    credential: {
      activate: async ({ credentialID }: { credentialID: string }) => {
        activated.push(credentialID)
        active = credentialID
      },
    },
    tool: {
      transform: async (cb: (editor: any) => void) =>
        cb({ add: (tool: any) => void tools.set(tool.name, tool.execute) }),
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
    hooks,
    providerAfterTransform,
    tools,
    activated,
    commands,
    rpc,
    synthetic,
    forms,
    store,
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

test("account_status shows each claude-agent account's usage and asks for it at most once a minute", async () => {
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

test("an account whose usage cannot be read says why, and is not asked again within the minute", async () => {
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
