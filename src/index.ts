import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import type { Model } from "@opencode/schema/model"
import { existsSync } from "node:fs"
import { chatAccount } from "./chat.js"
import { CODEX_METHODS, emailName, fetchCodexUsage, SHARED_METHOD, USAGE_PAGE } from "./chatgpt.js"
import { absolute, fetchUsage, fullLimit, login, Refusal, settle, span, type Usage } from "./usage.js"

const DEFAULT_COOLDOWN_MS = 5 * 60_000
// Anthropic refuses the usage endpoint (429) when an account is asked more often than about every two minutes, and
// Claude Code asks it for the same account too.
const USAGE_TTL_MS = 5 * 60_000
const RECHECK_MS = 60_000
const CLAUDE_AGENT = "claude-agent"
const OPENAI = "openai"

// Called by the desktop pill in `gui/`, which names the RPC and its methods as plain strings.
const AccountRpc = Rpc.define({
  id: "multi-account",
  methods: {
    usage: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          accounts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                // The folder of a claude-agent account, the credential of an openai one.
                id: { type: "string" },
                provider: { type: "string" },
                name: { type: "string" },
                pinned: { type: "boolean" },
                chat: { type: "boolean" },
                active: { type: "boolean" },
                // Where the account's usage can be seen instead, when the plugin cannot read it.
                usageURL: { type: "string" },
                fetchedAt: { type: "number" },
                error: { type: "string" },
                limits: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { label: { type: "string" }, percent: { type: "number" }, resetsAt: { type: "number" } },
                    required: ["label", "percent"],
                  },
                },
              },
              required: ["id", "provider", "name", "pinned", "chat", "active", "limits"],
            },
          },
        },
        required: ["accounts"],
      },
    },
    switch: {
      input: {
        type: "object",
        properties: { account: { type: "string" } },
        required: ["account"],
        additionalProperties: false,
      },
      output: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
    },
  },
  events: {},
})

// "~/.claude-opencode-work" -> "work"
const folderName = (folder: string) => {
  const base = folder.split("/").pop() ?? folder
  return base.replace(/^\.claude-(opencode-)?/, "") || base
}

