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

- `account_status`: credentials per provider, which one is active, which are cooling down
- `account_switch`: activate a credential by id, label or unique part of a label

Both exist as tools for the model and as slash commands (`/account_status`, `/account_switch <id or label>`). `/account_switch` without a name, or with one that matches nothing, shows a selection form. The commands reply through a short model turn that repeats the result.

## Limits

- Only HTTP 429 triggers a switch. A provider that signals its limit differently is not covered.
- With one credential per provider the plugin does nothing.
- Cooldowns live in memory and reset when the server restarts.

## Develop

```sh
npm ci
npm test
```
