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

    type Saved = { integrationID: string; id: string; label: string }

    const listCredentials = async (): Promise<Saved[]> => {
      const { data: integrations } = await ctx.integration.list()
      return integrations.flatMap((integration) =>
        integration.connections.flatMap((c) =>
          c.type === "credential" ? [{ integrationID: integration.id, id: c.id, label: c.label }] : [],
        ),
      )
    }

    // Exact id or label first, then a unique case-insensitive substring ("private" -> "Claude Private").
    const find = (credentials: Saved[], wanted: string) => {
      const exact = credentials.find((c) => c.id === wanted || c.label === wanted)
      if (exact) return exact
      const part = credentials.filter((c) => c.label.toLowerCase().includes(wanted.toLowerCase()))
      return part.length === 1 ? part[0] : undefined
    }

    const describe = (credentials: Saved[]) => credentials.map((c) => `${c.integrationID}: ${c.label}`).join(", ")

    const activate = async (credential: Saved) => {
      await ctx.credential.activate({ credentialID: credential.id })
      coolingUntil.delete(credential.id)
      return `Switched ${credential.integrationID} to ${credential.label}.`
    }

    // Shows a selection form in the session and waits up to two minutes for the answer.
    const ask = async (sessionID: string, title: string, credentials: Saved[]) => {
      const form = await ctx.session.form.create({
        sessionID,
        title,
        fields: [
          {
            key: "credential",
            type: "string",
            title: "Account",
            required: true,
            custom: false,
            options: credentials.map((c) => ({ value: c.id, label: `${c.integrationID}: ${c.label}` })),
          },
        ],
      })
      for (let i = 0; i < 240; i++) {
        const { state } = await ctx.session.form.get({ sessionID, formID: form.id })
        if (state.status === "answered") return credentials.find((c) => c.id === state.answer.credential)
        if (state.status === "cancelled") return undefined
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      await ctx.session.form.cancel({ sessionID, formID: form.id }).catch(() => {})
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
        execute: async (input) => {
          const wanted = (input as { credential: string }).credential
          const credentials = await listCredentials()
          const match = find(credentials, wanted)
          if (match) return { content: await activate(match) }
          return { content: `No credential with id or label "${wanted}". Available: ${describe(credentials) || "none"}.` }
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
          const credentials = await listCredentials()
          if (credentials.length === 0) return void (await say(sessionID, "/account_switch", "No saved credentials."))
          let target = wanted ? find(credentials, wanted) : undefined
          if (!target) {
            const title = wanted ? `No credential "${wanted}". Pick one:` : "Switch to which account?"
            target = await ask(sessionID, title, credentials)
          }
          await say(sessionID, "/account_switch", target ? await activate(target) : "No account selected.")
        },
      })
    })
  },
})
