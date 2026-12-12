# 004 — Licence policy for vendored / referenced code

- **Status:** Proposed — awaiting human approval.
- **Date:** 2026-12-11
- **Rule (from issue #1):** MIT/Apache vendoring ok; GPL/AGPL/source-available/custom =
  external-process or reference-only unless explicitly decided otherwise.
- **Evidence base:** repo research §3/§8 source index (licences read from repo `LICENSE*`
  files / GitHub API on 2026-12-10): `research/ropilot-like-roblox-studio.md`. Each row
  below cites that research section **and** the primary licence/repo URL it indexes, so
  the decision can be re-verified without trusting the research alone.

## 1. Policy

1. **Vendor/copy permitted (keep licence + notices):** MIT, Apache-2.0, BSD-2/3-Clause
   (none observed in scope), ISC. Attribution/NOTICE files must travel with vendored code.
2. **External-process or reference-only by default:** GPL (any version), AGPL, LGPL absent
   a specific linking review, MPL-2.0 absent a file-level compliance review,
   source-available/custom licences, and any repo with no licence file. "External-process"
   means madblox launches/configures the unmodified upstream tool/server as a separate
   program (the BloxBot pattern for Blender MCP, research §3.8) and ships no modified
   copy. "Reference-only" means study ideas/APIs, reimplement cleanly, copy no code.
3. **Explicit-decision override only:** a non-permissive licence may be vendored/linked
   only by a dated ADR naming the repo, version/commit, licence file URL, and the
   resulting obligations (copyleft scope, source-offer, network-use duties). Silence =
   external/reference-only.
4. **Split-licence repos are treated per-component**, using the *more* restrictive term
   for any component whose scope is UNKNOWN.
5. **No-licence = all rights reserved.** Absence of a `LICENSE` file is never treated as
   permission.

## 2. Application to the researched landscape (research §3/§8)

| Repo / component | Licence (primary evidence) | Disposition |
|---|---|---|
| `paralov/app-bloxbot-ai` (BloxBot) — desktop app, `StudioMcpBroker` pattern | MIT — <https://github.com/paralov/app-bloxbot-ai> (research §3.8, ref [3]) | **Vendor/fork permitted** (keep MIT notice). Best template per research. |
| `genex-games/genex-desktop` (Genex) | MIT — <https://github.com/genex-games/genex-desktop> (research §3.7, ref [21]) | **Vendor/reference permitted** (keep notice). Roblox bridge depth UNKNOWN (research §3.7) — re-verify before copying architecture claims. |
| `EL4CTEO/roblox-skills` (23 skills) | MIT — <https://github.com/EL4CTEO/roblox-skills> (research §3.9, ref [9]) | **Vendor permitted** as bundled knowledge layer (keep notice). |
| `gamedev-skills/awesome-gamedev-agent-skills` | Apache-2.0 — <https://github.com/gamedev-skills/awesome-gamedev-agent-skills> (research §3.6, ref [10]) | **Vendor permitted** (keep `LICENSE` + `NOTICE` if present). |
| `rokit` toolchain (`rojo-rbx/rokit`) | MIT — <https://raw.githubusercontent.com/rojo-rbx/rokit/main/README.md> (research §4.4, ref [27]) | **Tool use / vendor permitted** (keep notice). |
| Rojo, Wally, StyLua | MPL-2.0 — <https://raw.githubusercontent.com/rojo-rbx/rojo/master/README.md>, <https://raw.githubusercontent.com/UpliftGames/wally/main/README.md>, <https://raw.githubusercontent.com/JohnnyMorganz/StyLua/main/README.md> (research §4.4, refs [26][28][29]) | **External tools by default.** MPL-2.0 file-level copyleft: do not copy MPL-covered files into a closed binary without a file-level review + source-offer plan (policy §1.2). |
| `dillydog580/animate-roblox-characters` | Repo-authored code MIT; bundled Cautioned extension GPL-3.0-or-later; R6 rig binary **not** redistributed (fetched at install, pinned hashes) — <https://github.com/dillydog580/animate-roblox-characters> (research §3.5, ref [19]) | **Split:** MIT workflow/skill text may be adapted (keep notice); GPL extension = external/reference-only; never redistribute the rig binary. |
| `ahujasid/mcp-for-blender` | GPL-3.0 (repo `LICENSE`); a `LICENSE-MIT` also exists — scope **UNKNOWN** without full audit — <https://github.com/ahujasid/mcp-for-blender> (research §3.3, ref [6]) | **External-process only** (launch/configure unmodified, pinned version). Do not link/copy into madblox. Treat `LICENSE-MIT` scope as UNKNOWN until audited. |
| `wrong-nebula/sculta` | GPL-3.0 — <https://github.com/wrong-nebula/sculta> (research §3.4, ref [8]) | **External-process only** (separate CLI/MCP server). Linked helper engines' licences UNKNOWN (research §3.4) — audit before any use. |
| `S4US/Roqer` | AGPL-3.0-or-later + LibMP additional permission (`NOTICE.md`/`LICENSE`); older ≤0.1.6 releases were MIT — <https://github.com/S4US/Roqer> (research §3.10, refs [23][24]) | **Reference-only by default.** Copying into a network-service/closed madblox triggers AGPL duties. Feature checklist yes; code no. Pinning an old MIT release instead would need its own explicit decision (policy §1.3) — not assumed. |
| `mifsopo1/MifBlender` | **Split:** add-on MIT; MCP server/launcher/setup custom source-available — free incl. commercial, modify for own use, but "You may not sell or sublicense the Server… may share it only unchanged…and may not publish a changed copy" — <https://raw.githubusercontent.com/mifsopo1/MifBlender/main/LICENSE.txt> and <https://raw.githubusercontent.com/mifsopo1/MifBlender/main/src/mifblender_mcp/mcp-server/LICENSE> (research §3.2, refs [16][17]) | Add-on MIT per its terms; **server = external/user-installed only, never redistributed modified.** Book CC BY-NC-ND: reference-only, no adaptations shipped. |
| `SyphoDev-yt/roblox-ai-skills` | Custom "free licence", NOT OSI; commercial use in own projects allowed, but "You may not sell these skills, or a modified copy of them, or put them in a paid bundle" — <https://raw.githubusercontent.com/SyphoDev-yt/roblox-ai-skills/master/LICENSE.txt> (research §3.1, ref [15]) | **Reference-only for a paid madblox.** Do not embed/copy into a paid bundle. Ideas/structure may inform clean-room reimplementation. |

## 3. Mechanics

- Every vendored component gets an entry: repo URL, commit/version, licence URL, notice
  text, and disposition (vendor / external / reference) in a `THIRD-PARTY-LICENSES`
  inventory at ship time. This decision authorises the *categories*; the inventory is
  where per-component compliance is recorded.
- External-process integrations must pin upstream version, verify downloads (hashes where
  upstream provides them — BloxBot's SHA-256-pinned Blender/uv downloads are the pattern,
  research §3.8), and never patch/redistribute the tool inside madblox installers unless
  its licence expressly allows it.
- Skill/text assets are code for licence purposes: same dispositions apply (SyphoDev row).
- If a repo's licence file disagrees with its GitHub API SPDX tag, the licence *file*
  governs (research §3 preamble) and the discrepancy is logged as UNKNOWN-risk.

## 4. Unknowns (explicit)

- Scope of `ahujasid/mcp-for-blender`'s `LICENSE-MIT`: **UNKNOWN** (research §3.3).
- Sculta helper-engine licences: **UNKNOWN** (research §3.4).
- Genex Roblox bridge internals/licence coverage per file: **UNKNOWN** until source audit
  (research §3.7).
- Whether madblox will be distributed closed-source, open-source, or as a network service
  materially affects GPL/AGPL analysis: product-level decision **UNKNOWN** here; this
  policy is written conservatively for all three.

## 5. Sources

- Repo research §§3–4, §8 (source index refs [3][6][8][9][10][15][16][17][19][21][23][24][26][27][28][29]):
  `research/ropilot-like-roblox-studio.md`
- Primary repo/licence URLs: table in §2 above.
