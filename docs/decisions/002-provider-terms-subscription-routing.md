# 002 — Provider terms: may a third-party companion route a user's Claude/Codex subscription?

- **Status:** Proposed — awaiting human approval. **This is a gating compliance decision;
  do not soften it in product copy.** Findings below are deliberately plain.
- **Date:** 2026-12-11
- **Question:** May madblox (a third-party desktop companion) drive/use a user's *personal*
  Claude or ChatGPT/Codex **subscription** — as opposed to (a) the user running Anthropic's /
  OpenAI's own CLI themselves, or (b) the user supplying an **API key** / Console billing?

There are two materially different architectures, and the terms treat them differently:

- **Mode S (spawn):** madblox launches the user's already-installed, unmodified Claude Code
  or Codex CLI locally, with the user's own sign-in inside that CLI, and brokers MCP tools
  (e.g. Studio MCP) to it.
- **Mode T (token/API):** madblox itself calls Anthropic/OpenAI APIs using the user's
  subscription OAuth token (or its own embedded client impersonating a first-party app).

Mode T is where the prohibitions bite. Mode S is **not** clearly blessed either (below).

## 1. Anthropic (Claude subscription)

Primary sources:

- Consumer Terms of Service (effective Oct 8, 2025):
  <https://www.anthropic.com/legal/consumer-terms>
- Commercial Terms of Service (effective Jun 17, 2025; govern API keys/Console):
  <https://www.anthropic.com/legal/commercial-terms>
- Help Center, "Log in to your Claude account": <https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account>
- Help Center, "Use your Claude Platform account in a third-party app" (Linked Billing):
  <https://support.claude.com/en/articles/18467148-use-your-claude-platform-account-in-a-third-party-app>
- Help Center, "Offer linked billing in your platform" (developer side):
  <https://support.claude.com/en/articles/18467110-offer-linked-billing-in-your-platform>

Findings:

1. **Subscription usage is for Anthropic's native apps.** "Subscription plans can only be
   used by subscribers, and the usage included in these plans is designed to support
   ordinary use of native Anthropic applications, including the Claude web, desktop, and
   mobile applications and Claude Code."
   (<https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account>)
2. **Third-party access is directed to API keys / Linked Billing, not the subscription
   login.** "The preferred way to access Anthropic services using third-party software,
   tools, or services ('third-party tools'), including open-source projects, is through API
   key authentication through Claude Console or a supported cloud provider, or through
   linked billing in apps that offer it."
   (<https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account>)
3. **A narrow, discretionary exception exists — and it can bill credits instead of the
   subscription.** "Anthropic may at its discretion allow paid subscribers who have enabled
   usage credits to use certain third-party tools to access Anthropic services included in
   paid subscription plans, but reserves the right to draw use of such third-party tools
   from usage credits rather than subscription limits. Users are responsible for any usage
   credit charges incurred this way."
   (<https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account>)
4. **Routing against subscription limits / misrepresentation is prohibited.**
   "Use of third-party tools that misrepresent their identity to Anthropic's servers,
   attempt to route third-party traffic against subscription limits, or otherwise violate
   applicable terms or policies is prohibited and may be enforced against."
   (<https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account>)
   The same prohibition is repeated for developers building products for others
   (same URL).
