# Codex usage in the account pill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ChatGPT sign-ins of the `openai` integration show their plan usage in the pill, its menu and `/account_status`, and every account carries its provider's logo.

**Architecture:** A new `src/codex.ts` asks `chatgpt.com/backend-api/wham/usage` with the login OpenCode saved, read through `ctx.integration.connection.resolve`. `src/index.ts` lists those logins as accounts next to the claude-agent folders, through the same TTL, refusal backoff and storage. The usage RPC names accounts by `id` and `provider`, and `gui/init.ts` draws a logo per provider.

**Tech Stack:** TypeScript, OpenCode V2 plugin API (`@opencode/plugin` 2.7), desktop GUI contract 1.22, `node:test` via `tsx`.

**Spec:** `docs/superpowers/specs/2026-12-29-codex-usage-design.md`

## Global Constraints

- Endpoint `GET https://chatgpt.com/backend-api/wham/usage`, headers `Authorization: Bearer <access>`, `ChatGPT-Account-Id: <metadata.accountID>` (only when it is a string), `Accept: application/json`, timeout 5 s.
- A ChatGPT login is a credential of integration `openai` whose resolved value has `type: "oauth"` and `methodID` in `chatgpt-browser`, `chatgpt-headless`, `chatgpt-token-sharing`.
- The plugin never refreshes or stores a ChatGPT token. An expired `access` (`expires <= Date.now()`) is not sent.
- At most one usage request per account in five minutes (`USAGE_TTL_MS`), refusals backed off as for Claude.
- Claude storage keys `usage:<folder>` and `failed:<folder>` keep their names; Codex uses `usage:<credentialID>` and `failed:<credentialID>`.
- Logos are the plugin's own `gui/icons/claude.svg` and `gui/icons/openai.svg`, single path, `fill="currentColor"`, `viewBox="0 0 24 24"`.
- No rotation across providers; the 429 rotation stays as it is.

## Review Focus

- ChatGPT answers 401 because the login was revoked: the account shows "OpenAI answered with status 401" and is not asked again for five minutes. (Task 1, test 5)
- The answer lacks a window, has `null` for one, or reports `used_percent` over 100: the missing window is left out, the figure is capped at 100. (Task 1, test 4)
- An access token that is no JWT or carries no email: the account is named after its credential label. (Task 1, test 4)
- One login cannot be read (`resolve` rejects): that login is left out, the other logins and the Claude accounts still show. (Task 1, test 6)
- Two logins whose emails share the part before the @: both are listed, told apart by `id`, which the GUI uses as key. (Task 1, test 6)

---

### Task 1: Codex accounts on the server

**Files:**
- Create: `src/codex.ts`
- Modify: `src/usage.ts`, `src/index.ts`
- Test: `src/index.test.ts`

**Interfaces:**
- Produces, in `src/usage.ts`: `once<T>(key: string, load: () => Promise<T>): Promise<T>`, one pending load per key; `fetchUsage(folder)` uses it.
- Produces, in `src/codex.ts`:
  - `CODEX_METHODS: Set<string>`
  - `type ChatGPTLogin = { access: string; expires: number; metadata?: Record<string, unknown> }`
  - `windowLabel(seconds: number): string`: `18000` → `"5h"`, `604800` → `"7d"`, under a day → `"<n>h"`, else `"<n>d"`.
  - `codexName(access: string, label: string): string`: the part before the @ of `["https://api.openai.com/profile"].email`, else `email`, in the JWT payload; `label` when there is none or the token does not decode.
  - `fetchCodexUsage(credentialID: string, login: ChatGPTLogin): Promise<Usage>`, shared per credential through `once`. Rejects with `Error("login token expired, OpenCode renews it when the account is next used")` before any request when expired, `Error("OpenAI could not be reached")` on a network error, `Refusal("OpenAI answered with status <n>", retry-after ms)` on a non-ok answer, `Refusal("OpenAI reported no limits")` when neither window has a number.
- Produces, the usage RPC account: `{ id: string; provider: "claude-agent" | "openai"; name: string; pinned: boolean; chat: boolean; active: boolean; fetchedAt?: number; error?: string; limits: Limit[] }`. `id` is the folder for claude-agent and the credential id for openai. Claude accounts come first in today's order, then Codex accounts, the active one first. `active` is false for claude-agent, `pinned` and `chat` false for openai. `required` in the RPC schema: `id`, `provider`, `name`, `pinned`, `chat`, `active`, `limits`.

