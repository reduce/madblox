# 003 — Roblox policy: subscription-routing / third-party companion app

- **Status:** Proposed — awaiting human approval.
- **Date:** 2026-12-11
- **Question:** What do primary Roblox sources permit/prohibit for a local companion that
  brokers the official Studio MCP server to the user's own AI client (the madblox shape),
  including where that companion also touches Roblox APIs/OAuth/Open Cloud?

## 1. Primary sources

- Roblox Terms of Use (effective November 1, 2026), User + Creator Terms:
  <https://en.help.roblox.com/hc/en-us/articles/115004647846-Roblox-Terms-of-Use>
- Creator Third Party App Policy:
  <https://en.help.roblox.com/hc/en-us/articles/37924211313044-Creator-Third-Party-App-Policy>
- Creator Third Party App Terms:
  <https://en.help.roblox.com/hc/en-us/articles/15887203369620-Creator-Third-Party-App-Terms>
- Creator Hub, "Connect to the Roblox Studio MCP server":
  <https://create.roblox.com/docs/studio/mcp> ·
  <https://create.roblox.com/docs/studio/mcp.md>
- Creator Hub, "Use Open Cloud with the Studio MCP server" (via repo research §4.2):
  <https://create.roblox.com/docs/studio/mcp-open-cloud>

## 2. Findings

### 2.1 Roblox expressly supports connecting third-party AI clients to Studio MCP

