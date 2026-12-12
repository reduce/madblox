# Animation slice (issue #8)

Prompt/spec → authentically rigged animated character → **visual audit
presented before insertion** → gated insert into the user's place, on
top of the merged #7 asset pipeline (`src/assets/`, `src/blender/` —
consumed, not edited here).

## Modules

| File | Role |
|---|---|
| `rig.ts` | Authentic Roblox rig contract: required R6/R15 bone names, tolerant inspection parsing, `validateRig`. |
| `audit.ts` | Visual audit capture: `ScreenshotAuditCapture` (frame sequence via the read-class `screen_capture` tool) behind a fakeable `AuditCaptureLike`. |
| `job.ts` | `AnimationJobService`: job state machine, pipeline delegation, rig gate, audit gate, gated insert. |
| `http.ts` | `registerAnimationRoutes(router, service)` route factory over a minimal `AnimationRouter` interface defined here. |

## Job state machine

```
queued → generating → validating_rig → capturing_audit
       → awaiting_audit → inserting → completed
any active state → failed | denied | cancelled
awaiting_audit --reject--> audit_rejected (terminal, no insert)
```

- **Generating** delegates to the merged `AssetPipeline` (#7) built
  *without* a place inserter, so the pipeline stops at an
  approved-but-uninserted `AssetRef` (upload + moderation polling
  included). Generation is therefore gated by the pipeline as
  `blender_generate_model` (write-class) through the shared
  `ApprovalGate` — no gate fork.
- **Rig validation** runs at export time via a wrapping sidecar, so
  an invalid rig fails with `ANIM_RIG_INVALID` *before* any permanent
  Open Cloud upload. (With a prebuilt pipeline injected instead, the
  same validation runs after completion and the diagnostic notes the
  upload already happened; insertion is still blocked.)
- **Audit capture** is read-class (`screen_capture`, decided through
  the same gate; reads never prompt). The service captures a frame
  sequence (default 6; `auditFrameCount` overrides) and rests in
  **`awaiting_audit` with the audit attached to the job** — the audit
  is presented before insertion completes by construction, and
  `runJob` returns without inserting. Empty/failed captures fail the
  job (`ANIM_AUDIT_CAPTURE_FAILED`); an animation without audit
  evidence is never inserted.
- **Decision**: `submitAuditDecision(id, "approve" | "reject", reason?)`
  is the only exit from `awaiting_audit` (besides `cancel`). Approve
  runs the write-gated (`fetch_asset`) insert via `placeAsset`;
  reject lands in terminal `audit_rejected` and the inserter is
  never called.

## Rig / audit contract

- `rigType: "r6" | "r15"` (default `r6`). Validation requires the
  exact authentic bone names in `rig.ts` (`REQUIRED_R6_BONES` /
  `REQUIRED_R15_BONES` — a labelled guess, confirm against a live
  Studio import) plus at least one reported animation clip, and the
  requested `clipName` when given.
- Inspection defaults to parsing bone/clip name lists out of sidecar
  result payloads (`bones`/`joints`/`clips`/`animations`/…,
  structured or nested); inject `rigInspector` for richer probes.
  Unrecognised shapes validate as invalid — never silently pass.
- Audit evidence on the job: `frames[]` (`index`, `captureId`,
  `summary`, raw result), optional sidecar `previewRef` (GIF-style
  preview), `capturedAt`, and the recorded decision. Evidence
  discipline (playtest-debug skill): claims point at captured frames;
  nothing here asserts visual quality the frames don't show.

## Licence posture

Workflow reimplemented originally from the pattern in
**dillydog580/animate-roblox-characters** (its own code MIT; credited
in `NOTICE.md`): authentic premade rigs, pose/clip planning, audited
loops, preview-from-final-frames. **No GPL code or assets are
bundled**: the upstream GPL-3.0 "Cautioned" Blender extension and its
separately-sourced R6 rig binary are *not* copied, vendored, or
redistributed (decision 004) — madblox bundles no rig at all; a rig
comes from the user's own Blender scene/sidecar at generation time.

## HTTP factory (mounting is a follow-up)

`registerAnimationRoutes` registers on any `AnimationRouter`
(`addRoute(method, pattern, handler)`; `:param` patterns):

```
POST /animation/jobs            {prompt, name?, rigType?, clipName?, format?, studioId?, auditFrameCount?} -> 202 {job}
GET  /animation/jobs            -> {jobs}
GET  /animation/jobs/:id        -> {job}        (audit attached once captured)
POST /animation/jobs/:id/cancel -> {job}
GET  /animation/jobs/:id/audit  -> {audit, job} (404 before capture)
POST /animation/jobs/:id/audit  {decision: "approve"|"reject", reason?} -> {job}
```

`httpServer.ts` is owned by parallel slice #9 and is deliberately
**not** edited here. Named follow-up for the mounting slice: adapt
the broker server's request handling to `AnimationRouter`, call
`registerAnimationRoutes(router, service)` with a service built over
the shared gate + Blender sidecar + Open Cloud transport + a
`fetch_asset` place inserter, and expose the service on the server
handle like `http.assets`.

## Proven vs blocked

- **Proven headlessly** (`companion/test/animation.test.ts`, part of
  the 47+ suite): fake sidecar + fake Open Cloud + fake audit frames
  — happy path prompt→rigged→audit→insert-ref; audit-reject blocks
  insert; invalid-rig diagnostic before upload; `read_only` denies
  generate; missing-sidecar diagnostic (no hang); screenshot audit
  adapter frame sequence; HTTP factory over a fake router.
- **Blocked live**: Blender and Studio are absent on the dev machine
  (decision 001), so no real rigged export, GIF render, Studio import,
  or in-place insertion has been observed. Live criteria stay open
  until run on a machine with both.

## Guesses (localise here / in `rig.ts` / `audit.ts` when live)

- Default export format `fbx`; R6/R15 canonical bone-name lists.
- `screen_capture` argument shape `{studio_id, capture_id}` (shared
  with the playtest slice; confirm against live `tools/list`).
- Sidecar rig payload field names for the default inspector.
- Audit default of 6 frames per job.
