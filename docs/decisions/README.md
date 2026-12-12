# docs/decisions — issue #1 spike + gating decisions

All records are **Proposed — awaiting human approval**. The orchestrator gates merge on
human approval of these compliance decisions; nothing here is a clearance to ship.

| # | Record | Outcome in one line |
|---|---|---|
| 001 | [Studio MCP spike](001-studio-mcp-spike.md) | **Blocker:** Roblox Studio not installed on this Mac (both agent CLIs present + signed in). Loop not demonstrated; runbook included. |
| 002 | [Provider terms: subscription routing](002-provider-terms-subscription-routing.md) | Anthropic: subscriptions are for native apps; third-party = API key or Linked Billing (subscriptions can't link). OpenAI: SIWC is the sanctioned path, with hard constraints incl. no-charge plan use. Companion-spawned CLIs: UNKNOWN-permitted. |
| 003 | [Roblox policy: third-party companion](003-roblox-policy-third-party-companion.md) | Official MCP client connection is a documented workflow. API/OAuth use is conditioned by Creator Terms §§3.6–3.8/4.3 + Third Party App Policy (minimal scopes, no borrowed keys, no user-data training). Program-enrolment applicability for a local broker: UNKNOWN. |
| 004 | [Licence policy](004-licence-policy.md) | MIT/Apache (+BSD/ISC) vendor ok w/ notices; GPL/AGPL/source-available/custom = external-process or reference-only; MPL external-by-default. Per-repo table. |
| 005 | [First platform](005-first-platform.md) | macOS-first (Apple Silicon), Windows second, Linux UNKNOWN/later. |

Sources are primary (Anthropic/OpenAI/Roblox legal + docs pages; repo `LICENSE` files via
`research/ropilot-like-roblox-studio.md` §8) and cited inline in each record. Anything
not found in a primary source is marked UNKNOWN in place.
