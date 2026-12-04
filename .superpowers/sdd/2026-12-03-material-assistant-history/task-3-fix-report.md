# Task 3 review fixes — I-1 / I-2 renderer

## Scope and commit

- Product/test commit: `d000133cce32ba1d654a4c4c01048bfd848a3a87` (`fix: preserve pending batches and material counts in renderer`). Both findings are included in this single product fix commit. This report is recorded separately so it can name the immutable product commit.
- Worktree: `E:\lws\online\-ImageGenerationWorkbench-\.worktrees\material-assistant-history` only.
- Changed product files: `app/renderer/batch.js`, `app/renderer/renderer.js`.
- Changed tests: `tests/material-batch-ui.test.cjs`, `tests/material-assistant-flow.test.cjs`.
- No core edits, dependencies, framework changes, subagents, merge, or push. The concurrent core/history test changes belong to history-impl and were excluded from staging and commit. Existing unrelated spec/plan files were not staged.
- All test models are fake adapters. All service storage, imported fixture assets, and backup/restore destinations are temporary and cleaned by the test fixture. No real model, user database, user project, or user image was used.

## I-1 — local reconciliation prematurely acknowledged a replacement batch

### Cause and minimal change

`remember()` puts the same row into both renderer data and its pending overlay. The local `submit()` preflight previously called the same no-argument `reconcile()` as an actual state snapshot. It could therefore acknowledge its own pending project row. If an earlier state.get then replaced the renderer arrays, the deletion tombstone survived but the replacement batch did not.

`reconcile({ snapshot = true } = {})` keeps the previous no-argument snapshot behavior. Local submit now passes `{ snapshot: false }`; the actual refresh boundary in renderer.js explicitly passes `{ snapshot: true }`. Local reconciliation may still merge pending rows and recover request state, but only a snapshot may retire an acknowledged overlay. No open() null guard or history/redo behavior was substituted for this fix.

### Behavioral regression and TDD evidence

Test: `a rejected chat in another project cannot acknowledge a replacement batch before a stale refresh arrives`.

The harness captures a pre-deletion snapshot, deletes P's only batch and receives tombstone plus replacement b3, then blocks refresh. It opens Q and sends a chat which is definitely rejected. Finally the old snapshot replaces all arrays, matching the production renderer boundary. Assertions cover b3 retention, b1 filtering, active b3, reopening P without error, Q project/batch ownership, Q unsent text and explicit output deselection, and the existing no-argument acknowledgment behavior with a later fresh cloned snapshot.

Command, before product fix:

```text
node --test --test-name-pattern='rejected chat in another project' tests/material-batch-ui.test.cjs
```

Observed RED: 0 pass / 1 fail; visible P batches were `[]`, expected `['b3']`. This was an assertion against the lost replacement batch, not an incidental exception. A fixture setup issue during construction was corrected before this meaningful red: using the material-selection checkbox triggered a material-save preflight; the final test uses the actual output-selection checkbox so the intended rejected-chat path executes.

Same command after product fix: GREEN, 1 pass / 0 fail.

## I-2 — stale hidden count was sent when editing shared requirements or references

### Cause and minimal change

A draft opened before the first material reply holds an empty local expectedCount. The reply updates the current material list and derived count to 1. Saving shared requirements or importing references previously sent the draft's old empty count as null, corrupting the count/list relationship and making strict backup validation fail.

Removed only expectedCount from the shared `saveSummary()` project.update payload. These actions now submit the captured project/batch, summary, and reference IDs. Material-derived counts remain the service's current values. The core canonicalization/migration follow-up is owned by history-impl and is outside this commit.

### Payload and real-service regressions; TDD evidence

- `summary and reference saves omit the hidden count from a stale draft`: both actions run through the real VM renderer and assert that project.update does not own an expectedCount field; batch, summary and reference IDs remain correctly scoped.
- Two real-service cases, one each for save-summary and import-reference: create a fresh project with no count, open its renderer draft, receive one material from a fake chat adapter, perform the action, create a real temporary backup, restore it, reopen the service, and verify count 1 plus unchanged material list/revision/active list and preserved edited metadata. Image generation is a throwing test adapter and chat is called exactly once.

Command, before product fix:

```text
node --test --test-name-pattern='hidden count|real history count' tests/material-batch-ui.test.cjs tests/material-assistant-flow.test.cjs
```

Observed RED: 0 pass / 3 fail. The payload assertion observed an unwanted expectedCount property. Both real-service paths failed inside createBackup with `INVALID_BACKUP`: `备份素材清单选择数量与预期数量不一致。`.

Same command immediately after removing the field: GREEN, 3 pass / 0 fail; backup, restore and restart completed in both service cases.

## Verification and self-review

Executed after both renderer changes:

```text
node --test tests/material-batch-ui.test.cjs tests/material-assistant-flow.test.cjs tests/chat-ui.test.cjs
```

Result: **105 tests, 105 pass, 0 fail**, including all new regressions, existing cross-batch asynchronous actions, screenshot acceptance, idempotent retries, fee/authorization gating and frozen original-redo coverage in these suites.

```text
npm run check
```

Result: **PASS**. Project checks: 23 relative links, 12 decisions, 7 phases, script syntax PASS, 12 manifest files verified. Desktop JavaScript syntax PASS, 60 files.

```text
git diff --check -- app/renderer/batch.js app/renderer/renderer.js tests/material-batch-ui.test.cjs tests/material-assistant-flow.test.cjs
git diff --cached --check
```

Result: both passed without diagnostics. Reviewed the complete scoped diff before committing; staged diff contained exactly the four listed renderer/test files, 97 insertions and 7 deletions.

Per lead's explicit follow-up instruction, **the full npm test suite was not rerun in this fix wave**. Lead will run the final combined full suite after the concurrent core fix lands. The original task-3 report contains its earlier full-suite result; that earlier run is not claimed as verification of this fix.

## Screenshot / visual validation method

These fixes change reconciliation and hidden IPC payloads; they do not change markup, style, labels, or geometry. No new screenshot was taken or claimed. Existing isolated Chromium screenshot procedure is `node tests/material-history-dom.cjs`: it loads the real renderer through a fake in-memory IPC bridge with a temporary Electron profile and generated SVG assets, then captures the wide/narrow history and document states in this report folder. Its prior task-3 screenshots are unchanged. The new defects are verified by deterministic delayed-snapshot and real temporary-service tests above; static screenshots cannot establish either race safety or backup validity.

## Concerns / handoff

- No outstanding renderer finding from I-1 or I-2 after targeted verification.
- Await lead's final combined full npm test after history-impl's core canonicalization/migration change; this report makes no claim about that unrun result.
- Snapshot acknowledgment continues to use the existing updatedAt comparison and keeps backward compatibility for no-argument reconcile callers. Future local-only reconciliation callers should pass `{ snapshot: false }`.
