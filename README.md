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

- `account_status`: claude-agent folders (pinned or automatic), plus saved credentials per provider with the active one and any cooling down
- `account_switch`: `auto`, a claude-agent folder name, or a saved credential by id, label or unique part of a label

Both exist as tools for the model and as slash commands (`/account_status`, `/account_switch <name>`). `/account_switch` without a name, or with one that matches nothing, shows a selection form. The commands reply through a short model turn that repeats the result.

## claude-agent

claude-agent accounts are the Claude Code login folders listed in the provider's `configDir`, for example `["~/.claude-opencode-private", "~/.claude-opencode-work"]`. OpenCode rotates between them itself when one hits its usage limit.

claude-agent needs no saved connection. OpenCode only lists its models while one exists, so the plugin keeps the last model list it saw and shows it without one. Removing the official connection keeps the models and their enable/disable toggles. After a fresh install, connect once so the plugin can learn the list; it refreshes whenever a connection is present.

`/account_switch work` pins the provider to that folder by narrowing `configDir` for its models; `/account_switch auto` restores rotation. The pin is stored by the plugin and survives restarts.

## Limits

- For saved credentials only HTTP 429 triggers a switch. A provider that signals its limit differently is not covered.
- The 429 rotation does not apply to claude-agent: Claude Code makes those calls, so the plugin's HTTP hooks do not run.
- With one credential per provider the plugin does nothing.
- Cooldowns live in memory and reset when the server restarts.

## Develop

```sh
npm ci
npm test
```
