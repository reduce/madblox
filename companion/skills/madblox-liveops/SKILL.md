---
name: madblox-liveops
description: Answer basic liveops questions about a Roblox experience — Open Cloud analytics such as daily/monthly active users, visits, retention, revenue, game-pass and developer-product sales, and player sessions — through the companion's gated Open Cloud surface, within the user's own Studio-held scopes.
keywords: liveops analytics open-cloud opencloud retention metrics revenue visits dau mau players sessions gamepasses passes universe
---

# madblox-liveops

Answer "how is my game doing?" questions with numbers pulled live
through the companion, never from memory or vibes. Queries go out
through Studio's credential-free `open_cloud_invoke` tool (Studio
holds the Open Cloud credentials and per-user/per-game permission
scopes; madblox never sees an API key) and every query is
**write-class and approval-gated** in the companion — even pure
analytics reads, because the same tool and scopes can spend or act.
If the approval mode denies the query, report the denial; do not
work around it.

## When to use

- Basic liveops Q&A: DAU/MAU, visits, retention, revenue aggregates,
  game-pass / developer-product sales, player-session counts for a
  universe the user owns or administers.
- Comparing two windows the user names (this week vs last week) —
  ask for the exact dates when they are missing.
- Sanity-checking a launch or update: did visits/retention move
  after the change?

Do not use this skill to publish, upload, change settings, grant
access, or spend Robux. Those are separate, explicitly approved
operations outside this skill's allow-list.

## Procedure

1. **Pin the question.** Restate it as one operation plus a window:
   "`daily_active_users` for universe U, last 7 days". If the
   universe or window is missing, ask — never guess ids or dates.
2. **Pick the operation** from the allow-list in
   `src/liveops/liveops.ts`: `daily_active_users`,
   `monthly_active_users`, `visits`, `retention`, `revenue`,
   `game_passes`, `developer_products`, `player_sessions`.
   Anything else is refused by the client before Studio is called;
   say so and offer the closest supported operation.
3. **Run the gated query** (`POST /liveops/query`, or the chat-turn
   executor seam). In `read_only` approval mode the query is denied
   by design — tell the user to switch mode for a liveops answer,
   and offer read-only local evidence (console, playtest) instead
   of inventing numbers.
4. **Answer with the evidence.** Quote the returned figures, the
   universe, and the window. Label anything the result does not
   contain as unknown. If the query failed (scope, universe,
   network), report the diagnostic and the likely fix (Studio-held
   scopes belong to the signed-in user) — never fabricate a metric.

## Safety & limits

- **Write-class, always.** `open_cloud_invoke` is publish- and
  spend-adjacent; the companion classifies every liveops operation
  as write and gates it. No operation in the allow-list mutates the
  experience, but the gate stays because the tool surface can.
- **User's scopes only.** Results are whatever the user's Studio
  sign-in may read. A missing scope is a permissions answer, not a
  reason to retry with different parameters until something works.
- **No keys, ever.** madblox holds no Open Cloud API key and never
  asks for one. Do not ask the user to paste credentials into chat.
- **Numbers need provenance.** Date window, universe id, operation,
  and the raw summary travel with every answer.

## Verification

- The answer cites figures from a query run this session, with
  universe and window named.
- Denials and failures are reported as denials/failures, with the
  diagnostic code — never papered over with estimates.
- Nothing was published, uploaded, or spent: analytics reads only,
  through the gated tool.

## Failure modes

- **Denied in read_only mode:** expected. Explain the mode, offer
  to re-run after the user raises approval, stop there.
- **Scope missing:** Studio's signed-in user lacks the Open Cloud
  scope for that universe/operation. Report which scope the
  diagnostic implies; the user fixes it in Studio, not in chat.
- **Empty/zero result:** may be real (new universe, quiet window)
  or wrong window. Re-confirm universe + dates with the user
  before concluding the game has no players.
- **Schema surprises:** `open_cloud_invoke` argument/result schemas
  are not published in the official MCP docs; if the helper rejects
  the shape, surface the raw error and flag the guess — do not
  silently translate or retry blindly.
