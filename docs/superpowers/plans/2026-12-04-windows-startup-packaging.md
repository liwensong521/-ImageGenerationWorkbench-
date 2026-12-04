# Windows startup packaging repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a Windows trial package that starts normally from the user's project-root ImagineWorkbench-builds directory.

**Architecture:** Keep application code and Electron security settings unchanged. Resolve a linked worktree's main repository through Git metadata, create the release outside the entire repository, then rename it on the same volume into the main repository's builds directory. Preserve the existing no-overwrite and cleanup behavior.

**Tech Stack:** Node >=24, CommonJS, Electron 45.5.0, Windows x64, node:test.

**Spec:** User startup report and continuation (m01530, m01536); experimental evidence in project-root ImagineWorkbench-builds/material-startup-diagnosis-20261204-1124/{old-location-control-result,neutral-created-moved-result}.json. No separate startup spec file exists.

## Global Constraints

- Requested output: E:\lws\online\-ImageGenerationWorkbench-\ImagineWorkbench-builds.
- Preserve original database, API credentials, unrelated builds and all existing feature behavior.
- No new dependencies, real provider requests, ACL edits, security weakening, merge or push.
- Build source remains the current feature worktree; output and staging are resolved independently.

## Review Focus

- Nested linked worktrees must stage outside the main repository rather than beside the worktree.
- Plain checkouts and source exports must still package without requiring Git executable availability.
- Relative and absolute Git metadata paths must resolve consistently.
- Existing release directories must never be replaced; failed builds must clean their own staging.
- Verify visible normal startup with an isolated profile, including a copy of the user's database; smoke alone is insufficient.

### Task 1: Correct release location and staging provenance

**Files:** Create scripts/package-layout.cjs and tests/package-layout.test.cjs; modify scripts/package-desktop.cjs.

**Interfaces:** `packageLayout(sourceRoot, releaseName)` returns `{ target, stagingParent }`. It reads sourceRoot/.git and, for linked worktrees, the gitdir's commondir. Target is main repository/ImagineWorkbench-builds/releaseName; stagingParent is the main repository's parent. Export without Git metadata uses sourceRoot as repository.

- [ ] Write real-filesystem tests for a normal checkout, a nested linked worktree with relative Git metadata, an absolute worktree gitdir, and a source export. Assert literal expected target and staging parent; verify the latter lies outside the main repository.
- [ ] Run `node --test tests/package-layout.test.cjs`, observe failure before production implementation.
- [ ] Implement the helper and consume it in the existing packager, preserving all copying, cleanup and no-overwrite guards.
- [ ] Run targeted tests, full `npm test` and `npm run check`; expected zero failures. Commit only repair files and this plan.

### Task 2: Package, inspect and deliver

**Files:** New uniquely named release and ZIP beneath the requested builds directory; verification artifacts there.

- [ ] Build with `npm run package -- --name=ImagineWorkbench-material-history-startup-fix-20261204` and confirm no worktree builds directory appears.
- [ ] Independently review the limited repair diff while building; address material findings with a failing regression before any fix.
- [ ] Launch the unmodified packaged executable normally from the requested directory with sandbox enabled and inherited ELECTRON_RUN_AS_NODE removed. Use Chromium debugging to check the real window's preload bridge, state.get and project list; keep validation data isolated.
- [ ] Repeat normal startup with an isolated copy of the user's DB; verify original DB hash unchanged. Do not copy or decrypt API credentials, invoke models or alter original data.
- [ ] Run packaged smoke with isolated data. Build and CRC-test the ZIP, verify its executable matches the tested one, record checksum, clean only throwaway diagnostic runtimes/profiles and present the final executable/ZIP.