export default Plugin.define({
  id: "multi-account",
  async setup(ctx) {
    const cooldownMs = typeof ctx.options.cooldownMs === "number" ? ctx.options.cooldownMs : DEFAULT_COOLDOWN_MS
    const coolingUntil = new Map<string, number>()
    const usedBySession = new Map<string, string>()

    // claude-agent accounts are Claude Code login folders, not saved credentials: those in the provider's `configDir`
    // and those added with /account_add. Pinning narrows `configDir` to one folder; unpinned, OpenCode rotates between
    // all of them itself.
    const saved = await ctx.storage.get("pin")
    let pinned = typeof saved === "string" ? saved : undefined
    let configured = 0
    let folders: string[] = []
    let loaded = false

    const addedFolders = async () => {
      const stored = await ctx.storage.get("folders")
      return Array.isArray(stored) ? stored.map(String) : []
    }

    // Transforms only see raw overrides, not the merged provider settings, so the configured list comes from the API.
    const loadFolders = async () => {
      const value: unknown = (await ctx.provider.get({ providerID: CLAUDE_AGENT }).catch(() => undefined))?.data?.settings?.configDir
      const list = typeof value === "string" ? [value] : Array.isArray(value) ? value.map(String) : []
      // An added account is gone once its folder is deleted.
      const added = (await addedFolders()).filter((folder) => existsSync(absolute(folder)))
      // Without a `configDir` OpenCode uses Claude Code's own folder, which stays an account when others join it.
      const next = [...new Set([...(list.length === 0 && added.length > 0 ? ["~/.claude"] : list), ...added])]
      // Each project folder runs its own copy of the plugin on the same storage: an account added in another one
      // shows up here, and the models then need the new list.
      const changed = loaded && folders.join("\n") !== next.join("\n")
      configured = list.length
      folders = next
      loaded = true
      if (changed) await ctx.model.reload()
    }
    await loadFolders()

    // OpenCode lists claude-agent models only while a connection exists and ties them to it, but `configDir` is all
    // claude-agent needs. Re-add the provider unbound and keep the last model list seen for when the connection is gone.
    const savedModels = await ctx.storage.get("models")
    let models: Model.Info[] = Array.isArray(savedModels) ? (savedModels as unknown as Model.Info[]) : []

    await ctx.provider.transform((editor) => {
      const record = editor.get(CLAUDE_AGENT)
      if (!record) return
      if (record.models.size > 0) {
        const text = JSON.stringify([...record.models.values()])
        if (text !== JSON.stringify(models)) {
          models = JSON.parse(text)
          ctx.storage.set("models", models as never).catch((error) => console.error("multi-account: saving models failed", error))
        }
      }
      editor.add({ info: { ...record.provider, activation: "enabled" }, models })
    })

    await ctx.model.transform((editor) => {
      const configDir = pinned && folders.includes(pinned) ? [pinned] : folders.length > configured ? folders : undefined
      if (!configDir) return
      for (const model of editor.list(CLAUDE_AGENT)) {
        editor.update(CLAUDE_AGENT, model.id, (draft) => {
          draft.settings = { ...draft.settings, configDir }
        })
      }
    })

    const isCooling = (credentialID: string) => (coolingUntil.get(credentialID) ?? 0) > Date.now()

    const credentialsOf = async (integrationID: string) => {
      const { data } = await ctx.integration.get({ integrationID })
      return data.connections.flatMap((connection) => (connection.type === "credential" ? [connection] : []))
    }

    // Remember which credential each request went out with: by the time the retry hook runs,
    // a concurrent failure may already have switched the active one.
    await ctx.session.hook("http.request", async (event) => {
      const active = await ctx.integration.connection.active(event.model.providerID).catch(() => undefined)
      if (active?.type === "credential") usedBySession.set(event.sessionID, active.id)
    })

    await ctx.session.hook("retry", async (event) => {
      if (event.error.status !== 429) return
      try {
        const credentials = await credentialsOf(event.model.providerID)
        if (credentials.length < 2) return

        const failed = usedBySession.get(event.sessionID)
        if (failed) coolingUntil.set(failed, Date.now() + cooldownMs)

        const next = credentials.find((credential) => !isCooling(credential.id))
        if (!next) return
        const active = await ctx.integration.connection.active(event.model.providerID)
        if (active?.type !== "credential" || active.id !== next.id) {
          await ctx.credential.activate({ credentialID: next.id })
        }
        event.decision = { retry: true, delay: 0 }
      } catch (error) {
        console.error("multi-account: rotation failed", error)
      }
    })

    type Saved = { integrationID: string; id: string; label: string }

    const listCredentials = async (): Promise<Saved[]> => {
      const { data: integrations } = await ctx.integration.list()
      return integrations.flatMap((integration) =>
        integration.id === CLAUDE_AGENT
          ? []
          : integration.connections.flatMap((c) =>
              c.type === "credential" ? [{ integrationID: integration.id, id: c.id, label: c.label }] : [],
            ),
      )
    }

    const pin = async (folder?: string) => {
      pinned = folder
      if (folder) await ctx.storage.set("pin", folder)
      else await ctx.storage.remove("pin")
      await ctx.model.reload()
      return folder ? `claude-agent pinned to ${folderName(folder)}.` : "claude-agent set to automatic rotation."
    }

    const currentPin = async () => {
      await loadFolders()
      return pinned && folders.includes(pinned) ? pinned : undefined
    }

    type Failure = { at: number; until: number; reason: string }

    // The last answer and the last failure are kept in storage, which every project folder's copy of the plugin
    // shares: an account whose usage cannot be read still shows what is known of it, next to the reason why it is
    // not current, and a refusal holds all of them back.
    // `key` is a claude-agent folder or an openai credential id.
    const usageOf = async (key: string, load: () => Promise<Usage>) => {
      let usage = (await ctx.storage.get(`usage:${key}`)) as unknown as Usage | undefined
      let failure = (await ctx.storage.get(`failed:${key}`)) as unknown as Failure | undefined
      if (Date.now() >= Math.max((usage?.fetchedAt ?? 0) + USAGE_TTL_MS, failure?.until ?? 0)) {
        await load().then(
          (fresh) => ctx.storage.set(`usage:${key}`, (usage = fresh)),
          (error: unknown) => {
            // Only an answer from the provider counts against its limit: a missing login or network is soon looked at again.
            const wait = error instanceof Refusal ? Math.max(USAGE_TTL_MS, error.retryAfterMs) : RECHECK_MS
            failure = { at: Date.now(), until: Date.now() + wait, reason: error instanceof Error ? error.message : String(error) }
            return ctx.storage.set(`failed:${key}`, failure)
          },
        )
      }
      return {
        usage: usage && settle(usage),
        error: failure && failure.at > (usage?.fetchedAt ?? 0) ? failure.reason : undefined,
      }
    }

    // The folder an unpinned chat's next request starts on, which OpenCode decides per chat. Undefined when unknown.
    const chatFolder = async (sessionID?: string) => {
      if (folders.length < 2) return folders[0]
      const fork = sessionID ? (await ctx.session.get({ sessionID }).catch(() => undefined))?.fork?.sessionID : undefined
      const used = chatAccount(sessionID, fork)
      // A folder OpenCode does not find in the list makes it start on the first one.
      return used === undefined ? undefined : (folders.find((folder) => absolute(folder) === used) ?? folders[0])
    }

    const UNREADABLE = "the login could not be read, connect it again with /connect"
    // Method and email name of each openai login as last read. Reading a login can make OpenCode renew its token, so a
    // known one is read again only when its usage is due.
    const known = new Map<string, { methodID: string; email?: string }>()
    const read = async (connection: Extract<Parameters<typeof ctx.integration.connection.resolve>[0], { type: "credential" }>) => {
      const value = await ctx.integration.connection.resolve(connection).catch(() => undefined)
      if (value?.type !== "oauth") return undefined
      known.set(connection.id, { methodID: value.methodID, email: emailName(value) })
      return value
    }

    // ChatGPT sign-ins of the openai integration, the active one first.
    const codexAccounts = async (integrations: Awaited<ReturnType<typeof ctx.integration.list>>["data"]) => {
      const connections = integrations.find((integration) => integration.id === OPENAI)?.connections ?? []
      const active = await ctx.integration.connection.active(OPENAI).catch(() => undefined)
      const list = await Promise.all(
        connections.map(async (connection) => {
          if (connection.type !== "credential" || connection.method !== "oauth") return []
          // shortcut: a login that was never readable is tried again on every refresh; back it off if that ever shows up.
          const fresh = known.has(connection.id) ? undefined : await read(connection)
          const login = known.get(connection.id)
          if (login && !CODEX_METHODS.has(login.methodID) && login.methodID !== SHARED_METHOD) return []
          const account = {
            id: connection.id as string,
            provider: OPENAI,
            // OpenCode labels every new openai login "OpenAI": a label the user gave it wins over the email.
            name: connection.label !== "OpenAI" ? connection.label : (login?.email ?? connection.label),
            pinned: false,
            chat: false,
            active: active?.type === "credential" && active.id === connection.id,
          }
          if (!login) return [{ ...account, usage: undefined, error: UNREADABLE }]
          // A key without a value fails the RPC's output schema, so `usageURL` is left out rather than undefined.
          if (login.methodID === SHARED_METHOD) return [{ ...account, usage: undefined, error: undefined, usageURL: USAGE_PAGE }]
          const usage = await usageOf(connection.id, async () => {
            const value = fresh ?? (await read(connection))
            if (!value) throw new Error(UNREADABLE)
            if (value.metadata?.rejected === true) throw new Refusal("OpenAI refused the login, connect it again with /connect")
            return fetchCodexUsage(connection.id, value)
          })
          return [{ ...account, ...usage }]
        }),
      )
      return list.flat().sort((a, b) => Number(b.active) - Number(a.active))
    }

    // claude-agent accounts, then openai ones. `chat` marks the claude-agent account the given chat uses, or a new chat
    // when none is given.
    const accounts = async (sessionID?: string) => {
      const current = await currentPin()
      const chat = current ?? (await chatFolder(sessionID))
      const claude = await Promise.all(
        folders.map(async (folder) => ({
          id: folder,
          provider: CLAUDE_AGENT,
          name: folderName(folder),
          pinned: folder === current,
          chat: folder === chat,
          active: false,
          ...(await usageOf(folder, () => fetchUsage(folder))),
        })),
      )
      // The Claude figures do not depend on the openai logins, so a failure there leaves them standing.
      const integrations = await ctx.integration.list().catch(() => ({ data: [] }))
      return [...claude, ...(await codexAccounts(integrations.data))]
    }

    type Account = Awaited<ReturnType<typeof accounts>>[number]

    // `mark` names what sets an account apart, such as "pinned". Accounts need not share their limits: a model's own
    // window only exists on some plans.
    const table = (list: Account[], mark: (account: Account) => string | undefined) => {
      const now = Date.now()
      const labels = [...new Set(list.flatMap((account) => account.usage?.limits.map((limit) => limit.label) ?? []))]
      const rows = list.map((account) => {
        const age = account.usage ? now - account.usage.fetchedAt : 0
        const flag = mark(account)
        return [
          (flag ? `**${account.name}** (${flag})` : account.name) + (age > 2 * USAGE_TTL_MS ? ` · ${span(age)} ago` : ""),
          ...labels.map((label) => {
            const limit = account.usage?.limits.find((candidate) => candidate.label === label)
            if (!limit) return "–"
            return `${Math.round(limit.percent)}%${limit.resetsAt ? ` · resets in ${span(limit.resetsAt - now)}` : ""}`
          }),
        ]
      })
      const head = ["Account", ...labels]
      const blocks = [[head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n")]
      const problems = list.flatMap((account) => (account.error ? [`- ⚠️ **${account.name}**: usage not updated – ${account.error}`] : []))
      if (problems.length > 0) blocks.push(problems.join("\n"))
      const elsewhere = list.flatMap((account) =>
        "usageURL" in account && account.usageURL ? [`- **${account.name}**: usage only at ${account.usageURL}`] : [],
      )
      if (elsewhere.length > 0) blocks.push(elsewhere.join("\n"))
      return blocks
    }

    // Markdown, because the chat renders the answer as such: plain line breaks would run together.
    const status = async (sessionID?: string) => {
      const blocks: string[] = []
      const list = await accounts(sessionID)
      const claude = list.filter((account) => account.provider === CLAUDE_AGENT)
      if (claude.length > 0) {
        const current = claude.find((account) => account.pinned)
        const chat = !current && claude.length > 1 ? claude.find((account) => account.chat) : undefined
        blocks.push(
          `**${CLAUDE_AGENT}** · ${current ? `pinned to **${current.name}**` : "automatic, rotates on a usage limit"}${chat ? ` · this chat uses **${chat.name}**` : ""}`,
          ...table(claude, (account) => (account.pinned ? "pinned" : undefined)),
        )
      }
      const { data: integrations } = await ctx.integration.list()
      for (const integration of integrations) {
        if (integration.id === CLAUDE_AGENT) continue
        const credentials = integration.connections.flatMap((c) => (c.type === "credential" ? [c] : []))
        if (credentials.length === 0) continue
        const active = await ctx.integration.connection.active(integration.id)
        const items = credentials.map((credential) => {
          const marks = [
            active?.type === "credential" && active.id === credential.id ? "active" : undefined,
            isCooling(credential.id)
              ? `rate-limited, ${Math.ceil(((coolingUntil.get(credential.id) ?? 0) - Date.now()) / 1000)}s left`
              : undefined,
          ].filter(Boolean)
          return `- ${credential.label} (\`${credential.id}\`)${marks.length ? ` · ${marks.join(", ")}` : ""}`
        })
        blocks.push(`**${integration.id}**`, items.join("\n"))
        const plans = list.filter((account) => account.provider === integration.id)
        if (plans.length > 0) blocks.push(...table(plans, (account) => (account.active ? "active" : undefined)))
      }
      return blocks.length ? blocks.join("\n\n") : "No accounts found."
    }

    type Choice = { label: string; names: string[]; apply: () => Promise<string> }

    // Switching to an account with a used-up window would break the chats that run on it, so it is refused.
    const unlessFull = async (id: string, action: () => Promise<string>) => {
      const account = (await accounts()).find((candidate) => candidate.id === id)
      const full = fullLimit(account?.usage)
      if (!account || !full) return action()
      return `${account.name} has reached its ${full.label} limit${full.resetsAt ? ` (resets in ${span(full.resetsAt - Date.now())})` : ""}, not switched.`
    }

    const choices = async (): Promise<Choice[]> => {
      const current = await currentPin()
      const mark = (isCurrent: boolean) => (isCurrent ? " (current)" : "")
      const list: Choice[] = []
      if (folders.length > 0) {
        list.push({ label: `${CLAUDE_AGENT}: automatic (rotate on limit)${mark(!current)}`, names: ["auto", "automatic"], apply: () => pin() })
        for (const folder of folders) {
          list.push({
            label: `${CLAUDE_AGENT}: ${folderName(folder)}${mark(folder === current)}`,
            names: [folderName(folder), folder],
            apply: () => unlessFull(folder, () => pin(folder)),
          })
        }
      }
      for (const credential of await listCredentials()) {
        const active = await ctx.integration.connection.active(credential.integrationID)
        list.push({
          label: `${credential.integrationID}: ${credential.label}${mark(active?.type === "credential" && active.id === credential.id)}`,
          names: [credential.id, credential.label],
          apply: () =>
            unlessFull(credential.id, async () => {
              await ctx.credential.activate({ credentialID: credential.id })
              coolingUntil.delete(credential.id)
              return `Switched ${credential.integrationID} to ${credential.label}.`
            }),
        })
      }
      return list
    }

    // Exact name first, then a unique case-insensitive substring ("work" -> "claude-agent: work").
    const find = (list: Choice[], wanted: string) => {
      const w = wanted.toLowerCase()
      const exact = list.filter((c) => c.names.some((n) => n.toLowerCase() === w))
      if (exact.length === 1) return exact[0]
      const part = list.filter((c) => c.names.some((n) => n.toLowerCase().includes(w)))
      return part.length === 1 ? part[0] : undefined
    }

    const switchTo = async (wanted: string) => {
      const list = await choices()
      const match = find(list, wanted)
      return match ? match.apply() : `No account "${wanted}". Available: ${list.map((c) => c.label).join(", ") || "none"}.`
    }

    const add = async (name: string) => {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
        return "Give the account a name of lowercase letters, digits and hyphens: /account_add work. It signs a Claude account in; other providers' accounts are added with /connect."
      }
      const folder = `~/.claude-opencode-${name}`
      await loadFolders()
      if (folders.some((known) => absolute(known) === absolute(folder))) return `Account ${name} already exists.`
      const problem = await login(folder).then(
        () => undefined,
        (error: Error) => error.message,
      )
      if (problem) return `${name} was not added: ${problem}`
      await ctx.storage.set("folders", [...new Set([...(await addedFolders()), folder])])
      await loadFolders()
      return `Added claude-agent account ${name}. It takes part in the rotation, and /account_switch ${name} pins it.`
    }

    // Shows a selection form in the session and waits up to two minutes for the answer.
    const ask = async (sessionID: string, title: string, list: Choice[]) => {
      const form = await ctx.session.form.create({
        sessionID,
        title,
        fields: [
          {
            key: "account",
            type: "string",
            title: "Account",
            required: true,
            custom: false,
            options: list.map((c, i) => ({ value: String(i), label: c.label })),
          },
        ],
      })
      for (let i = 0; i < 240; i++) {
        const { state } = await ctx.session.form.get({ sessionID, formID: form.id })
        if (state.status === "answered") return list[Number(state.answer.account)]
        if (state.status === "cancelled") return undefined
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      await ctx.session.form.cancel({ sessionID, formID: form.id }).catch(() => {})
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "account_status",
        description: "Show the claude-agent accounts (pinned or automatic) and the saved credentials of other providers.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, context) => ({ content: await status(context.sessionID) }),
      })

      editor.add({
        name: "account_switch",
        description:
          'Switch account. Takes "auto" for claude-agent rotation, a claude-agent folder name such as "work", or a saved credential id or label.',
        input: {
          type: "object",
          properties: { account: { type: "string", description: "auto, folder name, credential id or label" } },
          required: ["account"],
          additionalProperties: false,
        },
        execute: async (input) => ({ content: await switchTo((input as { account: string }).account) }),
      })
    })

    await ctx.rpc.register(AccountRpc, {
      usage: async (input) => ({
        accounts: (await accounts((input as { sessionID?: string }).sessionID)).map(({ usage, error, ...account }) => ({
          ...account,
          limits: usage?.limits ?? [],
          ...(usage ? { fetchedAt: usage.fetchedAt } : {}),
          ...(error ? { error } : {}),
        })),
      }),
      switch: async (input) => ({ message: await switchTo((input as { account: string }).account) }),
    })

    // synthetic input always starts the agent, so tell it to relay the text instead of treating it as a task.
    const say = (sessionID: string, label: string, text: string) =>
      ctx.session.synthetic({
        sessionID,
        description: label,
        text: `Reply with exactly the following text, no commentary:\n\n${text}`,
      })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "account_status",
        description: "Show which account is in use",
        execute: async ({ sessionID }) => {
          await say(sessionID, "/account_status", await status(sessionID))
        },
      })
      editor.add({
        name: "account_add",
        description: "Add a Claude account: /account_add <name> opens the browser to sign it in",
        execute: async ({ sessionID, prompt }) => {
          await say(sessionID, "/account_add", await add(prompt.text.trim()))
        },
      })
      editor.add({
        name: "account_switch",
        description: "Switch account: /account_switch <auto | folder name | credential>",
        execute: async ({ sessionID, prompt }) => {
          const wanted = prompt.text.trim()
          const list = await choices()
          if (list.length === 0) return void (await say(sessionID, "/account_switch", "No accounts to switch between."))
          let target = wanted ? find(list, wanted) : undefined
          if (!target) {
            const title = wanted ? `No account "${wanted}". Pick one:` : "Switch to which account?"
            target = await ask(sessionID, title, list)
          }
          await say(sessionID, "/account_switch", target ? await target.apply() : "No account selected.")
        },
      })
    })
  },
})