- [ ] **Step 1: Extend the test fakes**

In `src/index.test.ts`:
- `jwt(payload: object): string` returns `h.<base64url JSON>.s`.
- `type OpenAILogin = { connection: { type: "credential"; id: string; label: string; method: string }; value: object; unreadable?: boolean }`.
- `chatgpt(id: string, options?: { email?: string; expires?: number; method?: string; unreadable?: boolean }): OpenAILogin` describes an `openai` connection `{ type: "credential", id, label: id.toUpperCase(), method: "oauth" }` and its resolved value `{ type: "oauth", methodID: method ?? "chatgpt-browser", access: jwt({ "https://api.openai.com/profile": { email } }), refresh: "r", expires: expires ?? Date.now() + HOUR, metadata: { accountID: \`acc-${id}\` } }`.
- `fakeContext` takes a fifth parameter `openai: OpenAILogin[] = []`. `integration.list` adds `{ id: "openai", connections }` when it is not empty, `integration.get` answers by `integrationID`, `connection.resolve(connection)` answers the value by id and rejects for `unreadable`, `connection.active("openai")` answers the first openai connection unless `credential.activate` picked another.
- The `fetch` fake answers URLs on `chatgpt.com` with `codexBody` and `codexStatus` (defaults `200` and `{ rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: now/1000 + 3600 }, secondary_window: { used_percent: 31, limit_window_seconds: 604800, reset_at: now/1000 + 74 * 3600 } } }`) and records each request's URL and headers in `codexRequests`. Every other URL keeps the Anthropic answer.

- [ ] **Step 2: Write the failing tests**

1. `a ChatGPT sign-in is listed after the Claude accounts with its plan usage`: folders `[login("work")]`, openai `[chatgpt("cred_a", { email: "marc@example.com" })]`. `rpc.usage({})` maps to `[provider, id, name, active, limits]`: `["claude-agent", "~/.claude-work", "work", false, ["5h 44", "7d 51", "7d Opus 4"]]`, then `["openai", "cred_a", "marc", true, ["5h 12", "7d 31"]]`.
2. `the usage request carries the login's token and ChatGPT account id`: after one `rpc.usage`, `codexRequests` has one entry, URL `https://chatgpt.com/backend-api/wham/usage`, `authorization` `Bearer <the jwt>`, `chatgpt-account-id` `acc-cred_a`.
3. `an API key and other OAuth logins of openai get no usage; an expired ChatGPT login is not used`: openai `[{ connection: { type: "credential", id: "cred_k", label: "KEY", method: "key" }, value: { type: "key", key: "sk" } }, chatgpt("cred_o", { method: "other" }), chatgpt("cred_x", { expires: Date.now() - 1 })]`. Accounts: only `cred_x`, `error` `"login token expired, OpenCode renews it when the account is next used"`, `limits` `[]`; `codexRequests` empty.
4. `Codex windows are labelled by their length; a missing window is left out and figures over 100 are capped`: `codexBody` with `primary_window` `{ used_percent: 140, limit_window_seconds: 604800, reset_at }` and `secondary_window: null`, login without email. Limits `["7d 100"]`, name `"CRED_A"`. Also `windowLabel(10800) === "3h"`, `windowLabel(86400 * 30) === "30d"`.
5. `a ChatGPT refusal says why and is not asked again within five minutes`: `codexStatus = 401`. Two `rpc.usage` calls: error `"OpenAI answered with status 401"`, `codexRequests.length === 1`.
6. `a login that cannot be read is left out without hiding the others`: folders `[login("solo")]`, openai `[chatgpt("cred_u", { unreadable: true }), chatgpt("cred_1", { email: "marc@a.com" }), chatgpt("cred_2", { email: "marc@b.com" })]`. Ids: `["~/.claude-solo", "cred_1", "cred_2"]`, names `["solo", "marc", "marc"]`.
7. `account_status adds a usage table under openai`: content matches `/\*\*openai\*\*\n\n- CRED_A \(`cred_a`\) · active\n\n\| Account \| 5h \| 7d \|\n\| --- \| --- \| --- \|\n\| \*\*marc\*\* \(active\) \| 12% · resets in 1h \| 31% · resets in 3d 2h \|/`.
8. `the usage RPC's switch activates a Codex account by id`: openai `[chatgpt("cred_a"), chatgpt("cred_b")]`. `rpc.switch({ account: "cred_b" })` answers `{ message: "Switched openai to CRED_B." }`, `activated` is `["cred_b"]`, and the next `rpc.usage` lists `cred_b` first with `active: true`.

