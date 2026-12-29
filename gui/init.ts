import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type Limit = { label: string; percent: number; resetsAt?: number }
// `id` is a claude-agent folder or an openai credential. `chat` marks the claude-agent account the chat asked for uses,
// `active` the openai login every chat uses. `error` says why the limits are not current; they are then the last ones
// known, or none.
// `usageURL` is where an account's usage can be seen when the plugin cannot read it ("Sign in with ChatGPT").
type Account = { id: string; provider: string; active: boolean; usageURL?: string; name: string; pinned: boolean; chat: boolean; fetchedAt?: number; error?: string; limits: Limit[] }

const RPC = "multi-account"
const MINUTE = 60_000

// Green while there is room, amber from 75 %, red from 90 %.
const level = (percent: number) => (percent >= 90 ? "danger" : percent >= 75 ? "warning" : "success")

// The limit closest to running out decides how full an account is.
const fullest = (account: Account) =>
  account.limits.reduce<Limit | undefined>((top, limit) => (top && top.percent >= limit.percent ? top : limit), undefined)

// The plugin's own `icons/claude.svg` and `icons/openai.svg`.
const logo = (account: Account) => (account.provider === "openai" ? "openai" : "claude")

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Popover = ctx.GetService("Popover")
  const System = ctx.GetService("System")
  const I18n = ctx.GetService("I18n")
  const changed = ctx.CreateSignal()
  // Keyed by project folder: each has its own provider config and its own copy of the server plugin, pin included.
  const usage = new Map<string, Account[]>()
  const unanswered = new Map<string, string>()
  // Keyed by chat, a folder's draft being one: the folder of the account it uses, and when that was last asked.
  const chatAccount = new Map<string, string>()
  const askedAt = new Map<string, number>()
  const chatKey = (directory: string, sessionId?: string) => `${directory}:${sessionId ?? ""}`

  const refresh = async (directory?: string, sessionId?: string) => {
    if (!directory) return
    const chat = chatKey(directory, sessionId)
    askedAt.set(chat, Date.now())
    // RpcAsync resolves with the HTTP answer, which wraps the method's result in `output`.
    const ask = () =>
      Server.RpcAsync<{ output?: { accounts: Account[] }; type?: string }>(RPC, "usage", sessionId ? { sessionID: sessionId } : {}, {
        directory,
      })
    let res = await ask()
    // The first call into a folder the server has not opened yet only starts the plugin there.
    if (!res.ok) {
      await task.wait(2)
      res = await ask()
    }
    if (res.ok && res.json?.output) {
      const accounts = res.json.output.accounts
      usage.set(directory, accounts)
      const mine = accounts.filter((account) => account.chat)[0]
      if (mine) chatAccount.set(chat, mine.id)
      else chatAccount.delete(chat)
      unanswered.delete(directory)
    } else if (res.json?.type !== "rpc.unavailable") {
      // `rpc.unavailable` is left out: a server without this plugin answers the same, and has nothing to show.
      unanswered.set(directory, res.error ?? `the server answered with status ${res.status}`)
    }
    changed.Fire()
  }
  const refreshRouted = () => refresh(Sessions.Routed()?.directory, Sessions.Routed()?.id)

  // For render callbacks, which may not start a request themselves: asks after the render, at most once a minute.
  const ensureFresh = (directory: string, sessionId?: string) => {
    const chat = chatKey(directory, sessionId)
    if (Date.now() - (askedAt.get(chat) ?? 0) < MINUTE) return
    askedAt.set(chat, Date.now())
    setTimeout(() => void refresh(directory, sessionId), 0)
  }

  const switchTo = async (account: string, directory: string, sessionId?: string) => {
    Popover.Close()
    await Server.RpcAsync(RPC, "switch", { account }, { directory })
    await refresh(directory, sessionId)
  }

  task.spawn(refreshRouted)
  Sessions.RoutedChanged.Connect(refreshRouted)
  Server.OnEvent("session.step.ended").Connect(refreshRouted)
  Server.Connected.Connect((up) => void (up && refreshRouted()))
  ctx.FocusChanged.Connect((focused) => void (focused && refreshRouted()))

  const resets = (at: number) => `resets ${I18n.Date(at, at - Date.now() < 24 * 60 * MINUTE ? "time" : "monthDayTime")}`

  const age = (fetchedAt: number) => {
    const minutes = Math.round((Date.now() - fetchedAt) / MINUTE)
    // The server asks for usage every five minutes, so only older figures are marked with their age.
    if (minutes < 10) return null
    return minutes < 60 ? I18n.RelativeTime(-minutes, "minute") : I18n.RelativeTime(-Math.round(minutes / 60), "hour")
  }

  const meter = (limit: Limit) =>
    ui.col({ key: limit.label, w: "full", gap: 4 }, [
      ui.row({ w: "full", justify: "between", align: "center" }, [
        ui.text(limit.label, { size: 12, color: "text-weak" }),
        ui.row({ gap: 8, align: "center" }, [
          limit.resetsAt ? ui.text(resets(limit.resetsAt), { size: 11, color: "text-weaker" }) : null,
          ui.text(`${Math.round(limit.percent)}%`, { size: 12, tabular: true }),
        ]),
      ]),
      ui.progressBar({ w: "full", value: limit.percent, tone: level(limit.percent), height: 4 }),
    ])

  const warning = () => ui.icon("warning", { size: 14, color: "status-warning" })

  const notice = (text: string) =>
    ui.row({ w: "full", gap: 6 }, [warning(), ui.text(text, { size: 11, color: "status-warning", wrap: true, grow: 1 })])

  const heading = (title: string, badge: string | false, note: string | null, icon?: string) =>
    ui.row({ w: "full", justify: "between", align: "center" }, [
      ui.row({ gap: 6, align: "center" }, [
        icon ? ui.icon(icon, { size: 14 }) : null,
        ui.text(title, { size: 13, weight: "semibold" }),
        badge ? ui.badge({ text: badge, variant: "accent" }) : null,
      ]),
      note ? ui.text(note, { size: 11, color: "text-weaker" }) : null,
    ])

  // "✳ work ◔ 7d 52%": the provider's logo, the name, and the fullest limit as a ring and a figure, both in the color of
  // its level. Usage that could not be loaded shows a warning in the ring's place, and what was last known loses its
  // color. The name of the account the chat uses, and of the active openai login, stands out.
  const chip = (account: Account, mine: boolean) => {
    const top = fullest(account)
    const color = top && !account.error ? (`status-${level(top.percent)}` as const) : "text-weaker"
    const strong = mine || account.active
    const help = account.error
      ? `Not updated: ${account.error}`
      : account.usageURL
        ? "Usage only on chatgpt.com"
        : mine
        ? "This chat uses this account"
        : account.active
          ? "OpenAI models use this login"
          : undefined
    return ui.row({ key: account.id, gap: 6, align: "center", help }, [
      ui.icon(logo(account), { size: 14, color: strong ? "text-strong" : "text-weak" }),
      ui.text(account.name, { size: 13, color: strong ? "text-strong" : "text-weak" }),
      account.error ? warning() : top ? ui.progressCircle({ percentage: top.percent, progress: color }) : null,
      top ? ui.text(top.label, { size: 13, color: "text-weaker" }) : null,
      top ? ui.text(`${Math.round(top.percent)}%`, { size: 13, tabular: true, color }) : null,
    ])
  }

  ctx.AddSlot({
    id: "usage",
    at: "composer.before",
    render: (_view, props) => {
      const directory = props.directory
      if (!directory) return null
      const sessionId = props.sessionId
      ensureFresh(directory, sessionId)
      const accounts = usage.get(directory) ?? []
      const problem = unanswered.get(directory)
      if (accounts.length === 0 && !problem) return null
      // Until the chat's own account is known, a pinned one is it.
      const mine = chatAccount.get(chatKey(directory, sessionId)) ?? accounts.filter((account) => account.pinned)[0]?.id
      const key = `usage-${sessionId ?? "draft"}`
      return ui.row({ w: "full" }, [
        ui.row(
          {
            key,
            h: 32,
            px: 10,
            gap: 14,
            align: "center",
            radius: 8,
            fill: "surface-1",
            hover: "surface-hover",
            cursor: "pointer",
            role: "button",
            label: "Account usage",
            focusable: true,
            onPress: () => Popover.Toggle({ id: "usage", anchorKey: key, side: "top", gap: 6, data: { directory, sessionId } }),
          },
          [
            ...accounts.filter((account) => account.id === mine).map((account) => chip(account, true)),
            ...accounts.filter((account) => account.id !== mine).map((account) => chip(account, false)),
            problem
              ? ui.row({ key: "problem", gap: 6, align: "center" }, [
                  warning(),
                  ui.text("Usage not loading", { size: 13, color: "text-weak" }),
                ])
              : null,
          ],
        ),
      ])
    },
  })

  ctx.AddPopover<{ directory: string; sessionId?: string }>({
    id: "usage",
    render: (view, props) => {
      const directory = props.data?.directory
      if (!directory) return null
      const sessionId = props.data?.sessionId
      return view.Memo("menu", `${chatKey(directory, sessionId)}:${changed.Version()}`, () => {
        const accounts = usage.get(directory) ?? []
        const claude = accounts.filter((account) => account.provider === "claude-agent")
        const mine = chatAccount.get(chatKey(directory, sessionId))
        const row = (account: string, children: (UiNode | null)[]) =>
          ui.col(
            {
              key: account,
              w: "full",
              pad: 8,
              gap: 8,
              radius: 6,
              hover: "surface-hover",
              cursor: "pointer",
              onPress: () => void switchTo(account, directory, sessionId),
            },
            children,
          )
        const problem = unanswered.get(directory)
        // A plugin's own popover comes without a frame; this one matches the menus of the host's composer pills.
        return ui.col({ w: 320, pad: 4, gap: 2, radius: 10, fill: "surface-1", shadow: "floating" }, [
          problem ? ui.row({ w: "full", pad: 8 }, [notice(`Usage could not be loaded: ${problem}`)]) : null,
          ...accounts.flatMap((account) => [
            row(account.id, [
              heading(
                account.name,
                account.pinned ? "pinned" : account.id === mine ? "this chat" : account.active && "active",
                account.usageURL ? "usage on chatgpt.com" : account.fetchedAt ? age(account.fetchedAt) : "no usage data",
                logo(account),
              ),
              account.error ? notice(`Not updated: ${account.error}`) : null,
              ...account.limits.map(meter),
            ]),
            // Its own row: a press inside the account's row would also switch to the account.
            account.usageURL
              ? ui.row(
                  {
                    key: `${account.id}:usage`,
                    w: "full",
                    px: 8,
                    py: 6,
                    radius: 6,
                    hover: "surface-hover",
                    cursor: "pointer",
                    role: "link",
                    onPress: () => {
                      Popover.Close()
                      System.OpenExternal(account.usageURL!)
                    },
                  },
                  [ui.text("Manage usage on chatgpt.com ↗", { size: 12, color: "text-weak" })],
                )
              : null,
          ]),
          claude.length > 1
            ? row("auto", [heading("Automatic (Claude)", claude.every((account) => !account.pinned) && "active", "moves on at a usage limit")])
            : null,
        ])
      })
    },
  })
})
