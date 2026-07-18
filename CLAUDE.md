# CLAUDE.md — vermilion-voice plugin

**Workspace**: Obsidian plugin providing local voice recognition (ASR/VAD/PUNC + FinanceCorrector).

**Source layout**: `src/` (TypeScript) → `plugin/main.js`, `plugin/worker-vad.js`, `plugin/worker-asr.js` via `esbuild.config.mjs`.

---

## Pre-Deploy Check (REQUIRED before every commit)

This codebase has had multiple silent failures (TDZ errors, lost log markers, buffer truncation) that **only surface after the user runs in Obsidian for several minutes**. Unit tests + happy-path smoke tests miss these.

**Every PR/commit MUST pass the 4-stage check below before push.** Skip only if explicitly waived.

### Stage 1 — Static Type Check

```bash
cd "D:/arvin/obsidian_workpace/su_obs_voice/vermilion-voice"
npx tsc --noEmit -p tsconfig.json 2>&1 | grep -v "implicitly has an 'any'"
```

Action:
- If `TS2448` appears (block-scoped variable used before declaration) — **fix immediately, do not commit**.
- Other errors (TS7016 missing module decl, TS2353 extra props) are pre-existing; tolerate, but flag for cleanup.

### Stage 2 — Independent Sub-Agent Review

Launch a **sub-agent** (via Task tool, agent type `general-purpose`) with this prompt:

```
Read these files completely:
  D:/arvin/obsidian_workpace/su_obs_voice/vermilion-voice/src/main.ts
  D:/arvin/obsidian_workpace/su_obs_voice/vermilion-voice/src/worker-vad.ts
  D:/arvin/obsidian_workpace/su_obs_voice/vermilion-voice/src/text-processor.ts

Compare against HEAD~1 (git diff ...). The diff is the new code being added.

Look for:
1. TDZ: `let`/`const` used before declaration (look up function-scope braces)
2. Closure capture: `let X` captured by inner function not yet bound when called
3. Buffer reuse: any place that mutates a Float32Array in-place AFTER passing as input tensor
4. Log/persist: any periodic addLog() without corresponding flushLog()
5. Order-dependent operations: state machine steps assuming prior step completed
6. Stop hook: any new start/launch path missing cleanup in onunload/stopRecognition

Output:
  - PASS: list of files reviewed, 0 issues found
  - FAIL: TDZ / closure / lifecycle issues with file:line citations
```

Action:
- FAIL → **fix before commit**.
- PASS → continue to Stage 3.

### Stage 3 — Build + Deploy Smoke

```bash
cd "D:/arvin/obsidian_workpace/su_obs_voice/vermilion-voice"
OBSIDIAN_VAULT="D:/arvin/obsidian_workpace/arvin-notes" node esbuild.config.mjs production 2>&1 | grep -E "ERROR|Release zip|Deployed|Build complete"
node scripts/test-finance-corrector.mjs 2>&1 | tail -10
grep -c "fixme\|TODO\|XXX" src/main.ts src/worker-vad.ts src/text-processor.ts
```

Verify:
- `[vermilion-voice] Deployed to ...` line shown
- 17/17 FinanceCorrector tests still pass
- `<assertion>` TODO count should not increase

### Stage 4 — Tell the User "Reload Required"

After Stage 3 succeeds, **always** tell the user:
> Obsidian does NOT auto-reload plugins. To pick up the new bundle:
> Ctrl+P → "Reload app without saving"
>
> Verify your new code actually loaded by checking debug-log.log timestamp or any visible new behavior before declaring "shipped".

This avoids the recurrence of "I deployed, but the user is still running the old bundle" confusion.

---

## Lessons Learned (Hard-Won)

| Date | Symptom | True Root Cause | Postmortem |
|------|---------|------------------|------------|
| 2026-07-18 | `[mem:long-run 5/10/15/20min]` markers vanished from 24-min session log | `maybeLogLongRunMem` called `addLog` only; logBuf 500→300 rolling truncate then dropped older entries between flushes | When periodic log entry matters, **flush immediately after addLog**. Buffer cap must accommodate periodic checkpoints, OR checkpoints must bypass buffer. |
| 2026-07-18 | VAD `Cannot access 'h' before initialization`, persisted across two "fixes" | H1 trim block in `processChunk` referenced `preRollSamples`, declared at line 189 — TDZ. Two commits claimed "hoist before trim block" but moved from line 189 to line 164, still AFTER trim at line 154. | After hoisting a `const`, **grep for the symbol position** and verify the new line number is < the usage line number. Do not trust commit messages. |
| 2026-07-18 | Initial M1 in-place buffer reuse caused TDZ | Closure-captured `wrap` object with TDZ mutable assignment | Simpler allocation patterns are usually safer. Don't introduce TDZ risk for theoretical perf gain. |
| 2026-07-17 | User reported `VAD: Cannot access 'h'` was the "fix"; actually old message | Variable renaming by minifier changes the literal letter reported in TDZ error | When chasing a TDZ, don't trust the letter in the error message. **Use TS to find all references**, not the runtime error text. |

---

## Sub-Process Discipline

When the user says "fix X" or "build X", the following happen automatically as one atomic workflow:

1. Read the relevant source file(s) before editing.
2. Apply the edit surgically (no "while I'm here" refactors).
3. Run Stages 1-3 above.
4. Show user the diff + commit + deploy confirmation.
5. Tell user "Reload Obsidian" (Stage 4).

When the user asks "did this work" or shows an error message:
- DO NOT assume the message letter (h/s/n) maps to a specific variable.
- **Run the diagnostic — read the actual code, run TS check, look at recent git diff.**
- Pull in a sub-agent for static review if the cause isn't obvious.

When TDZ-like errors appear:
- Look at the **declaration line number** of the variable mentioned in the error.
- For each usage, verify the usage line number > declaration line number within the same scope.
- Use `git blame` to find when each line was last touched.

---

## Build / Deploy Quick Reference

```bash
# Build (also auto-deploys to OBSIDIAN_VAULT)
OBSIDIAN_VAULT="D:/arvin/obsidian_workpace/arvin-notes" node esbuild.config.mjs production

# Tests
node scripts/test-finance-corrector.mjs       # 17/17 unit + integration

# Manual plugin reload (in Obsidian)
Ctrl+P → "Reload app without saving"
```

Logs land at: `D:/arvin/obsidian_workpace/arvin-notes/.obsidian/plugins/vermilion-voice/debug-log.log`
Corrections at: `D:/arvin/obsidian_workpace/arvin-notes/04.录音文件/corrections.jsonl`