- [ ] **Step 3: Run the tests to see them fail**

Run: `npm test`
Expected: the eight new tests fail (no `openai` accounts, `codex.ts` missing); the existing tests pass.

- [ ] **Step 4: Implement**

- `src/usage.ts`: add `once`, route `fetchUsage` through it.
- `src/codex.ts`: the interfaces above. Labels via `windowLabel(limit_window_seconds)`, `resetsAt = reset_at * 1000`, percent capped to 0–100, windows without a numeric `used_percent` left out.
- `src/index.ts`: `usageOf(key: string, load: () => Promise<Usage>)` replaces `usageOf(folder)`, same keys and timing. A `codexAccounts()` lists `openai` credentials with `method === "oauth"`, resolves each (a rejection drops that one), keeps `CODEX_METHODS`, and maps to the RPC account. `accounts()` returns Claude then Codex. `status()` builds the claude-agent table and the openai table with one table helper; the openai one comes right after the openai credential list, a row of the active login reads `**name** (active)`, and its problems follow as for Claude. Update the RPC schema to the account shape above.
- `gui/init.ts`: rename `folder` to `id` in the `Account` type and its uses, so the typecheck passes. Nothing else in the GUI.

- [ ] **Step 5: Run the tests to see them pass**

Run: `npm test`
Expected: typecheck clean, all tests pass.

- [ ] **Step 6: Commit**

```bash
git add src/codex.ts src/usage.ts src/index.ts src/index.test.ts gui/init.ts
git commit -m "feat: show ChatGPT plan usage of Codex logins"
```

### Task 2: Logos and Codex accounts in the pill

**Files:**
- Create: `gui/icons/claude.svg`, `gui/icons/openai.svg`
- Modify: `gui/init.ts`, `gui/plugin.toml`, `README.md`

**Interfaces:**
- Consumes: the usage RPC account from Task 1.

- [ ] **Step 1: Add the logos**

The Claude and OpenAI marks from simple-icons (CC0), one `<path>` each, `fill="currentColor"`, `viewBox="0 0 24 24"`, no other attributes or elements.

- [ ] **Step 2: Draw them**

In `gui/init.ts`:
- `chip` and the popover heading put `ui.icon(account.provider === "openai" ? "openai" : "claude", { size: 14, color })` in front of the name, in the name's color.
- The chip's name stands out (`text-strong`) for the chat's Claude account and for the active Codex account.
- Pill order: the chat's account first, then the rest in the RPC's order.
- Popover badge: `pinned`, else `this chat`, else `active`.
- The `Automatic` row only shows with more than one claude-agent account, titled `Automatic (Claude)`.
- The pill's `label` becomes `Account usage`; the comment on `age` no longer names Anthropic.

`gui/plugin.toml` description: `Shows each Claude and Codex account's usage above the composer and switches between them`. README: a short "Codex" part under Usage saying ChatGPT sign-ins made with `/connect` show their plan usage, read from the undocumented `chatgpt.com/backend-api/wham/usage` with the login OpenCode saved, never refreshed or stored by the plugin. Where the pill is described, mention the provider logo in front of each account.

- [ ] **Step 3: Verify**

Run: `npm test`
Expected: typecheck of `gui/` clean, all tests pass.

- [ ] **Step 4: Commit**

```bash
git add gui/icons gui/init.ts gui/plugin.toml README.md
git commit -m "feat: provider logos and Codex accounts in the usage pill"
```

### Task 3: Check against the real login

- [ ] **Step 1:** Run `/reload` (or ask the user to), then call `account_status`. Expected: an `openai` table with figures for the connected login. A 403 from Cloudflare means a header is missing: compare with what OpenCode sends to `chatgpt.com/backend-api/codex` (`originator: opencode`, its user agent) and add only what is needed, with a test.
- [ ] **Step 2:** Ask the user to look at the pill and the menu in OpenCode Desktop: logos, order, `active` badge, figures.
