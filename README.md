# opencode-multi-account

OpenCode **V2** plugin. When a provider answers 429 for the active credential, it switches to the next saved credential of that provider and retries right away. The rate-limited one is skipped for a cooldown (default 5 minutes).

Accounts are the credentials you already save in OpenCode, so there is no `accounts.json` and `auth.json` is never touched. Order is the order OpenCode lists them in.

This is a rewrite of [rahadiana/opencode-multi-account](https://github.com/rahadiana/opencode-multi-account), which targets the V1 plugin API and does not run on V2.

## Install

```sh
git clone https://github.com/itscark/opencode-multi-account ~/.config/opencode/plugins/multi-account
cd ~/.config/opencode/plugins/multi-account && npm ci
```

Plugins in `~/.config/opencode/plugins/` load automatically. Add a second credential for a provider (same provider, another key or login) so there is something to rotate to.

The cooldown is read from the plugin option `cooldownMs` (milliseconds). Passing options is untested here.

## Tools

- `account_status`: claude-agent folders (pinned or automatic) with their [usage](#usage) and the one the asking chat uses, plus saved credentials per provider with the active one and any cooling down
- `account_switch`: `auto`, a claude-agent folder name, or a saved credential by id, label or unique part of a label

Both exist as tools for the model and as slash commands (`/account_status`, `/account_switch <name>`). `/account_switch` without a name, or with one that matches nothing, shows a selection form. The commands reply through a short model turn that repeats the result.

`/account_add <name>` is a slash command only. It signs a further Claude account in, see [claude-agent](#claude-agent). Accounts of other providers are added with OpenCode's own `/connect`, which keeps several per provider.

## claude-agent

claude-agent accounts are the Claude Code login folders listed in the provider's `configDir`, for example `["~/.claude-opencode-private", "~/.claude-opencode-work"]`. OpenCode rotates between them itself when one hits its usage limit.

claude-agent needs no saved connection. OpenCode only lists its models while one exists, so the plugin keeps the last model list it saw and shows it without one. Removing the official connection keeps the models and their enable/disable toggles. After a fresh install, connect once so the plugin can learn the list; it refreshes whenever a connection is present.

`/account_switch work` pins the provider to that folder by narrowing `configDir` for its models; `/account_switch auto` restores rotation. The pin is stored by the plugin and survives restarts.

Unpinned, OpenCode keeps each chat on the account that last answered it and starts a new chat on the one that worked last, so two chats can run on different accounts. `/account_status` names the account of the chat it is asked in, and the desktop pill shows that account first with its name highlighted. A pin applies to every chat.

`/account_add work` adds an account without a terminal or a config edit: it creates `~/.claude-opencode-work`, runs Claude Code's sign-in for it, which opens the browser, and puts the folder into the rotation. Accounts added this way are stored by the plugin and join those in `configDir`. To remove one, delete its folder.

### Usage

Each claude-agent account is listed with how much of its plan limits is used, the numbers Claude Code shows under `/usage`. `/account_status` answers with a table:

> **claude-agent** · pinned to **work**
>
> | Account | 5h | 7d | 7d Opus |
> | --- | --- | --- | --- |
> | private | 4% · resets in 3h 32m | 97% · resets in 16h | 8% · resets in 16h |
> | **work** (pinned) | 44% · resets in 53m | 51% · resets in 4d 16h | 4% · resets in 4d 16h |

`5h` and `7d` are the session and weekly windows, and a model name marks that model's own weekly limit.

In OpenCode Desktop the same numbers sit in a pill above the composer: per account the provider's logo, its name, and a figure for the limit closest to running out, the chat's account first. They are green while there is room, amber from 75% and red from 90%. Clicking the pill lists every limit with its reset time, grouped by provider, and clicking an account there switches to it: a Claude account is then pinned, and the Claude header's "↺ automatic" turns rotation back on. An account whose 5h or 7d window is used up is greyed out until it resets, and `/account_switch` refuses it too, so no chat is moved onto an account that cannot answer. A model's own window, such as "7d Opus", does not block. The app asks once to enable the plugin's desktop part.

To get the numbers the plugin reads each folder's Claude Code login (the macOS Keychain, elsewhere `.credentials.json` in the folder) and asks `api.anthropic.com/api/oauth/usage` with it, at most once in five minutes per account, however many chats, windows and project folders show the numbers: the answer is kept on the server and they all read it from there. Anthropic refuses this endpoint with status 429 when an account is asked more often than about every two minutes, and Claude Code asks it for the same account too. After such a refusal the account is left alone for five minutes, or longer when Anthropic asks for more. The token goes nowhere else and is never stored or refreshed.

Usage that cannot be loaded is said so, with the reason: a warning sign in the pill, a note in its menu and a line under the table. The usual reason is an idle account whose login token has expired, which Claude Code renews when the account is next used. Until then the last known numbers stay, marked with their age once they are over ten minutes old.

### Codex

ChatGPT logins of OpenAI made with `/connect` show up after the Claude accounts, in the pill, its menu and a second table in `/account_status`. A login keeps the name you gave it in OpenCode, else it is named after its email, and the one OpenCode uses for every chat is marked active; clicking another in the menu activates it.

- **Codex browser** and **Codex device code** logins show their plan usage like the Claude accounts. The numbers come from `chatgpt.com/backend-api/wham/usage`, the endpoint Codex itself asks, with the login OpenCode saved. The plugin never stores that token or renews it itself, but reading a login can make OpenCode renew a token that is about to expire, so a login is read only when its usage is due, at most once in five minutes. A login OpenAI refused, or one that cannot be read, stays listed and says to connect it again.
- **Sign in with ChatGPT** logins show no numbers: their token is only for `api.openai.com/v1/responses`, and OpenAI offers no usage API for them. The menu links to `chatgpt.com/settings/usage` instead, and the plugin sends no request with that token.

OpenAI API keys have no plan limits and are not shown.

## Limits

- For saved credentials only HTTP 429 triggers a switch. A provider that signals its limit differently is not covered.
- The 429 rotation does not apply to claude-agent: Claude Code makes those calls, so the plugin's HTTP hooks do not run.
- With one credential per provider the plugin does nothing.
- Usage is shown for Claude subscription logins and ChatGPT sign-ins only, and neither endpoint behind it is a documented API.
- Which account a chat uses is read from OpenCode's own database, because no plugin API exposes it. If OpenCode changes how it records that, the chat's account is no longer marked and everything else keeps working.
- Cooldowns live in memory and reset when the server restarts.

## Develop

```sh
npm ci
npm test
```
