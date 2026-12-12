# madblox loops

Machine-readable specs for the repeatable agent workflows madblox is built
around: check the host, make an approved change in Roblox Studio, prove it
with headless gates, then playtest it and fix what the playtest exposes.

These YAML files are **specs for a future loop runner**. No runner ships in
this repository yet; a runner (a human following the file, or a program
driven by an agent) executes a loop by interpreting the spec under the
contract below. The schema is madblox's own, defined here.

## Index

| Loop | File | Trigger | Iterates? | Needs Studio? |
| --- | --- | --- | --- | --- |
| Development loop | [`dev-loop.yaml`](dev-loop.yaml) | Manual, with a user prompt | No (`max_iterations: 1`); a failed playtest hands off to `playtest-fix-loop` | Yes |
| Playtest–fix loop | [`playtest-fix-loop.yaml`](playtest-fix-loop.yaml) | `dev-loop` FAIL handoff, or manual with a scenario | Yes, bounded (default 5) | Yes |
| CI gate loop | [`ci-gate-loop.yaml`](ci-gate-loop.yaml) | Pull request opened/updated, or manual dispatch | No (`max_iterations: 1`) | No |

`ci-gate-loop.yaml` targets `devkit-template/` (the Rojo Dev Kit template
with its `rokit.toml` / `wally.toml` pins). That directory lands via PR #10,
which was **unmerged at the time of writing** — until it merges, the CI loop
is a spec for the template, not a runnable loop. The steps and commands are
the PR #10 contract: `rokit install`, `wally install`, `rojo build`,
`stylua --check`, then `rojo sourcemap` + `luau-lsp analyze`.

Skills and tools referenced by name (`uses:`) live alongside the loops:

| Name | Kind | Where |
| --- | --- | --- |
| `madblox-doctor` | tool | [`tools/madblox-doctor.sh`](../tools/madblox-doctor.sh) |
| `madblox-studio-loop` | skill | `skills/madblox-studio-loop/` |
| `madblox-rojo-project` | skill | `skills/madblox-rojo-project/` |
| `madblox-playtest-debug` | skill | `skills/madblox-playtest-debug/` |
| `madblox-luau-quality` | skill | `skills/madblox-luau-quality/` |
| `rokit`, `wally`, `rojo`, `stylua`, `luau-lsp` | commands | Pinned per-project by rokit; see `tools/README.md` |

## Schema

Every loop file has exactly these top-level fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `name` | string | Unique kebab-case loop name; matches the file name without `.yaml`. |
| `description` | string | What the loop does, in plain language. |
| `trigger` | mapping | `type` (when it starts) plus `event` (human-readable description of that event). Types in use: `manual`, `pr`, `invoked_by_loop`. |
| `inputs` | list of mappings | Named values the caller supplies. See input fields below. |
| `steps` | list of mappings | The work, in order. See step fields below. |
| `stop_conditions` | list of strings | Conditions that end the loop, checked after every step. Human-readable but specific: each names the step/outcome that triggers it. |
| `max_iterations` | int | Hard cap on iterations (see "Iterations" below). Must be ≥ 1. |

### Inputs

Each input has:

| Field | Type | Meaning |
| --- | --- | --- |
| `name` | string | snake_case identifier, unique within the loop. |
| `type` | enum | `string`, `path`, `int`, `bool`, or `enum`. |
| `required` | bool | If true, the runner must abort before step 1 when it is missing. |
| `default` | any or null | Value used when the caller does not supply the input. `null` means "no default; may stay unset only when `required: false`". |
| `description` | string | What the value means and what the runner does with it. |
| `allowed` | list of strings | Present only for `type: enum`; the runner must reject any other value before step 1. |

### Steps

Each step has exactly these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | snake_case, unique within the loop. Used in evidence paths (`<loop>/iter-<n>/<id>…`) and stop conditions. |
| `uses` | string | The skill or tool that performs the step, by name (see the table above). Command steps name the command (`rojo`, `stylua`, …). |
| `action` | string | Imperative instruction for whoever/whatever executes the step, including the exact commands or Studio MCP operations to run and what outcome counts as success. |
| `gate` | enum | `blocking`, `advisory`, or `none` (see "Gates"). |
| `on_fail` | enum | What the runner does when a blocking gate fails (see "Failure handling"). |

## Gates

- **`blocking`** — the step must succeed. A failure stops forward progress
  immediately; the runner applies the step's `on_fail` and records the
  evidence. Later steps never run to "average out" a failed gate.
- **`advisory`** — the result is recorded as evidence but never stops the
  loop. Used for the doctor step in `ci-gate-loop`, where Studio FAILs are
  expected on a headless machine.
- **`none`** — informational only (e.g. the final `stop_and_report` step of
  `playtest-fix-loop`); there is no pass/fail judgement to enforce.

A skipped step is **SKIPPED, never PASS**: when an input makes a step
inapplicable (no `project_path`, `read_only` approval mode), the runner
records the step as skipped with the reason. Silently treating "did not
run" as "passed" is how broken code ships.

## Failure handling (`on_fail`)

Applied when a `blocking` gate fails:

