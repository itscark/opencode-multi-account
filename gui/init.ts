import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type Limit = { label: string; percent: number; resetsAt?: number }
// `error` says why the limits are not current; they are then the last ones known, or none.
type Account = { folder: string; name: string; pinned: boolean; fetchedAt?: number; error?: string; limits: Limit[] }

const RPC = "multi-account"
const MINUTE = 60_000

// Green while there is room, amber from 75 %, red from 90 %.
const level = (percent: number) => (percent >= 90 ? "danger" : percent >= 75 ? "warning" : "success")

// The limit closest to running out decides how full an account is.
const fullest = (account: Account) =>
  account.limits.reduce<Limit | undefined>((top, limit) => (top && top.percent >= limit.percent ? top : limit), undefined)

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Popover = ctx.GetService("Popover")
  const I18n = ctx.GetService("I18n")
  const changed = ctx.CreateSignal()
  // Keyed by project folder: each has its own provider config and its own copy of the server plugin, pin included.
  const usage = new Map<string, Account[]>()
  const unanswered = new Map<string, string>()
  const askedAt = new Map<string, number>()

  const refresh = async (directory?: string) => {
    if (!directory) return
    askedAt.set(directory, Date.now())
    // RpcAsync resolves with the HTTP answer, which wraps the method's result in `output`.
    const ask = () => Server.RpcAsync<{ output?: { accounts: Account[] }; type?: string }>(RPC, "usage", {}, { directory })
    let res = await ask()
    // The first call into a folder the server has not opened yet only starts the plugin there.
    if (!res.ok) {
      await task.wait(2)
      res = await ask()
    }
    if (res.ok && res.json?.output) {
      usage.set(directory, res.json.output.accounts)
      unanswered.delete(directory)
    } else if (res.json?.type !== "rpc.unavailable") {
      // `rpc.unavailable` is left out: a server without this plugin answers the same, and has nothing to show.
      unanswered.set(directory, res.error ?? `the server answered with status ${res.status}`)
    }
    changed.Fire()
  }
  const refreshRouted = () => refresh(Sessions.Routed()?.directory)

  // For render callbacks, which may not start a request themselves: asks after the render, at most once a minute.
  const ensureFresh = (directory: string) => {
    if (Date.now() - (askedAt.get(directory) ?? 0) < MINUTE) return
    askedAt.set(directory, Date.now())
    setTimeout(() => void refresh(directory), 0)
  }

  const switchTo = async (account: string, directory: string) => {
    Popover.Close()
    await Server.RpcAsync(RPC, "switch", { account }, { directory })
    await refresh(directory)
  }

  task.spawn(refreshRouted)
  Sessions.RoutedChanged.Connect(refreshRouted)
  Server.OnEvent("session.step.ended").Connect(refreshRouted)
  Server.Connected.Connect((up) => void (up && refreshRouted()))
  ctx.FocusChanged.Connect((focused) => void (focused && refreshRouted()))

  const resets = (at: number) => `resets ${I18n.Date(at, at - Date.now() < 24 * 60 * MINUTE ? "time" : "monthDayTime")}`

  const age = (fetchedAt: number) => {
    const minutes = Math.round((Date.now() - fetchedAt) / MINUTE)
    if (minutes < 5) return null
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

  // "◔ work 7d 52%": the fullest limit as a ring and a figure, both in the color of its level. Usage that could not
  // be loaded shows a warning in the ring's place, and what was last known loses its color.
  const chip = (account: Account) => {
    const top = fullest(account)
    const color = top && !account.error ? (`status-${level(top.percent)}` as const) : "text-weaker"
    return ui.row({ key: account.folder, gap: 6, align: "center", help: account.error && `Not updated: ${account.error}` }, [
      account.error ? warning() : top ? ui.progressCircle({ percentage: top.percent, progress: color }) : null,
      ui.text(account.name, { size: 13, color: account.pinned ? "text-strong" : "text-weak" }),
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
      ensureFresh(directory)
      const accounts = usage.get(directory) ?? []
      const problem = unanswered.get(directory)
      if (accounts.length === 0 && !problem) return null
      const key = `usage-${props.sessionId ?? "draft"}`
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
            label: "Claude account usage",
            focusable: true,
            onPress: () => Popover.Toggle({ id: "usage", anchorKey: key, side: "top", gap: 6, data: { directory } }),
          },
          [
            ...[...accounts.filter((account) => account.pinned), ...accounts.filter((account) => !account.pinned)].map(chip),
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

  ctx.AddPopover<{ directory: string }>({
    id: "usage",
    render: (view, props) => {
      const directory = props.data?.directory
      if (!directory) return null
      return view.Memo("menu", `${directory}:${changed.Version()}`, () => {
        const accounts = usage.get(directory) ?? []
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
              onPress: () => void switchTo(account, directory),
            },
            children,
          )
        const problem = unanswered.get(directory)
        // A plugin's own popover comes without a frame; this one matches the menus of the host's composer pills.
        return ui.col({ w: 320, pad: 4, gap: 2, radius: 10, fill: "surface-1", shadow: "floating" }, [
          problem ? ui.row({ w: "full", pad: 8 }, [notice(`Usage could not be loaded: ${problem}`)]) : null,
          ...accounts.map((account) =>
            row(account.folder, [
              heading(account.name, account.pinned && "pinned", account.fetchedAt ? age(account.fetchedAt) : "no usage data"),
              account.error ? notice(`Not updated: ${account.error}`) : null,
              ...account.limits.map(meter),
            ]),
          ),
          accounts.length > 1
            ? row("auto", [heading("Automatic", accounts.every((account) => !account.pinned) && "active", "moves on at a usage limit")])
            : null,
        ])
      })
    },
  })
})