5. **Consumer Terms independently bar key/login sharing and non-API automation:**
   "You may not share your Account login information, Anthropic API key, or Account
   credentials with anyone else. You also may not make your Account available to anyone
   else." (<https://www.anthropic.com/legal/consumer-terms> §2)
   And, except via an API key or where Anthropic "otherwise explicitly permit[s]" it,
   accessing the Services "through automated or non-human means, whether through a bot,
   script, or otherwise" is prohibited.
   (<https://www.anthropic.com/legal/consumer-terms> §3)
6. **Linked Billing is the sanctioned third-party path — and subscriptions cannot use it.**
   Linked Billing "lets an administrator (Admin or Billing member) link your Claude
   Console organization to an app. You pay Anthropic directly for your usage in that app,
   and you never share an API key" (the article also states Linked Billing is in beta)
   (<https://support.claude.com/en/articles/18467148-use-your-claude-platform-account-in-a-third-party-app>).
   "The following can't be linked: … Claude subscription plans (Pro, Max, Ultra, Team, and
   Enterprise) can't be linked" (same URL). Developer docs: a new app starts in testing
   (≤10 test users, ≤$50/mo each), Anthropic reviews the app before it is live, and the
   app's domain must be verified
   (<https://support.claude.com/en/articles/18467110-offer-linked-billing-in-your-platform>).

**Assessment (Anthropic):** Mode T (madblox harvesting/replaying a user's Claude
subscription OAuth token) falls squarely in the prohibited pattern (findings 4–5) and must
not be built. Mode S (spawning the user's genuine Claude Code) does not misrepresent
identity *if* Claude Code runs unmodified with the user's own login — but whether Anthropic
treats a companion that drives Claude Code headlessly/programmatically as permitted
"third-party tool" use, as the discretionary usage-credit exception (finding 3), or as
prohibited automation (finding 5), is **UNKNOWN** from the primary sources above. No
primary Anthropic source found in this pass blesses companion-driven Claude Code under a
personal subscription. **Do not market or guarantee "use your Claude plan in madblox"
until Anthropic confirms in writing, or until the sanctioned paths are implemented:
user's own Console API key, or Linked Billing (Console org, never a subscription plan).**

## 2. OpenAI (ChatGPT / Codex subscription)

Primary sources:

- Sign in with ChatGPT Terms (effective November 4, 2026):
  <https://openai.com/policies/sign-in-with-chatgpt-terms/>
- Terms of Use (individual services): <https://openai.com/policies/row-terms-of-use/>
- Help Center, "Using your ChatGPT plan in other apps and sites":
  <https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites>
- Help Center, "Using Codex with your ChatGPT plan":
  <https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan>
- Developer docs, "Sign in with ChatGPT — token sharing for open-source":
  <https://developers.openai.com/siwc/token-sharing-open-source>

Findings:

1. **A sanctioned third-party path exists: Sign in with ChatGPT (SIWC).** The SIWC Terms
   govern SIWC use "in an application you develop or maintain" and expressly contemplate
   that users may "use that connection to power features or perform actions in your app"
   and "enable users to apply their ChatGPT plans in your app" (§§1–2.2):
   <https://openai.com/policies/sign-in-with-chatgpt-terms/>
2. **Plan usage in participating apps is a real, user-consented feature.** "If you have a
   Go, Plus, Pro, or Business plan, you can also choose to use your ChatGPT plan for AI
   requests in participating commercial apps and sites that support this feature", and
   "Supported open-source tools remain available to all ChatGPT users."
   (<https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites>)
   Signing in shares only basic account info (name, email, profile picture); it "does not
   by itself give the app or site access to your ChatGPT conversations or memories, and it
   does not share an OpenAI API key" (same URL).
3. **Open-source / locally hosted apps have a documented token path; paid or remotely
   hosted apps are gated.** "These docs explain ChatGPT plan usage for open-source and
   locally hosted apps. If you're interested in offering it in a paid or remotely hosted
   app, complete the interest form."
   (<https://developers.openai.com/siwc/token-sharing-open-source>)
   The Help Center likewise directs commercial partners to an interest form
   (<https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites>).
4. **Hard constraints on plan usage (§3.1 of the SIWC Terms), each verbatim:**
   - No pooling/rotation/bypass: must not enable "Creating multiple accounts, splitting
     usage, rotating accounts, or otherwise bypassing usage limits. Pooling, transferring,
     reselling, gifting, or sharing ChatGPT plan usage or Authentication Tokens… Using one
     user's subscription to fulfill another user's requests."
   - User control: "Requests must originate from the user's local runtime or a remote
     runtime only that user controls."
   - User authorisation: "Requests must be for the authenticated user and arise from their
     activity or expressly authorized automations or background processes. Obtain express
     consent before background use. Another user's activity must not trigger requests to
     the authenticated user's account."
   - Connected-app only: "Use the user's plan only for the application they connected. Do
     not provide general-purpose API access for other tools or unrelated requests."
   - **No charge:** "Users must be able to use their ChatGPT plan through SIWC without
     paying you or upgrading to a paid version of your application."
   (All: <https://openai.com/policies/sign-in-with-chatgpt-terms/> §3.1)
5. **Tension to resolve before monetising:** the Help Center says "The app may charge
   separately for its subscription, infrastructure, services, or premium features"
   (<https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites>),
   while SIWC §3.1 says plan use through SIWC must be available "without paying you or
   upgrading to a paid version". How these reconcile for a paid companion is **UNKNOWN**
   from the primary sources read; treat OpenAI partner approval as required for a paid /
   remotely hosted offering (finding 3).
6. **Codex itself:** "When you sign in to Codex using an existing ChatGPT account, the
   ChatGPT Terms of Use and Privacy Policy — or the corresponding online services
   agreement for OpenAI API and ChatGPT Enterprise, Education or Business Users — apply to
   data shared between Codex and ChatGPT."
   (<https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan>)
   The individual Terms of Use also bar sharing account credentials / making an account
   available to anyone else (<https://openai.com/policies/row-terms-of-use/>).
   As with Anthropic, spawning the user's genuine, unmodified Codex CLI (Mode S) is a
   different act from madblox replaying the user's token itself (Mode T); no primary
   source read here expressly blesses Mode S, so it remains **UNKNOWN** either way —
   but unlike Anthropic, OpenAI provides an explicit sanctioned integration (SIWC) to
   pursue instead of guessing.

**Assessment (OpenAI):** Mode T is permitted **only** through SIWC, only for eligible
plans/apps, only from the user's local (or user-controlled) runtime, only for that
connected app, with express consent for background use, and — per §3.1 — without charging
the user to use their plan through SIWC. A paid or remotely hosted madblox must go through
OpenAI's commercial-partner interest form; eligibility is **UNKNOWN** until OpenAI accepts
it. Reusing Codex CLI credentials/tokens inside madblox's own client is not the SIWC flow
and must not be assumed permitted.

## 3. Decisions recommended (for human approval)

1. **Do not build Mode T for Anthropic at all.** No harvesting, storing, or replaying of
   Claude subscription OAuth tokens; no client that impersonates Claude Code. Sanctioned
   Anthropic paths only: user's own Console API key, or Linked Billing (beta, Console
   orgs only — subscriptions explicitly cannot link).
2. **Treat Mode S (spawning genuine Claude Code/Codex) as UNKNOWN-permitted, not as a
   compliance clearance.** It may be prototyped internally, but shipped product claims
   ("bring your Claude/Codex plan") require written provider confirmation or the
   sanctioned paths above. Copy must not promise subscription routing today.
3. **For OpenAI, pursue SIWC properly** (own client identity, browser OAuth consent,
   local-only token storage, per §3.1 constraints) and complete the commercial-partner
   interest form before any paid/remotely-hosted plan-usage offering. Resolve the
   "no charge" vs Help Center "may charge separately" tension with OpenAI in writing.
4. **Default supported modes at MVP:** (a) user's own API key (Anthropic Console / OpenAI
   API), (b) local models / OpenAI-compatible endpoints, (c) spawn-user's-CLI only behind
   an explicit "provider terms may prohibit this; use at your own risk" gate **if** humans
   approve that risk. BloxBot's existing "at your own risk" phrasing for Claude-plan use
   (repo research §3.8, `research/ropilot-like-roblox-studio.md`) is evidence the risk is
   real, not a clearance.
5. Re-verify all URLs above at implementation time; these terms change (Anthropic Consumer
   Terms effective Oct 8, 2025; OpenAI SIWC Terms effective November 4, 2026).

## 4. Unknowns (explicit)

- Whether companion-driven (headless/scripted) genuine Claude Code under a personal
  subscription is permitted, usage-credit-billed, or prohibited: **UNKNOWN**.
- Whether OpenAI will admit a paid madblox companion to SIWC plan usage, and on what
  charging terms: **UNKNOWN**.
- Whether either provider's *business* plans (Team/Business/Enterprise) change the above
  for administrator-consented workspaces: partially documented (admin controls exist for
  SIWC/Business), but madblox-as-third-party eligibility for them is **UNKNOWN**.

## 5. Sources (all primary)

- <https://www.anthropic.com/legal/consumer-terms>
- <https://www.anthropic.com/legal/commercial-terms>
- <https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account>
- <https://support.claude.com/en/articles/18467148-use-your-claude-platform-account-in-a-third-party-app>
- <https://support.claude.com/en/articles/18467110-offer-linked-billing-in-your-platform>
- <https://openai.com/policies/sign-in-with-chatgpt-terms/>
- <https://openai.com/policies/row-terms-of-use/>
- <https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites>
- <https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan>
- <https://developers.openai.com/siwc/token-sharing-open-source>
- Repo research §4.5/§7.1 (BloxBot "at your own risk" flag): `research/ropilot-like-roblox-studio.md`