The official docs instruct users to connect Claude Code, Codex CLI, Claude Desktop,
Cursor, Gemini CLI, VS Code, Antigravity via quick-connect, JSON config, or CLI command
against the built-in local `stdio` server:
<https://create.roblox.com/docs/studio/mcp.md>. The same page warns: "MCP clients can read
and modify content in any place you can open in Studio, not only the place you have open.
Make sure to only connect clients you trust."
(<https://create.roblox.com/docs/studio/mcp.md>)

**Consequence:** A user locally connecting their own trusted MCP client to their own
Studio is a documented, supported workflow — not a circumvention. A companion whose role
is limited to launching/brokering that official local server (stdio → the user's client)
sits inside this documented shape; a companion that bypasses it does not.

### 2.2 Creator Terms §3.7–3.8 govern any app that touches Roblox systems/APIs

- §3.7 (Use of Roblox APIs): access an API "only by the means described in the documentation
  of that API, and refrain from misrepresenting or masking your identity or your API
  Client's identity"; "not sublicense an API for use by a third party"; protect user
  information; Roblox may monitor and suspend API access.
  (<https://en.help.roblox.com/hc/en-us/articles/115004647846-Roblox-Terms-of-Use>, Creator Terms §3.7)
- §3.8 (Creator third-party apps): "If you develop or operate any application that
  interacts with or utilizes Roblox systems, data, or services (including any OAuth 2.0
  application or API Client), you agree to comply with the Creator Third Party App Policy.
  Your app must accurately obtain and disclose all permissions and consents required from
  users to use the app."
  (<https://en.help.roblox.com/hc/en-us/articles/115004647846-Roblox-Terms-of-Use>, Creator Terms §3.8)
- §3.6.1: creators using third-party AI services must comply with those services' terms,
  disclose AI use to users where AI interacts with users, and implement risk-prevention
  measures (same URL, Creator Terms §3.6.1). Dev-time coding assistance is distinct from
  in-game/runtime AI; runtime duties are separate (see repo research §5, citing
  <https://create.roblox.com/docs/generative-AI>), but §3.6.1 is the Creator Terms hook.
- §4.3: the API/Documentation licence is "limited, non-exclusive, non-sublicensable,
  non-transferable … revocable", and forbids reverse-engineering the APIs, redistributing/
  syndicating access, circumventing technical/security measures, and exceeding rate/usage
  limits (same URL, Creator Terms §4.3).

### 2.3 Creator Third Party App Policy — hard constraints

(<https://en.help.roblox.com/hc/en-us/articles/37924211313044-Creator-Third-Party-App-Policy>)

- **Minimal scopes, no borrowed keys:** "only request access to specific scopes required
  for your app's functionality"; "Do not request API keys from other Roblox Users."
- **Prohibited on behalf of users** (without the stated consent/exceptions): automatically
  joining an experience; "Executing automated in game actions such as movements";
  claiming rewards/currency; automating trades without consent; platform-abuse automation
  including "Repeated log in attempts", "Captcha solves", "Simulating user actions such
  as clicks, scrolls, views".
- **Data:** "You may not sell any data obtained through Roblox APIs"; "You may not utilize
  any user data for the training of AI or language learning models"; expunge API data if
  access is lost; strict limits on sharing/tracking user identifying information and on
  combining Roblox data with outside data.
- **Recognised category:** "Creation & Productivity Tools" (tools "primarily used for the
  creation & editing of content, and managing experience lifecycle") have an allowed-scope
  list — evidence Roblox contemplates legitimate creator-tooling apps, subject to review.

### 2.4 Account/credential rules (User Terms)

"Selling your Account, selling your access credentials, or contributing to the unauthorized
use of your Account is strictly prohibited" and users are responsible for actions taken
with their credentials.
(<https://en.help.roblox.com/hc/en-us/articles/115004647846-Roblox-Terms-of-Use>, User Terms §2.4)

**Consequence:** madblox must never collect Roblox passwords, cookies, or session tokens,
nor act *as* the user against Roblox remotely. The official MCP/Open Cloud path avoids
this: per repo research §4.2, `open_cloud_invoke` lets the client call Open Cloud "without
an API key; Studio holds credentials, client never sees them, and only the user can grant
scopes" (<https://create.roblox.com/docs/studio/mcp-open-cloud>).

## 3. Assessment for the madblox shape

- **Supported core:** local companion → official Studio MCP (`stdio`, official binary
  path on macOS `<…>/StudioMCP`, Windows `%LOCALAPPDATA%\Roblox\mcp.bat`) → user's own
  MCP client. This is the documented workflow (§2.1). No primary Roblox source found in
  this pass prohibits a local broker of the official server, and none prohibits the user
  choosing their own AI client — the *subscription* question is the AI provider's terms
  (see `002-provider-terms-subscription-routing.md`), not Roblox's.
- **Conditions madblox must honour:** per-instance `studio_id` targeting + visible trust/
  approval UX (official warning, §2.1); accessed APIs only via documented means with true
  identity (§3.7); minimal OAuth scopes and no requesting other users' API keys (§2.3);
  no automated in-experience actions on a user's behalf outside consented Studio
  playtesting (§2.3) — note the tension: official MCP playtest/input tools simulate input
  *inside the creator's own Studio session*, which is the documented purpose, whereas
  automating actions in live experiences on users' accounts is prohibited; keep the line
  there. No selling API data; no training AI models on Roblox user data (§2.3) — prompts/
  place content sent to the user's chosen LLM must be handled under that provider's terms
  and must not be retained by madblox for training.
- **UNKNOWN:** Whether a purely local, zero-credential MCP broker (no Roblox OAuth, no
  Open Cloud API keys, no hosted runtime) must enrol in the Creator Third Party App
  **Program** (Terms article:
  <https://en.help.roblox.com/hc/en-us/articles/15887203369620-Creator-Third-Party-App-Terms>)
  or merely comply with the Policy as a Creator-term obligation. No primary source read
  here cleanly answers enrolment applicability for a local-only broker; **do not assert
  "Roblox-approved"** until Roblox confirms. Likewise, whether brokering to a *hosted*
  inference backend changes the analysis is **UNKNOWN** — assume hosted = fully in scope
  for §3.7/§3.8 + Policy review.
- **UNKNOWN:** Any Roblox position on charging money for a Studio companion as such. No
  primary source found here prohibits charging for creator tooling; Creator Store plugin
  sales for USD are contemplated by Creator Terms §3.2 (same TOS URL), but that covers
  plugins/assets, not a desktop companion's pricing. Pricing clearance: **UNKNOWN**.

## 4. Decision recommended (for human approval)

1. Build only on the official MCP path; never scrape, inject into, or reverse-engineer
   Studio/APIs (Creator Terms §§3.7, 4.3).
2. Zero Roblox credential custody: no passwords/cookies/API keys collected from users;
   Open Cloud only via official MCP permission grants.
3. Minimise scopes/data; no user-data training; no sale/sharing of API data; expunge on
   access loss (Policy §2.3).
4. Foreground the trust model in UX: which `studio_id`, what the client can read/modify,
   approvals for mutating/playtest tools.
5. Gate any hosted/remote or OAuth-API-key feature behind a fresh Roblox-policy review
   and, if required, Program enrolment — applicability is UNKNOWN today.

## 5. Sources (all primary)

- <https://en.help.roblox.com/hc/en-us/articles/115004647846-Roblox-Terms-of-Use>
- <https://en.help.roblox.com/hc/en-us/articles/37924211313044-Creator-Third-Party-App-Policy>
- <https://en.help.roblox.com/hc/en-us/articles/15887203369620-Creator-Third-Party-App-Terms>
- <https://create.roblox.com/docs/studio/mcp> / <https://create.roblox.com/docs/studio/mcp.md>
- <https://create.roblox.com/docs/studio/mcp-open-cloud>
- Repo research §4.1–4.3, §5: `research/ropilot-like-roblox-studio.md`
