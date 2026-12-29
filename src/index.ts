import { Plugin } from "@opencode/plugin"

const DEFAULT_COOLDOWN_MS = 5 * 60_000

export default Plugin.define({
  id: "multi-account",
  async setup(ctx) {
    const cooldownMs = typeof ctx.options.cooldownMs === "number" ? ctx.options.cooldownMs : DEFAULT_COOLDOWN_MS
    const coolingUntil = new Map<string, number>()
    const usedBySession = new Map<string, string>()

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

    const status = async () => {
      const { data: integrations } = await ctx.integration.list()
      const lines: string[] = []
      for (const integration of integrations) {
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
      return lines.length ? lines.join("\n") : "No saved credentials."
    }

    const switchTo = async (wanted: string) => {
      const { data: integrations } = await ctx.integration.list()
      for (const integration of integrations) {
        for (const connection of integration.connections) {
          if (connection.type !== "credential") continue
          if (connection.id !== wanted && connection.label !== wanted) continue
          await ctx.credential.activate({ credentialID: connection.id })
          coolingUntil.delete(connection.id)
          return `Switched ${integration.id} to ${connection.label}.`
        }
      }
      return `No credential with id or label "${wanted}".`
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "account_status",
        description: "Show every saved credential per provider, which one is active, and which are cooling down after a rate limit.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => ({ content: await status() }),
      })

      editor.add({
        name: "account_switch",
        description: "Make a saved credential the active one. Takes its id or label as shown by account_status.",
        input: {
          type: "object",
          properties: { credential: { type: "string", description: "Credential id or label" } },
          required: ["credential"],
          additionalProperties: false,
        },
        execute: async (input) => ({ content: await switchTo((input as { credential: string }).credential) }),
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
        description: "Show saved credentials and which one is active",
        execute: async ({ sessionID }) => {
          await say(sessionID, "/account_status", await status())
        },
      })
      editor.add({
        name: "account_switch",
        description: "Activate a saved credential: /account_switch <id or label>",
        execute: async ({ sessionID, prompt }) => {
          const wanted = prompt.text.trim()
          await say(sessionID, "/account_switch", wanted ? await switchTo(wanted) : "Usage: /account_switch <id or label>")
        },
      })
    })
  },
})
