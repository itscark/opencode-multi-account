import { Plugin } from "@opencode/plugin"
import type { Model } from "@opencode/schema/model"

const DEFAULT_COOLDOWN_MS = 5 * 60_000
const CLAUDE_AGENT = "claude-agent"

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

    // claude-agent accounts are Claude Code login folders from the provider's `configDir`, not saved credentials.
    // Pinning narrows `configDir` to one folder; unpinned, OpenCode rotates between all of them itself.
    const saved = await ctx.storage.get("pin")
    let pinned = typeof saved === "string" ? saved : undefined
    let folders: string[] = []

    // Transforms only see raw overrides, not the merged provider settings, so the configured list comes from the API.
    const loadFolders = async () => {
      const configured: unknown = (await ctx.provider.get({ providerID: CLAUDE_AGENT }).catch(() => undefined))?.data?.settings
        ?.configDir
      folders = typeof configured === "string" ? [configured] : Array.isArray(configured) ? configured.map(String) : []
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
      const folder = pinned
      if (!folder || !folders.includes(folder)) return
      for (const model of editor.list(CLAUDE_AGENT)) {
        editor.update(CLAUDE_AGENT, model.id, (draft) => {
          draft.settings = { ...draft.settings, configDir: [folder] }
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

    const status = async () => {
      const lines: string[] = []
      const current = await currentPin()
      if (folders.length > 0) {
        lines.push(
          `${CLAUDE_AGENT}: ${current ? `pinned to ${folderName(current)}` : "automatic, rotates on a usage limit"}`,
          ...folders.map((folder) => `  ${folderName(folder)}${folder === current ? "  [pinned]" : ""}`),
        )
      }
      const { data: integrations } = await ctx.integration.list()
      for (const integration of integrations) {
        if (integration.id === CLAUDE_AGENT) continue
        const credentials = integration.connections.flatMap((c) => (c.type === "credential" ? [c] : []))
        if (credentials.length === 0) continue
        const active = await ctx.integration.connection.active(integration.id)
        lines.push(`${integration.id}:`)
        for (const credential of credentials) {
          const marks = [
            active?.type === "credential" && active.id === credential.id ? "active" : undefined,
            isCooling(credential.id)
              ? `rate-limited, ${Math.ceil(((coolingUntil.get(credential.id) ?? 0) - Date.now()) / 1000)}s left`
              : undefined,
          ].filter(Boolean)
          lines.push(`  ${credential.id}  ${credential.label}${marks.length ? `  [${marks.join(", ")}]` : ""}`)
        }
      }
      return lines.length ? lines.join("\n") : "No accounts found."
    }

    type Choice = { label: string; names: string[]; apply: () => Promise<string> }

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
            apply: () => pin(folder),
          })
        }
      }
      for (const credential of await listCredentials()) {
        const active = await ctx.integration.connection.active(credential.integrationID)
        list.push({
          label: `${credential.integrationID}: ${credential.label}${mark(active?.type === "credential" && active.id === credential.id)}`,
          names: [credential.id, credential.label],
          apply: async () => {
            await ctx.credential.activate({ credentialID: credential.id })
            coolingUntil.delete(credential.id)
            return `Switched ${credential.integrationID} to ${credential.label}.`
          },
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
        execute: async () => ({ content: await status() }),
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
        execute: async (input) => {
          const wanted = (input as { account: string }).account
          const list = await choices()
          const match = find(list, wanted)
          if (match) return { content: await match.apply() }
          return { content: `No account "${wanted}". Available: ${list.map((c) => c.label).join(", ") || "none"}.` }
        },
      })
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
          await say(sessionID, "/account_status", await status())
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
