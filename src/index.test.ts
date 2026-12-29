import assert from "node:assert/strict"
import { test } from "node:test"
import plugin from "./index.js"

type Handler = (event: any) => Promise<void> | void

function fakeContext(credentialIDs: string[], activeID: string) {
  let active = activeID
  const hooks = new Map<string, Handler>()
  const tools = new Map<string, (input: unknown) => Promise<{ content: string }>>()
  const activated: string[] = []
  const commands = new Map<string, (input: any) => Promise<void>>()
  const synthetic: string[] = []
  const forms: any[] = []
  let formAnswer: string | undefined
  const connections = credentialIDs.map((id) => ({ type: "credential", id, label: id.toUpperCase(), method: "key" }))
  const ctx: any = {
    options: {},
    session: {
      hook: async (name: string, handler: Handler) => void hooks.set(name, handler),
      synthetic: async ({ text }: { text: string }) => void synthetic.push(text),
      form: {
        create: async (form: any) => (forms.push(form), { id: "f1" }),
        get: async () => ({
          state: formAnswer ? { status: "answered", answer: { credential: formAnswer } } : { status: "cancelled" },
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
  }
  return { ctx, hooks, tools, activated, commands, synthetic, forms, answerWith: (id?: string) => void (formAnswer = id) }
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
  assert.match(status, /a {2}A {2}\[rate-limited, \d+s left\]/)
  assert.match(status, /b {2}B {2}\[active\]/)

  await tools.get("account_switch")!({ credential: "A" })
  assert.deepEqual(activated, ["b", "a"])
  assert.match((await tools.get("account_switch")!({ credential: "zzz" })).content, /No credential/)
})

test("/account_status relays the status", async () => {
  const { ctx, commands, synthetic } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  await commands.get("account_status")!({ sessionID: "s1", prompt: { text: "" } })
  assert.match(synthetic[0], /a {2}A {2}\[active\]/)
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
  answerWith("b")
  await commands.get("account_switch")!({ sessionID: "s1", prompt: { text: "" } })
  assert.equal(forms.length, 1)
  assert.deepEqual(forms[0].fields[0].options.map((o: any) => o.value), ["a", "b"])
  assert.deepEqual(activated, ["b"])
  assert.match(synthetic[0], /Switched anthropic to B/)
})

test("/account_switch with an unknown name offers the available accounts", async () => {
  const { ctx, commands, activated, forms, answerWith } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  answerWith("a")
  await commands.get("account_switch")!({ sessionID: "s1", prompt: { text: "zzz" } })
  assert.match(forms[0].title, /No credential "zzz"/)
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

test("account_switch tool lists the available accounts when nothing matches", async () => {
  const { ctx, tools } = fakeContext(["a", "b"], "a")
  await plugin.setup(ctx)
  assert.match((await tools.get("account_switch")!({ credential: "zzz" })).content, /Available: anthropic: A, anthropic: B/)
})
