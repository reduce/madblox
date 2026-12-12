---
name: madblox-playtest-debug
description: Run a bounded playtest → evidence → diagnose → fix → re-test loop in Studio using play controls, console output, screenshots, and input simulation.
---

# madblox-playtest-debug

Reproduce a problem in a real playtest, capture evidence (console logs,
screenshots, observed behaviour), fix the smallest thing that explains the
evidence, and re-run the *same* reproduction to prove the fix. Bounded
iterations, evidence over vibes. Uses the official Studio MCP playtest
surface (research §4.1); pairs with the `playtest-fix-loop` loop.

## When to use

- A bug report, broken interaction, wrong value, or visual defect that only
  manifests at runtime (Client/Server, characters, input, physics, UI).
- Verifying a fix from `madblox-studio-loop` or `madblox-rojo-project` in
  the running game rather than only on paper.
- Checking expected-vs-actual behaviour ("clicking Buy should leave 90
  coins") with a concrete pass criterion.

Do not use this loop for balance opinions or visual taste calls with no
pass criterion — surface those to the user instead of "playtesting" them.

## Inputs

- A reachable Studio target: correct `studio_id` per `madblox-studio-loop`,
  place open, Edit mode confirmed before starting.
- A reproduction recipe: steps, starting state, and the **pass criterion**
  written down *before* the first run (expected value/state on screen).
- An iteration budget. Default: **3 fix attempts** per bug unless the user
  sets another budget. The budget counts fixes tried, not runs observed.
- Permission mode for the session: edits allowed (`dev-loop` if the fix is
  a Rojo file change; `madblox-studio-loop` if editing in Studio).

## Procedure

1. **Baseline state.** `get_studio_state`; note mode, target place, and any
   pre-existing console noise so you do not attribute old errors to your
   bug. Stop any play session already running (`start_stop_play`).
2. **Define the pass criterion.** One sentence: "After <steps>, <observable>
   must be <value/state>." If you cannot state it, ask the user what
   "correct" is before playing.
3. **Run 1 — reproduce.** `start_stop_play`, wait for the game to settle,
   then drive it with the input tools as needed: `character_navigation`
   for movement, `user_keyboard_input` / `user_mouse_input` for presses and
   clicks. Follow the exact reproduction steps.
4. **Capture evidence.** `get_console_output` for errors/warnings;
   `screen_capture` for what the player sees (stills first; reserve video
   capture for motion/timing issues stills cannot show). Record expected
   vs actual with the evidence that shows it.
5. **Diagnose before fixing.** Map the symptom to the smallest plausible
   cause (bad value, wrong event, realm mistake Client vs Server, nil
   instance, timing race). State the hypothesis in one line. If evidence
   contradicts it, gather more evidence rather than guessing a patch.
6. **Fix minimally.** Edit only the implicated script(s) — via Rojo files
   + headless gates (`madblox-rojo-project`) or via Studio
   (`madblox-studio-loop`). Stop the play session first. Re-read the edited
   code after the change.
7. **Re-test the same recipe.** Repeat steps 3–4 verbatim against the pass
   criterion. A fix is only "done" when the same steps now meet it.
8. **Close out.** Stop play, return to Edit mode, and report: reproduction,
   evidence (console lines/screenshot description), hypothesis, fix,
   re-test result, iteration count used. Save only if the user asked
   (`save_place` saves; it never publishes).

## Safety & limits

- **Bounded by design.** At the iteration budget, stop fixing and report:
  what was tried, what evidence each attempt produced, and what decision
  you need. Do not loop forever, and do not silently widen scope.
- **Playtest is not production.** Studio play sessions run locally; still
  avoid wiring fixes that touch live DataStores, purchases, or published
  places. Never publish from this loop.
- **Input simulation is approximate.** Simulated keyboard/mouse/navigation
  proves the code path, not human feel. Say so when the distinction matters.
- **Evidence discipline.** Every claim ("fixed", "reproduced", "clean
  console") must point at something captured this run — a console line, a
  screenshot, a read-back value. Unobserved claims get labelled as guesses.

## Verification

- The pass criterion from step 2 is met by the final re-test, with captured
  evidence attached or quoted.
- Console output from the final run has no *new* errors attributable to the
  fix (pre-existing noise noted in step 1 is exempt, and named as such).
- The game is left stopped, in Edit mode, on the intended `studio_id`.
- Iteration count and any remaining uncertainty are reported explicitly.

## Failure modes

- **Cannot reproduce:** the bug may be timing-, device-, or
  multiplayer-dependent. Record the attempts and conditions tried, ask for
  a better recipe or a recording (consider the `subagent` playtest type the
  official MCP offers for longer sessions), and do not "fix" blind.
- **Flaky reproduction:** runs alternate pass/fail. Treat that as the bug
  to diagnose (races, ordering, random seeds) — capture both outcomes.
- **Screenshot shows nothing useful:** wrong moment/camera. Re-capture at
  the decisive step; use video only if motion is the issue.
- **Fix works in Edit-mode reasoning but not in play:** realm/context error
  (Client vs Server `execute_luau`, missing replication). Re-check where
  the code runs, not just what it says.
- **Studio/MCP unavailable mid-loop:** fall back to headless gates
  (`rojo build`, `stylua --check`, `luau-lsp analyze`) and report the loop
  as unproven in-game. Never claim a playtest happened that did not.
- **Budget exhausted:** stop, summarise evidence per attempt, and hand the
  decision back to the user with options.