| Value | Runner behaviour |
| --- | --- |
| `abort` | Stop the loop now; verdict `FAIL` (or `ABORTED` where the loop distinguishes harness errors). Attach the step's evidence. |
| `report_and_stop` | Stop the loop now with a report to a human: what was tried, what the evidence shows, what is needed next. No further automated attempts. |
| `pause_for_human` | Stop and wait for a human decision (typically approval). Resuming requires an explicit human "proceed"; a denial ends the loop as a report, not a retry. |
| `next_iteration` | Count this iteration as spent and, if iterations remain, start the next iteration **from the first step** with fresh evidence. If none remain, the loop ends `EXHAUSTED`. |
| `fallthrough` | The failure is the expected branch: continue to the next step, which handles the failure case. Used by `evaluate_verdict` in `playtest-fix-loop` — PASS is caught by the stop conditions first; FAIL falls through to diagnosis in the same iteration. |
| `continue` | Record the failure and proceed. Only valid with `gate: advisory`. |

## Iterations

`max_iterations` is a **hard cap**, not a suggestion:

- For `max_iterations: 1` loops (`dev-loop`, `ci-gate-loop`) the body runs
  exactly once. Retrying is a new, separately triggered run.
- For `playtest-fix-loop`, one iteration is one full pass through `steps[]`:
  run the playtest, capture evidence, judge, diagnose, fix, recheck. The
  runner repeats the body until a stop condition fires or the cap — the
  caller's `max_fix_iterations` input if supplied, else the file's
  `max_iterations` (default 5) — is exhausted.
- The counter counts **attempted iterations**, incremented when an iteration
  starts. Retries inside a step (a tool call that fails and is retried) do
  not reset it, and `next_iteration` never starts iteration `cap + 1`.
- On exhaustion the loop verdict is `EXHAUSTED`: a report containing every
  iteration's evidence, handed to a human. Exhaustion is a normal,
  successful *execution* of the loop — the bug simply was not fixed within
  budget. Demonstrably unfixable-by-guessing is reported, never looped on.

Stop conditions are checked after every step, before the next step starts,
so e.g. a PASS verdict in `playtest-fix-loop` ends the loop immediately
without running diagnose/fix steps.

## Runner contract (what a future runner MUST enforce)

1. **Validate before running anything.** Reject (verdict `INVALID`, nothing
   executed) a spec with: missing top-level fields; duplicate step ids or
   input names; unknown `gate`/`on_fail`/`type` enum values; an `enum` input
   value outside `allowed`; a missing `required` input; `max_iterations`
   < 1; or a `continue` on_fail on a non-advisory gate.
2. **Gates are blocking.** A failed `blocking` gate must prevent every later
   step in that iteration from running, except the `fallthrough` case where
   the next step exists precisely to handle the failure. `abort` means abort.
3. **Iteration caps are hard** (see above). No hidden retries, no "one extra
   try", no resetting the counter because a fix "looked promising".
4. **Capture evidence per step.** For every step execution, record at minimum:
   loop name, step id, iteration number, `uses`, start/end time, the inputs
   in force (including the resolved iteration cap), exit code or verdict,
   and stdout/stderr (or the tool's output) saved under an evidence path
   naming the iteration and step. Playtest steps additionally capture the
   screenshot and console log files; edit steps capture a before/after diff
   or read-back. Evidence is captured on failure too — especially on failure.
5. **Honour `approval_mode` on write steps.** `read_only` never writes (the
   write step is recorded SKIPPED_READ_ONLY); `approve_edits` pauses via
   `pause_for_human` before writing; `full_auto` may write but must log
   every write as evidence. Approval decisions (who/when/what was approved)
   are themselves evidence.
6. **Pin the Studio target.** Before any write in Studio, confirm the target
   `studio_id` and place identity and record them. Studio MCP can reach any
   place the user can open; editing the wrong place is the worst available
   outcome, worse than aborting.
7. **Never publish.** Loops may `save_place`; publishing a place, uploading
   assets, or spending Robux is a separate human action outside every loop.
8. **Never log secrets.** Doctor output, command output, and Studio MCP
   results can contain paths and usernames; tokens and credentials must be
   redacted before evidence leaves the machine. Studio holds Open Cloud
   credentials for the user — a runner must never ask for, receive, or log
   them.
9. **Report SKIPPED gates by name.** The final report lists every step as
   PASS / FAIL / SKIPPED(+reason) / ADVISORY-FAIL, per iteration where
   applicable, plus the verdict: `PASS`, `FAIL`, `EXHAUSTED`, `ABORTED`,
   or `INVALID`. A run that skipped its gates must not read as a clean pass.
10. **Stop means stop.** When a stop condition fires or `on_fail` says stop,
    the runner does not run further steps "just to check". The report is the
    loop's output; the next move is a human decision or a new run.

## Verifying the specs

```sh
python3 -c "import yaml,glob; [yaml.safe_load(open(f)) for f in sorted(glob.glob('loops/*.yaml'))]; print('YAML_OK')"
```

That checks parseability only; semantic validation (rule 1 above) is the
future runner's job until a validator ships.
