# Codex usage in the account pill

## Why

Claude and Codex run side by side. The pill above the composer should show at a glance which account of either still has room, and the provider of each account should be clear without reading.

## Goals

- ChatGPT sign-ins of the `openai` integration show their plan usage in the pill, its menu and `/account_status`, like claude-agent folders do.
- Every account in the pill and the menu has its provider's logo in front of its name.
- Clicking a Codex account in the menu makes it the active `openai` login (the existing credential switch).

## Non-goals

- Switching across providers. Rotation stays within one provider.
- Usage for OpenAI API keys: they have no plan limits.
- Making the 429 rotation work for Codex (OpenCode uses a WebSocket transport for it).
- A per-chat Codex account: OpenCode keeps one active login per provider for every chat.

## Anti-goals

- The plugin refreshing or storing ChatGPT tokens. Refresh tokens rotate, so a refresh by the plugin would sign OpenCode out.
- Asking the usage endpoint more than once in five minutes per account.

## Constraints

- Source: `GET https://chatgpt.com/backend-api/wham/usage`, the endpoint the Codex client polls. Undocumented. Headers `Authorization: Bearer <access>` and `ChatGPT-Account-Id: <account id>`.
- Answer: `rate_limit.primary_window` and `rate_limit.secondary_window` (either may be null), each with `used_percent`, `limit_window_seconds`, `reset_at` (Unix seconds). The window length decides the label; Team plans have only a weekly window.
- OpenCode stores a Codex sign-in as an `oauth` credential with `methodID` `chatgpt-browser` or `chatgpt-headless`, `access`, `expires` and `metadata.accountID`. The plugin reads it with `ctx.integration.connection.resolve`.
- "Sign in with ChatGPT" (`chatgpt-token-sharing`, found in the live check) has a token for `api.openai.com/v1/responses` only, no account id, and the email in `metadata.email`. OpenAI's docs forbid sending it to ChatGPT's `backend-api` and offer no usage API; apps link to `https://chatgpt.com/settings/usage`. Decided with the user: such a login is listed by its email with that link and gets no request.
- The desktop app gives plugins no provider logos. The plugin ships its own SVGs in `gui/icons/`, drawn in one color (`currentColor`).

## Approaches

1. **Poll `wham/usage` with the login OpenCode saved (picked).** Works for idle accounts and has the same shape as the Claude usage, so it reuses the TTL, refusal backoff and display.
2. Read `x-codex-*` headers from replies: dropped, current Codex sends none and OpenCode talks to it over a WebSocket.
3. Ask a local Codex CLI (`account/rateLimits/read`): dropped, needs Codex CLI installed and signed in on its own, not with OpenCode's login.

## Decided

- Chip: logo, name, ring, window label, figure. The ring stays, it carries the fill level.
- Order: Claude accounts first (the chat's one first, as today), then Codex accounts, the active one first. A Codex account carries the badge "active" where a Claude account carries "this chat".
- Name of a Codex account: the part before the @ of the email in the access token, else the credential label.
- Labels from the window length: `5h`, `7d`, otherwise hours or days.
- An expired access token is not used: the account says "not updated" and keeps the last known figures, as Claude does.
- `/account_status` adds a usage table for `openai` next to the claude-agent one.
- The pill's accessible label and the plugin description no longer say "Claude".

## Left to the builder

- The shape of an account in the usage RPC (an id and a provider instead of `folder`).
- Logo artwork (simple-icons, CC0) and tests.
