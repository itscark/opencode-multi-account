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

// A used-up session or weekly window, which makes the server refuse switching to the account (its `fullLimit`).
const full = (account: Account) =>
  account.limits.find((limit) => (limit.label === "5h" || limit.label === "7d") && limit.percent >= 100)

// The plugin's own `icons/claude.svg` and `icons/openai.svg`.
const logo = (account: Account) => (account.provider === "openai" ? "openai" : "claude")

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Popover = ctx.GetService("Popover")
  const Composer = ctx.GetService("Composer")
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
  // The account the chat's next request goes out with, which depends on the provider of the model picked in the
  // composer: the server only knows which Claude account the chat would use.
  const mineOf = (accounts: Account[], directory: string, sessionId?: string) => {
    const provider = Composer.Model()?.providerId
    if (provider === "openai") return accounts.find((account) => account.provider === "openai" && account.active)?.id
    if (provider && provider !== "claude-agent") return undefined
    // Until the chat's own account is known, a pinned one is it.
    return chatAccount.get(chatKey(directory, sessionId)) ?? accounts.find((account) => account.pinned)?.id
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

  const heading = (title: string, badge: string | false, note: string | null) =>
    ui.row({ w: "full", justify: "between", align: "center" }, [
      ui.row({ gap: 6, align: "center" }, [
        ui.text(title, { size: 13, weight: "semibold" }),
        badge ? ui.badge({ text: badge, variant: "accent" }) : null,
      ]),
      note ? ui.text(note, { size: 11, color: "text-weaker" }) : null,
    ])

  // "✳ work 7d 52%": the provider's logo, the name, and the fullest limit with its figure in the color of its level.
  // Usage that could not be loaded adds a warning, and what was last known loses its color. The name of the account the
  // chat uses, and of the active openai login, stands out.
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
      account.error ? warning() : null,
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
      const mine = mineOf(accounts, directory, sessionId)
      const key = `usage-${sessionId ?? "draft"}`
      return ui.row({ w: "full" }, [
        ui.row(
          {
            key,
            minH: 32,
            px: 10,
            py: 6,
            gap: 14,
            wrap: true,
            shrink: true,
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
      const provider = Composer.Model()?.providerId
      return view.Memo("menu", `${chatKey(directory, sessionId)}:${provider}:${changed.Version()}`, () => {
        const accounts = usage.get(directory) ?? []
        const claude = accounts.filter((account) => account.provider === "claude-agent")
        const openai = accounts.filter((account) => account.provider === "openai")
        const mine = mineOf(accounts, directory, sessionId)
        // Only the chat's provider can be switched here; with its model unknown, every provider can.
        const locked = (accountProvider: string) => provider !== undefined && accountProvider !== provider
        const row = (account: Account) => {
          const spent = full(account)
          return ui.col(
            {
              key: account.id,
              w: "full",
              pad: 8,
              gap: 8,
              radius: 6,
              // The pinned Claude account and the active OpenAI login are not clickable: a click would change nothing.
              ...(spent
                ? { opacity: 0.6, cursor: "not-allowed", help: `Limit reached${spent.resetsAt ? `, ${resets(spent.resetsAt)}` : ""}` }
                : locked(account.provider)
                  ? { help: "This chat uses another provider's model" }
                  : account.pinned || account.active
                  ? {
                      help: account.provider === "openai" ? "OpenAI models use this login" : "Claude models stay on this account",
                    }
                  : {
                    hover: "surface-hover",
                    cursor: "pointer",
                    help:
                      account.provider === "openai"
                        ? "OpenAI models use the login you click; this chat keeps its model"
                        : "Claude models stay on the account you click; this chat keeps its model",
                    onPress: () => void switchTo(account.id, directory, sessionId),
                  }),
            },
            [
              heading(
                account.name,
                account.pinned ? "pinned" : account.id === mine ? "this chat" : account.active && "active",
                spent
                  ? "limit reached"
                  : account.usageURL
                    ? "usage on chatgpt.com"
                    : account.fetchedAt
                      ? age(account.fetchedAt)
                      : "no usage data",
              ),
              account.error ? notice(`Not updated: ${account.error}`) : null,
              ...account.limits.map(meter),
            ],
          )
        }
        // Its own row: a press inside the account's row would also switch to the account.
        const usageLink = (account: Account) =>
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
            : null
        // The provider's logo and name, and on the right what applies to all of its accounts.
        const section = (key: string, title: string, aside: UiNode | null) =>
          ui.row({ key, w: "full", px: 8, pt: 8, pb: 2, justify: "between", align: "center" }, [
            ui.row({ gap: 6, align: "center" }, [
              ui.icon(key, { size: 13, color: "text-weak" }),
              ui.text(title, { size: 11, weight: "semibold", color: "text-weak" }),
            ]),
            aside,
          ])
        // Claude's rotation: on unless an account is pinned, which clicking an account does.
        const rotation =
          claude.length < 2
            ? null
            : claude.some((account) => account.pinned)
              ? locked("claude-agent")
                ? ui.text("pinned", { size: 11, color: "text-weaker", help: "This chat uses another provider's model" })
                : ui.row(
                  {
                    key: "auto",
                    px: 6,
                    py: 2,
                    radius: 4,
                    hover: "surface-hover",
                    cursor: "pointer",
                    role: "button",
                    help: "Let the next Claude account take over at a usage limit",
                    onPress: () => void switchTo("auto", directory, sessionId),
                  },
                  [ui.text("pinned · ↺ automatic", { size: 11, color: "text-weak" })],
                )
              : ui.text("automatic ✓", { size: 11, color: "text-weaker", help: "The next Claude account takes over at a usage limit" })
        const groups = [
          claude.length > 0 ? [section("claude", "CLAUDE", rotation), ...claude.map(row)] : [],
          openai.length > 0 ? [section("openai", "OPENAI", null), ...openai.flatMap((account) => [row(account), usageLink(account)])] : [],
        ].filter((group) => group.length > 0)
        const problem = unanswered.get(directory)
        // A plugin's own popover comes without a frame; this one matches the menus of the host's composer pills.
        return ui.col({ w: 340, pad: 6, gap: 4, radius: 10, fill: "surface-1", shadow: "floating" }, [
          problem ? ui.row({ w: "full", pad: 8 }, [notice(`Usage could not be loaded: ${problem}`)]) : null,
          ...groups.flatMap((group, index) => [index > 0 ? ui.divider({ key: `divider-${index}`, my: 4 }) : null, ...group]),
        ])
      })
    },
  })
})
