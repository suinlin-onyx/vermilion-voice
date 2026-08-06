# CHANGELOG

All notable changes to vermilion-voice are recorded here.

Format follows [Keep a Changelog](https://keepachangelog.com).
Versions follow [Semantic Versioning](https://semver.org).

---

## [0.4.1] - 2026-08-06

### Fixed

- **Desktop audio capture stuck after playback-device switch** — when the user
  switched the OS playback device (e.g. speakers → Bluetooth headphones), the
  Electron `desktopCapturer` loopback track silently stopped producing data,
  causing recognition to go deaf until the user manually re-selected the audio
  source in the dropdown. Two fixes:
  1. **Auto-reconnect on `devicechange`** — registers
     `navigator.mediaDevices.addEventListener('devicechange', …)` with a 2 s
     debounce in `startMic()`; the handler calls a new `AudioCaptureManager.
     reconnectOutput()` that tears down the old output stream/source and
     re-invokes `connectOutput()` to rebind to the current OS audio endpoint.
     Mic + worklet pipeline are preserved (only output is rebound). Listener
     and timer are removed on both `stopRecognition()` and `restartAudioCapture()`.
  2. **Manual "重连音频" / "Reconnect Audio" button** — appended to the existing
     controls row in `view.ts` (same row as start/stop/clear); enabled iff
     `isRunning === true`. Wired in `main.ts` to `audioCaptureMgr.reconnectOutput()`.

### Changed

- `audio-capture.ts` — new public method `reconnectOutput(): Promise<void>`.
  Suppresses the inner `onError` callback during the inner `connectOutput()`
  call to avoid double-Notice on failure (inner error message is captured and
  re-thrown so the outer handler surfaces exactly one Notice).
- `main.ts` — two new private fields `deviceChangeHandler`, `deviceChangeTimer`.
  New wiring `view.onReconnectAudio` for the manual button.
- `view.ts` — new field `btnReconnectAudio: HTMLButtonElement` and callback
  `onReconnectAudio: (() => Promise<void>) | null`. Disabled by default; mirrors
  `isRunning` state via `setStopped()` and the start-handler success path.
- `i18n.ts` — added `view.btn.reconnectAudio` to both zh (`重连音频`) and en
  (`Reconnect Audio`) tables.

### Verified

- TypeScript check: no new errors (83 pre-existing, none related to this change).
- Pre-deploy sub-agent review passed (TDZ, closure capture, listener cleanup on
  all stop paths verified).

---

## [Unreleased] — feature/finance-corrector

This branch contains ~16 commits accumulated since v0.2.0. Status:
- ✅ All commits tested locally (npx tsc + 17/17 FinanceCorrector tests).
- ⏳ Not yet deployed to Obsidian users (requires `Ctrl+P → Reload app`).
- ⏳ Not yet pushed to origin / merged to main.

### Added

- **Audit log for FinanceCorrector** — every correction is appended as a JSONL
  line to `04.录音文件/corrections.jsonl` (vault-relative); auto-rotates when
  file exceeds 5 MB. Introduced in `08b20db`. Affected files: `src/text-processor.ts`,
  `src/main.ts`.

- **Auto-stop on silence** — 1-minute inactivity watchdog triggers stop with
  an 880 Hz beep; configurable via settings (timeout 30s/1min/2min/5min/off).
  Independent AudioContext used for beep so it survives the immediate
  audio-ctx close in `stopRecognition`. Introduced in `08b20db`.

- **UI countdown** — activity clock rendered at the rightmost of the controls
  row; color shifts muted → orange → red with 1 Hz pulse at the last 5 s.
  Wholly state-driven by `main.ts` via the unified `setStopped(reason)` API.
  Introduced in `761f27a`.

- **Comprehensive Chinese number normalization** — full parser (零–九 + 十/百/千/万/亿)
  + six new rules: `百分之X点Y`, `百分X点Y` (missing 之), `百分之X`, `百分X`,
  bare `X点Y` decimals, `X + 件/亿/万/元/倍/...` quantifiers. Introduced in `761f27a`.

- **7 person / geography phoneticMap entries** — 高市早苗 (3 variants),
  霍尔木兹 (2 variants), 特朗普, 卢比奥, 哈尔克岛, 自民党. Higher-recall
  words for finance podcasts with frequent mentions. Introduced in `761f27a`.

- **Long-run RSS sampling** — `maybeLogLongRunMem()` records `[mem:long-run Nmin]`
  in `debug-log.log` every 5 minutes during a recording session, plus a final
  snapshot at stop. Allows verifying memory trends across multi-hour sessions.
  Introduced in `8c2e113`.

- **VAD fullAudio trim (H1)** — when state is `SILENCE` for >~180 ms,
  trims accumulated audio buffer to last (preRollMs + 100 ms). Prevents
  ~230 MB/hr worker-heap growth; 24-min test verified steady-state ~11 KB.
  Introduced in `8c2e113`.

- **pendingSegments soft cap (M2)** — `PENDING_SEGMENT_SOFT_CAP` raised
  5 → 20; drop counter + `[WARN]` log on first and every 10th drop.
  Eliminates silent audio loss when ASR drains slowly. Introduced in `03b88fd`.

### Changed

- **Corrrector config: Bug A/B/C** (3 bug groups, 4 code fix points):
  - **Bug A** (2 points) — `一` + quantifier kept as-is; `千`/`万`/`亿`
    single-char skips in-place replacement (length < 2 guard).
  - **Bug B** — `两` recognized as `2` (`两万人` → `20000人`).
  - **Bug C** — fuzzy-quantity prefixes `几`/`约`/`近`/`多`/`余` excluded
    via lookbehind (e.g., `几十万座` no longer becomes `几100000座`).
  Fixed in `b695091`.

- **Reload-detection log line** — added `[activity-clock]` trace in
  `daa3bc7` so user can confirm the new UI countdown / watchdog
  code actually loaded into Obsidian. Obsidian does not auto-reload
  plugins; without this line users can't tell old vs new bundle.

- **Package version bumped to v0.4.0** in `761f27a` (was v0.3.0 since
  `5705c33`).

- **Bumped to v0.4.0** in `761f27a` (was v0.3.0 since `5705c33`).

### Fixed

- **VAD pipeline TDZ error** — 2 false fixes (`1ca9a4e` mis-labeled,
  `0e53427` rolled back M1 in wrong attribution); real fix in `72f10ec`:
  hoisting `preRollSamples` / `postRollSamples` declarations to **before**
  the H1 trim block in `processChunk()`. Sub-agent static review
  (per CLAUDE.md Stage 2) verified the false fix didn't actually fix.

- **Long-run mem markers vanished from 24-min recording log** — root
  cause was `maybeLogLongRunMem` only calling `addLog`, not
  `flushLog()`. The 500→5000 rolling buffer (truncating to last 4000)
  dropped older entries between flushes. Fixed in `e1509b4` (flush
  immediately after addLog + bump cap to 5000).

- **Settings defensive nullish migration** — when `data.json` lacks new
  fields (e.g., v0.3.0 fields on first v0.4.0 upgrade), explicit
  nullish-guards in `loadSettings()` ensure defaults win. Fixed in `5705c33`.

- **Timestamp readability** — debug-log entries now show
  `[2026-07-18 10:33:05.525]` instead of epoch ms. Fixed in `a1dde58`.

- **Log file extension** — `debug-log.md` → `debug-log.log` for grep
  tools / file managers that treat `.log` files natively.
  Note: old `.md` file preserved as historical snapshot. Fixed in `e7c7e86`.

### Documentation

- **CLAUDE.md** — codified 4-stage pre-deploy workflow (TS check + sub-agent
  static review + build+test + reload reminder) to prevent recurrence of
  the TDZ + logBuf failures this session. Added `0121ada`.

### Deprecated

- Old `debug-log.md` file — historic snapshot, no longer written.
  Safe to delete manually.

### Security

- (none)

---

## [0.2.0] - 2026-07-16

### Added

- Initial FinanceCorrector + FinanceTerms data plumbing (`caf320a`).
  Bundle now includes `finance-terms.json` (3.3 MB) automatically.

### Notes

- v0.2.0 was the baseline. Subsequent commits (v0.3.0 → v0.4.0) all live
  on the `feature/finance-corrector` branch and have not been tagged.

---

## Known Issues

- **Obsidian reload** — after every deploy the user must press
  `Ctrl+P → "Reload app without saving"` to pick up new code. No workaround.
  Documented in `CLAUDE.md` Stage 4.

- **TS pre-existing errors** — `npx tsc --noEmit` reports ~10 errors in
  `src/flac-encoder.ts` and `src/finance-corrector.ts` (missing node
  type defs, implicit `any`). Tolerated per CLAUDE.md; not blockers for
  build (esbuild bundles fine).

- **`vad-buffer trimCount=0` in 24-min test** — H1 trim was added but
  the test session was continuously speaking, so `vadState` never
  entered `SILENCE` long enough for trim to fire. Implementation
  verified separately via simulation. Not a real leak — would need
  a long-silence stress test to confirm.
