import { Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';
import type { App } from 'obsidian';
import { VermilionVoiceView, VIEW_TYPE } from './view';
import type { VermilionVoiceSettings, AppConfig, VadConfig } from './types';
import type { VadToMain, AsrToMain } from './types';
import { TextProcessor } from './text-processor';
import { FinanceCorrector, FinanceTermsData, CorrectionRecord } from './finance-corrector';
import { FlacEncoder } from './flac-encoder';
import { AudioCaptureManager } from './audio-capture';
import { t, setLanguage } from './i18n';

// Debug logging — set to false for release builds
const DEBUG = true;
const debugLog = (...args: any[]) => { if (DEBUG) console.log('[VV]', ...args); };
const debugErr = (...args: any[]) => { if (DEBUG) console.error('[VV]', ...args); };

/** Memory snapshot: RSS = total process memory (includes WASM), heap = JS heap, ext = native buffers */
function memLabel(): string {
  try {
    const m = (process as any).memoryUsage();
    return `heap=${(m.heapUsed/1048576).toFixed(0)}MB rss=${(m.rss/1048576).toFixed(0)}MB ext=${(m.external/1048576).toFixed(0)}MB`;
  } catch { return 'mem:N/A'; }
}
function memRSS(): number {
  try { return (process as any).memoryUsage().rss; } catch { return 0; }
}

/** Format epoch ms as ISO-like local time with milliseconds: 2026-07-18 10:33:05.525 */
function formatLogTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
         `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

// CDN URL for ONNX Runtime WASM (wasm-only bundle, ~11MB)
const ORT_WASM_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort-wasm-simd-threaded.wasm';

interface ModelEntry {
  name: string;
  url: string;
  files: string[];
}

interface ModelsConfig {
  vad: ModelEntry;
  asr: ModelEntry;
  punc: ModelEntry;
}

function computeMD5(filePath: string, fs: any): string {
  const crypto = require('crypto');
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('md5').update(buf).digest('hex');
}

/** Download a single file with byte-level progress via https.get. */
function downloadWithProgress(
  url: string,
  dest: string,
  fs: any,
  onChunk: (bytesReceived: number, totalBytes: number) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const dir = dest.replace(/[/\\][^/\\]*$/, '');
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}

    const https = require('https');
    https.get(url, { headers: { 'User-Agent': 'VermilionVoice/0.1.0' } }, (res: any) => {
      // Follow redirects
      if (res.statusCode === 301 || res.statusCode === 302) {
        downloadWithProgress(res.headers.location, dest, fs, onChunk).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }

      const total = Number(res.headers['content-length'] || 0);
      const chunks: Buffer[] = [];
      let received = 0;

      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        received += chunk.length;
        onChunk(received, total);
      });

      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        fs.writeFileSync(dest, buf);
        // Compute and save MD5
        try {
          const md5 = computeMD5(dest, fs);
          fs.writeFileSync(dest + '.md5', md5, 'utf-8');
        } catch { /* ignore */ }
        resolve();
      });

      res.on('error', (e: any) => {
        try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch {}
        reject(e);
      });
    }).on('error', (e: any) => reject(e));
  });
}

/** Check if a model file exists and has valid MD5. */
function isModelValid(dest: string, fs: any): boolean {
  if (!fs.existsSync(dest)) return false;
  if (fs.statSync(dest).size === 0) return false;
  const md5File = dest + '.md5';
  if (!fs.existsSync(md5File)) return true; // no md5 recorded yet, trust the file
  try {
    const expected = fs.readFileSync(md5File, 'utf-8').trim();
    const actual = computeMD5(dest, fs);
    return expected === actual;
  } catch { return false; }
}

type ModelProgress = Record<string, number>; // key → 0~100, or bytes if < 0

/** Format combined progress string: "vad:50%|asr: 1%|punc: 0%" */
function formatProgress(progress: ModelProgress): string {
  return Object.entries(progress)
    .map(([k, v]) => {
      if (v < 0) return `${k}:${(-v / 1024 / 1024).toFixed(1)}MB`;
      return `${k}:${String(v).padStart(3)}%`;
    })
    .join('|');
}

/**
 * Download all models in parallel with per-model progress tracking.
 * Downloads each model's files sequentially, but models run concurrently.
 * Reports combined progress via onProgress callback.
 */
async function ensureModels(
  modelsDir: string,
  modelsJsonPath: string,
  addLog: (msg: string) => void,
  onProgress: (status: string) => void,
): Promise<string> {
  const fs: any = (window as any).require?.('fs') || require('fs');
  if (!fs.existsSync(modelsJsonPath)) {
    throw new Error(`models.json not found at ${modelsJsonPath}`);
  }
  const cfg: ModelsConfig = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf-8'));
  const entries: Array<{ key: string; entry: ModelEntry; parent: string }> = [
    { key: 'vad', entry: cfg.vad, parent: 'vad' },
    { key: 'asr', entry: cfg.asr, parent: 'asr' },
    { key: 'punc', entry: cfg.punc, parent: 'punc' },
  ];

  // Shared progress state (updated atomically by each model's download)
  const progress: ModelProgress = { vad: 0, asr: 0, punc: 0 };

  // Check which files need downloading
  const tasks: Array<{ key: string; entry: ModelEntry; parent: string; files: Array<{ url: string; dest: string }> }> = [];
  let anyDownload = false;

  for (const { key, entry, parent } of entries) {
    const modelDir = `${modelsDir}/${parent}/${entry.name}`;
    try { fs.mkdirSync(modelDir, { recursive: true }); } catch {}
    const filesToDownload: Array<{ url: string; dest: string }> = [];

    for (const f of entry.files) {
      const dest = `${modelDir}/${f}`;
      if (!isModelValid(dest, fs)) {
        filesToDownload.push({ url: `${entry.url}/${f}`, dest });
        anyDownload = true;
      }
    }

    if (filesToDownload.length > 0) {
      tasks.push({ key, entry, parent, files: filesToDownload });
    } else {
      progress[key] = 100; // already valid
    }
  }

  if (!anyDownload) return modelsDir;

  // Report initial state
  onProgress(formatProgress(progress));
  addLog(`Downloading models: ${formatProgress(progress)}`);

  // Download each model group in parallel
  await Promise.all(tasks.map(async ({ key, files }) => {
    let downloadedBytes = 0;

    // Download files sequentially within each model group
    for (const { url, dest } of files) {
      const fname = dest.replace(/.*\//, '');
      addLog(`Downloading ${key}/${fname}...`);

      await downloadWithProgress(url, dest, fs, (received, total) => {
        if (total > 0) {
          // Known total: show percentage
          progress[key] = Math.min(Math.round(((downloadedBytes + received) / total) * 100), 99);
        } else {
          // Unknown total: show negative bytes (formatProgress converts to MB)
          progress[key] = -(downloadedBytes + received);
        }
        onProgress(formatProgress(progress));
      });

      downloadedBytes += fs.existsSync(dest) ? fs.statSync(dest).size : 0;
      addLog(`${key}/${fname}: ${(fs.statSync(dest).size / 1024).toFixed(0)}KB`);
    }

    progress[key] = 100;
    onProgress(formatProgress(progress));
  }));

  addLog('All models ready');
  return modelsDir;
}

async function ensureWasmFile(wasmPath: string, addLog: (msg: string) => void): Promise<void> {
  const fs: any = (window as any).require?.('fs') || require('fs');
  if (fs.existsSync(wasmPath)) return;

  addLog(`Downloading ORT WASM from CDN...`);
  try {
    const https = require('https');
    await new Promise<void>((resolve, reject) => {
      const dir = wasmPath.replace(/[/\\][^/\\]*$/, '');
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      const file = fs.createWriteStream(wasmPath);
      https.get(ORT_WASM_CDN, (res: any) => {
        if (res.statusCode !== 200) {
          reject(new Error(`CDN download failed: HTTP ${res.statusCode}`));
          return;
        }
        res.pipe(file);
        file.on('finish', () => { file.close(); resolve(); });
      }).on('error', reject);
    });
    const stat = fs.statSync(wasmPath);
    addLog(`ORT WASM downloaded: ${(stat.size / 1024 / 1024).toFixed(1)}MB`);
  } catch (e: any) {
    addLog(`ORT WASM download failed: ${e.message}`);
    throw new Error(`无法下载 ONNX Runtime WASM 文件。请检查网络连接。\n${e.message}`);
  }
}

const DEFAULT_SETTINGS: VermilionVoiceSettings = {
  language: 'zh',
  modelBasePath: '',
  asrModelTier: 'standard',
  outputToNote: false,
  outputFolder: '03.语音转写',
  saveAudio: false,
  recordingFolder: '04.录音文件',
  organizeByMonth: true,
  postProcessEnabled: false,
  audioDevice: '',
  vadSensitivity: 'medium',
  outputInterval: 3000,
  silenceThreshold: 2.5,
  maxLineChars: 90,
  maxSpeechDuration: 4.0,

  // Finance corrector (loaded from assets/finance-terms.json)
  financeCorrectorEnabled: true,
  financeMinWeight: 0.7,

  // Correction audit log (Feature 1)
  correctionLogEnabled: true,
  correctionLogPath: '04.录音文件/corrections.jsonl',
  correctionLogMaxBytes: 5 * 1024 * 1024,  // 5 MB

  // Auto-stop on silence (Feature 2)
  autoStopEnabled: true,
  autoStopSilenceMs: 60 * 1000,  // 1 minute
  autoStopBeepEnabled: true,

};

export default class VermilionVoicePlugin extends Plugin {
  settings: VermilionVoiceSettings;
  private vadWorker: Worker | null = null;
  private asrWorker: Worker | null = null;
  private audioCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  audioCaptureMgr: AudioCaptureManager | null = null;
  private pluginDir: string = '';
  private textProc: TextProcessor = new TextProcessor();
  appConfig: AppConfig | null = null;
  private vadCfg: VadConfig | null = null;
  private vadReady = false;
  private asrReady = false;
  private asrBusy = false;
  private logBuf: string[] = [];
  private logTimer = 0;
  private pendingSegments: Array<{ audio: Float32Array; startMs: number; endMs: number; reason?: string }> = [];
  private flacEncoder: FlacEncoder | null = null;
  private currentNotePath: string = '';
  private recordingPath: string = '';
  private pendingPlaceholder: string = '';

  private tickTimer: number = 0;
  private workerCleanupTimer: number = 0;
  private puncTimer: number = 0;
  private puncPending: { text: string; startMs: number; endMs: number; view: VermilionVoiceView } | null = null;
  private puncFromCarry: boolean = false;

  // Silence watchdog (Feature 2): auto-stop when no recognition activity for N ms.
  private silenceWatchdog: number = 0;
  private lastActivityTime: number = 0;
  private isStopping: boolean = false;

  // devicechange listener (hot-rebind desktop audio when OS playback device switches)
  private deviceChangeHandler: (() => void) | null = null;
  private deviceChangeTimer: number | null = null;

  private addLog(msg: string) {
    const ts = Date.now();
    const entry = `[${formatLogTimestamp(ts)}] ${msg}`;
    this.logBuf.push(entry);
    debugLog(msg);
    // P0+1 fix: bump cap 500→5000 to keep more events between flushes.
    // Long sessions (24 min+) generate 1500-2000 entries; old 500→300 truncate
    // caused long-run mem markers (5/10/15/20 min) to be silently discarded.
    if (this.logBuf.length > 5000) this.logBuf = this.logBuf.slice(-4000);
  }

  /** Track long-run memory: log RSS every ~5 min when recording is active. */
  private lastLongRunMemLogMs: number = 0;
  private recordingStartMs: number = 0;
  private maybeLogLongRunMem() {
    if (!this.recordingStartMs) return;  // not recording
    const now = Date.now();
    const elapsed = now - this.recordingStartMs;
    const sinceLast = now - this.lastLongRunMemLogMs;
    // First sample at 5 min, then every 5 min
    if (this.lastLongRunMemLogMs === 0) {
      if (elapsed < 5 * 60 * 1000) return;
    } else if (sinceLast < 5 * 60 * 1000) {
      return;
    }
    this.lastLongRunMemLogMs = now;
    const mins = Math.floor(elapsed / 60000);
    this.addLog(`[mem:long-run ${mins}min] ${memLabel()}`);
    // P0 fix: flushLog right after — without it, logBuf 500-entry cap would
    // discard this marker before next stop/start. now each 5-min sample gets
    // its own === TIMESTAMP — long-run-mem === section in the log file.
    this.flushLog('long-run-mem');
  }

  private flushLog(reason: string) {
    if (this.logBuf.length === 0) return;
    try {
      const now = new Date();
      const ts = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
      const header = `\n\n=== ${ts} — ${reason} ===\n\n`;
      const body = this.logBuf.map(l => l).join('\n');
      const file = this.pluginDir.replace(/\\/g, '/') + '/debug-log.log';
      const fs: any = (window as any).require?.('fs') || require('fs');
      // Append mode: create file with header if it doesn't exist, otherwise append
      if (!fs.existsSync(file)) {
        fs.writeFileSync(file, `Vermilion Voice Debug Log\n${header}${body}`, 'utf-8');
      } else {
        fs.appendFileSync(file, `${header}${body}`, 'utf-8');
      }
      this.logBuf = [];
    } catch { /* can't write, ignore */ }
  }

  async onload() {
    const vaultRoot = (this.app.vault.adapter as any).basePath as string;
    this.pluginDir = vaultRoot + '/.obsidian/plugins/vermilion-voice';

    await this.loadSettings();
    setLanguage(this.settings.language);
    this.loadAppConfig();

    // Load finance corrector dictionary (fail-soft: if missing, corrector stays null)
    await this.loadFinanceCorrector();

    this.registerView(VIEW_TYPE, (leaf) => {
      const view = new VermilionVoiceView(leaf);
      view.onStart = () => this.startRecognition(view);
      view.onStop = () => this.stopRecognition();
      view.onReconnectAudio = async () => {
        if (this.audioCaptureMgr) {
          this.addLog('[audio] manual reconnect requested');
          try {
            await this.audioCaptureMgr.reconnectOutput();
            this.addLog('[audio] output reconnected (manual)');
            new Notice('已重新连接桌面音频', 2500);
          } catch (e: any) {
            this.addLog(`[audio] manual reconnect failed: ${e.message}`);
            new Notice(`重连失败：${e.message}`, 5000);
          }
        }
      };
      return view;
    });

    this.addRibbonIcon('mic', 'Vermilion Voice', () => this.toggleView());
    this.addSettingTab(new VermilionVoiceSettingTab(this.app, this));

    this.addCommand({
      id: 'vermilion-voice-open',
      name: 'Open voice recognition panel',
      callback: () => this.toggleView(),
    });
  }

  /** Load finance-terms.json and inject FinanceCorrector into TextProcessor. */
  private async loadFinanceCorrector() {
    try {
      const fs: any = (globalThis as any).require?.('fs') || require('fs');
      const path: any = (globalThis as any).require?.('path') || require('path');
      const termsPath = path.join(this.pluginDir, 'finance-terms.json');
      if (!fs.existsSync(termsPath)) {
        this.addLog('[finance] finance-terms.json not found, corrector disabled');
        return;
      }
      const raw = fs.readFileSync(termsPath, 'utf-8');
      const data: FinanceTermsData = JSON.parse(raw);
      const corrector = new FinanceCorrector(data, {
        enabled: this.settings.financeCorrectorEnabled,
        minWeight: this.settings.financeMinWeight,
      });
      this.textProc.setFinanceCorrector(corrector);
      this.textProc.setCorrectionLogger((entry) => {
        // Fire-and-forget; writer handles its own errors.
        this.appendCorrectionLog(entry);
      });
      const stats = corrector.getStats();
      this.addLog(`[finance] corrector loaded: ${stats.canonicalCount} canonical, ${stats.activePhoneticKeys} active phonetic keys, ${stats.abbrCount} abbreviations`);
    } catch (e: any) {
      this.addLog(`[finance] failed to load corrector: ${e.message}`);
    }
  }

  onunload() {
    this.stopRecognition('unload');
    if (this.workerCleanupTimer) { clearTimeout(this.workerCleanupTimer); this.workerCleanupTimer = 0; }
    // Terminate workers on plugin unload
    if (this.vadWorker) { this.vadWorker.terminate(); this.vadWorker = null; }
    if (this.asrWorker) { this.asrWorker.terminate(); this.asrWorker = null; }
    this.vadReady = false;
    this.asrReady = false;
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
  }

  async toggleView() {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    if (leaves.length > 0) {
      this.app.workspace.revealLeaf(leaves[0]);
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  // ---- Feature 1: correction audit log (JSONL writer) ----

  /** Persist a single correction entry to vault-relative JSONL, rotating on size threshold. */
  private async appendCorrectionLog(entry: { ts: number; original: string; corrected: string; changes: CorrectionRecord[] }) {
    if (!this.settings.correctionLogEnabled) return;
    try {
      const fs: any = (globalThis as any).require?.('fs') || require('fs');
      const path: any = (globalThis as any).require?.('path') || require('path');
      const vaultRoot = (this.app.vault.adapter as any).basePath as string;
      const relPath = (this.settings.correctionLogPath || '').trim();
      if (!relPath) return;
      const absPath = path.join(vaultRoot, relPath);
      // Ensure folder exists
      try { fs.mkdirSync(path.dirname(absPath), { recursive: true }); } catch {}

      // Rotate when existing file exceeds threshold
      const maxBytes = Math.max(1024, this.settings.correctionLogMaxBytes || (5 * 1024 * 1024));
      if (fs.existsSync(absPath)) {
        const sz = fs.statSync(absPath).size;
        if (sz >= maxBytes) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const ext = path.extname(absPath) || '.jsonl';
          const base = absPath.slice(0, absPath.length - ext.length);
          const archivePath = `${base}-${stamp}${ext}`;
          fs.renameSync(absPath, archivePath);
          this.addLog(`[correction-log] rotated → ${archivePath}`);
        }
      }

      fs.appendFileSync(absPath, JSON.stringify(entry) + '\n', 'utf-8');
    } catch (e: any) {
      this.addLog(`[correction-log] write failed: ${e.message}`);
    }
  }

  // ---- Feature 2: silence watchdog + auto-stop beep ----

  /** Reset inactivity timer; called on VAD segment / ASR result / startRecognition. */
  private bumpActivity(view?: VermilionVoiceView) {
    this.lastActivityTime = Date.now();
    if (view) view.updateActivityTime(this.lastActivityTime);
  }

  /** Begin periodic check; auto-stop if no activity for autoStopSilenceMs. */
  private startSilenceWatchdog(view: VermilionVoiceView) {
    this.stopSilenceWatchdog();
    this.lastActivityTime = Date.now();
    this.silenceWatchdog = window.setInterval(() => {
      if (!this.settings.autoStopEnabled || this.settings.autoStopSilenceMs <= 0) return;
      const idle = Date.now() - this.lastActivityTime;
      if (idle >= this.settings.autoStopSilenceMs) {
        this.addLog(`[auto-stop] idle ${(idle/1000).toFixed(0)}s ≥ ${(this.settings.autoStopSilenceMs/1000).toFixed(0)}s, stopping`);
        if (this.settings.autoStopBeepEnabled) this.playAutoStopBeep();
        // 'unload' reason would skip view update; here we want view sync → 'auto'.
        this.stopRecognition('auto');
      }
    }, 10 * 1000);
    this.addLog(`[activity-clock] view.startActivityClock lastActivityTime=${this.lastActivityTime} timeoutMs=${this.settings.autoStopSilenceMs} enabled=${this.settings.autoStopEnabled}`);
    view.startActivityClock(this.lastActivityTime, this.settings.autoStopSilenceMs, this.settings.autoStopEnabled);
  }

  private stopSilenceWatchdog() {
    if (this.silenceWatchdog) { clearInterval(this.silenceWatchdog); this.silenceWatchdog = 0; }
  }

  /**
   * Synthesize a brief 880 Hz sine beep (250 ms, gain envelope).
   * Uses an INDEPENDENT AudioContext so the shared recording context isn't cut off
   * by the immediate close() in stopRecognition() that follows.
   */
  private playAutoStopBeep() {
    let ctx: AudioContext | null = null;
    try {
      const Ctx = (window.AudioContext || (window as any).webkitAudioContext) as typeof AudioContext;
      ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      const t = ctx.currentTime;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.3, t + 0.02);
      gain.gain.linearRampToValueAtTime(0, t + 0.25);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.26);
      // Close context shortly after beep ends
      osc.onended = () => { try { ctx?.close(); } catch {} ctx = null; };
    } catch (e: any) {
      this.addLog(`[auto-stop] beep failed: ${e.message}`);
      if (ctx) { try { ctx.close(); } catch {} }
    }
  }

  // ---- Recognition lifecycle ----

  async startRecognition(view: VermilionVoiceView) {
    debugLog('startRecognition called');
    try {
      this.addLog('START requested');
      const fs: any = (window as any).require?.('fs') || require('fs');

      // Init FLAC recording (streaming)
      if (this.settings.saveAudio) {
        this.addLog('[step] init FLAC encoder...');
        const vaultRoot = (this.app.vault.adapter as any).basePath as string;
        const now = new Date();
        const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const dir = vaultRoot + '/' + this.settings.recordingFolder;
        const targetDir = this.settings.organizeByMonth ? `${dir}/${ym}` : dir;
        try { fs.mkdirSync(targetDir, { recursive: true }); } catch {}
        const ts = `${ym}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
        this.recordingPath = targetDir + '/录音_' + ts + '.flac';
        FlacEncoder.pluginDir = this.pluginDir;
        this.flacEncoder = new FlacEncoder(16000, 4096);
        await this.flacEncoder.open(this.recordingPath, fs);
        this.addLog(`FLAC recording: ${this.recordingPath}`);
      }

      // Init note output
      if (this.settings.outputToNote) {
        this.addLog('[step] init note output...');
        await this.ensureOutputFile();
        await this.insertNoteHeader();
        if (this.settings.saveAudio) {
          const fname = this.recordingPath.replace(/\\/g, '/').split('/').pop() || '';
          await this.insertAudioPlaceholder(fname);
        }
      }

      // Start 3s tick timer
      this.tickTimer = window.setInterval(() => {
        const results = this.textProc.tickForce(Date.now());
        const lv = this.app.workspace.getLeavesOfType(VIEW_TYPE);
        const v = lv.length > 0 ? lv[0].view as VermilionVoiceView : null;
        for (const r of results) {
          if (r.text) {
            if (v) v.addSegment(r.text, 0, 0);
            if (this.settings.outputToNote) this.appendToNote(r.text);
          }
        }
        // H2: Long-run RSS sampling. Every 5 min print memory snapshot so user
        // can verify no leak during multi-hour recordings. Without this we have
        // no visibility into memory growth during the run.
        this.maybeLogLongRunMem();
      }, this.settings.outputInterval);

      // Cancel pending worker cleanup timer
      if (this.workerCleanupTimer) { clearTimeout(this.workerCleanupTimer); this.workerCleanupTimer = 0; }

      // Reuse existing workers if still alive, otherwise create new ones
      if (this.vadReady && this.asrReady && this.vadWorker && this.asrWorker) {
        this.addLog('[step] reusing existing workers');
        view.setStatus('ready', t('status.ready'));
        this.vadWorker.postMessage({ type: 'start' });
        this.addLog('START sent to VAD (reuse)');
      } else {
        this.addLog('[step] creating workers...');
        await this.createWorkers(view);
      }
      this.addLog('[step] starting mic...');
      await this.startMic(view);
      this.addLog('[step] startMic done');
      // Record start time for long-run RSS monitoring
      this.recordingStartMs = Date.now();
      this.lastLongRunMemLogMs = 0;
      // Start silence watchdog (auto-stop after inactivity)
      this.startSilenceWatchdog(view);
      this.flushLog('startRecognition-ok');
    } catch (e: any) {
      this.addLog(`ERROR: ${e.message}\n${e.stack}`);
      debugErr('startRecognition failed:', e);
      view.setStatus('error', e.message || t('status.startupFailed'));
      this.flushLog('startRecognition-error');
      this.stopRecognition();
    }
  }

  async stopRecognition(reason: 'manual' | 'auto' | 'unload' | 'close' | 'error' = 'manual') {
    // Guard against re-entrant calls (manual click + watchdog firing in same tick)
    if (this.isStopping) {
      this.addLog(`STOP ignored (already stopping, requested: ${reason})`);
      return;
    }
    this.isStopping = true;
    try {
    this.addLog(`STOP requested (reason=${reason})`);
    // Stop tick timer
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = 0; }
    // Stop silence watchdog (auto-stop)
    this.stopSilenceWatchdog();
    // Reset long-run memory tracking; emit final snapshot
    const runMin = this.recordingStartMs ? Math.floor((Date.now() - this.recordingStartMs) / 60000) : 0;
    if (this.recordingStartMs) {
      this.addLog(`[mem:long-run final ${runMin}min] ${memLabel()}`);
      this.recordingStartMs = 0;
    }
    // Flush text processor (sets needsSessionNewline for next session)
    const parts = this.textProc.flush(Date.now());
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    const view = leaves.length > 0 ? leaves[0].view as VermilionVoiceView : null;
    for (const p of parts) {
      if (p.text) {
        if (view) view.addSegment(p.text, 0, 0);
        if (this.settings.outputToNote) this.appendToNote(p.text);
      }
    }
    if (this.puncTimer) { clearTimeout(this.puncTimer); this.puncTimer = 0; }
    this.puncPending = null;
    this.pendingSegments = [];
    this.pendingSegmentDrops = 0;

    // Stop audio capture
    if (this.deviceChangeHandler) {
      navigator.mediaDevices.removeEventListener('devicechange', this.deviceChangeHandler);
      this.deviceChangeHandler = null;
    }
    if (this.deviceChangeTimer) {
      clearTimeout(this.deviceChangeTimer);
      this.deviceChangeTimer = null;
    }
    if (this.audioCaptureMgr) {
      this.audioCaptureMgr.stop();
      this.audioCaptureMgr = null;
    }
    // Legacy fields (may still be set by old code paths)
    if (this.workletNode) { this.workletNode.disconnect(); this.workletNode = null; }
    if (this.micStream) { this.micStream.getTracks().forEach(t => t.stop()); this.micStream = null; }
    if (this.audioCtx) { this.audioCtx.close(); this.audioCtx = null; }

    // Finalize FLAC recording
    if (this.flacEncoder) {
      const flacFs: any = (window as any).require?.('fs') || require('fs');
      const flacDbg = this.flacEncoder.close(flacFs);
      this.addLog(`FLAC close: ${flacDbg}`);
      this.flacEncoder = null;
      if (this.settings.outputToNote && this.recordingPath) {
        await this.replacePlaceholderWithEmbed();
      }
      this.recordingPath = '';
    }

    // Stop VAD worker (resets state, but keeps worker alive for reuse)
    if (this.vadWorker) {
      this.vadWorker.postMessage({ type: 'stop' });
    }

    // Wait for ASR queue to drain (segments during drain go to current session)
    if (this.asrWorker) {
      await this.waitForAsrDrain();
    }

    // Reset TextProcessor AFTER drain — preserves needsSessionNewline for next session
    this.textProc.reset();

    // Don't terminate workers — keep them alive for next start
    // Release after 1 minute if not restarted (free ~1.5GB WASM heap)
    if (this.workerCleanupTimer) { clearTimeout(this.workerCleanupTimer); }
    this.workerCleanupTimer = window.setTimeout(() => {
      this.addLog('[cleanup] 1min idle, releasing workers');
      if (this.vadWorker) { this.vadWorker.terminate(); this.vadWorker = null; }
      if (this.asrWorker) { this.asrWorker.terminate(); this.asrWorker = null; }
      this.vadReady = false;
      this.asrReady = false;
      this.workerCleanupTimer = 0;
    }, 60 * 1000);

    this.asrBusy = false;
    this.flushLog('stop');

    // Sync View UI (button state + activity clock). Skip for unload (vault closing).
    if (reason !== 'unload') {
      const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
      const view = leaves.length > 0 ? leaves[0].view as VermilionVoiceView : null;
      if (view) {
        if (reason === 'auto') view.setStopped('auto');
        else if (reason === 'error') view.setStopped('error');
        else view.setStopped('manual');
      }
    }
    } finally {
      this.isStopping = false;
    }
  }

  waitForAsrDrain(): Promise<void> {
    const maxWait = 15000; // 15s max
    const start = Date.now();
    return new Promise(resolve => {
      const check = () => {
        const empty = !this.asrBusy && this.pendingSegments.length === 0;
        if (empty || Date.now() - start > maxWait) resolve();
        else setTimeout(check, 100);
      };
      check();
    });
  }

  // ---- Dual Worker setup ----

  async createWorkers(view: VermilionVoiceView) {
    // Clean up existing workers
    if (this.vadWorker) { this.vadWorker.terminate(); this.vadWorker = null; }
    if (this.asrWorker) { this.asrWorker.terminate(); this.asrWorker = null; }
    this.vadReady = false;
    this.asrReady = false;
    this.asrBusy = false;
    this.pendingSegments = [];
    this.pendingSegmentDrops = 0;

    this.addLog(`[mem:0-baseline] ${memLabel()}`);

    const fs: any = (window as any).require?.('fs') || require('fs');
    const readBuf = (p: string): ArrayBuffer => {
      const buf: Buffer = fs.readFileSync(p);
      // Large files (>4KB) bypass Node Buffer pool: byteOffset=0 and buffer is exact fit.
      // Return the underlying ArrayBuffer directly — zero-copy, avoids ~500MB peak.
      if (buf.byteOffset === 0 && buf.buffer.byteLength === buf.byteLength) {
        return buf.buffer;
      }
      // Fallback: small files may share a pooled ArrayBuffer, slice the exact portion.
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    };
    const readText = (p: string) => fs.readFileSync(p, 'utf-8');

    // Ensure ORT SIMD WASM exists (download from CDN if missing)
    this.addLog('[workers] ensureWasmFile...');
    const wasmPath = this.pluginDir + '/lib/ort-wasm-simd-threaded.wasm';
    await ensureWasmFile(wasmPath, this.addLog.bind(this));
    const simdWasm = readBuf(wasmPath);
    const jsepWasmPath = this.pluginDir + '/lib/ort-wasm-simd-threaded.jsep.wasm';
    const jsepWasm = fs.existsSync(jsepWasmPath) ? readBuf(jsepWasmPath) : null;
    this.addLog(`[mem:1-after-wasm-read] ${memLabel()} simd=${(simdWasm.byteLength/1048576).toFixed(1)}MB jsep=${jsepWasm ? (jsepWasm.byteLength/1048576).toFixed(1)+'MB' : 'none'}`);

    // Resolve model directory (use settings or default lib/models)
    const baseDir = this.settings.modelBasePath.replace(/\\/g, '/').replace(/\/$/, '')
      || `${this.pluginDir.replace(/\\/g, '/')}/models`;
    const modelsJsonPath = `${this.pluginDir.replace(/\\/g, '/')}/models.json`;
    if (fs.existsSync(modelsJsonPath)) {
      await ensureModels(
        baseDir,
        modelsJsonPath,
        this.addLog.bind(this),
        (status) => {
          view.setStatus('loading', `模型下载 ${status}`);
        },
      );
    }

    const vadDir = `${baseDir}/vad/speech_fsmn_vad_zh-cn-16k-common-onnx`;
    const asrDir = `${baseDir}/asr/speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-onnx`;
    const puncDir = `${baseDir}/punc/punc_ct-transformer_zh-cn-common-vocab272727-onnx`;

    this.addLog('[workers] loading models...');
    const vadModelBuf = readBuf(`${vadDir}/model_quant.onnx`);
    const vadCmvn = readText(`${vadDir}/am.mvn`);
    this.addLog(`[mem:2-after-vad-read] ${memLabel()} vadBuf=${(vadModelBuf.byteLength/1048576).toFixed(1)}MB`);
    const asrModelBuf = readBuf(`${asrDir}/model_quant.onnx`);
    const asrCmvn = readText(`${asrDir}/am.mvn`);
    this.addLog(`[mem:3-after-asr-read] ${memLabel()} asrBuf=${(asrModelBuf.byteLength/1048576).toFixed(1)}MB`);
    const puncModelBuf = readBuf(`${puncDir}/model_quant.onnx`);
    this.addLog(`[mem:4-after-punc-read] ${memLabel()} puncBuf=${(puncModelBuf.byteLength/1048576).toFixed(1)}MB`);
    const tokensJson = JSON.parse(readText(`${asrDir}/tokens.json`));
    const puncTokensJson = JSON.parse(readText(`${puncDir}/tokens.json`));
    // Verify ASR model header
    const asrHead = new Uint8Array(asrModelBuf.slice(0, 4));
    this.addLog(`[workers] asr header: ${Array.from(asrHead).map(b=>b.toString(16).padStart(2,'0')).join('')}`);

    // Create Worker A (VAD) from Blob URL
    this.addLog('[workers] creating VAD worker...');
    const vadCode = fs.readFileSync(this.pluginDir + '/worker-vad.js', 'utf-8');
    const vadBlob = new Blob([vadCode], { type: 'application/javascript' });
    this.vadWorker = new Worker(URL.createObjectURL(vadBlob), { type: 'module' });

    this.vadWorker.onerror = (e) => {
      debugErr('VAD Worker error:', e.message);
      view.setStatus('error', 'VAD Worker: ' + e.message);
    };

    this.vadWorker.onmessage = (e: MessageEvent<VadToMain>) => {
      this.handleVadMessage(e.data, view);
    };

    // Init VAD worker (transfer model buffers (zero-copy, frees main-thread ~500MB))
    const simdVad = simdWasm.slice(0);
    debugLog(`VAD postMessage: modelBuf=${vadModelBuf.byteLength} wasm=${simdVad.byteLength}`);
    debugLog(`VAD config: sensitivity=${this.settings.vadSensitivity} vadCfg=`, JSON.stringify(this.vadCfg));
    this.vadWorker.postMessage({
      type: 'init',
      config: {
        vadModelBuffer: vadModelBuf,
        vadCmvnText: vadCmvn,
        simdWasm: simdVad,
        sensitivity: this.settings.vadSensitivity,
        vadCfg: this.vadCfg!,
      },
    }, [vadModelBuf, simdVad]);

    // Create Worker B (ASR + PUNC) from Blob URL
    this.addLog('[workers] creating ASR worker...');
    const asrCode = fs.readFileSync(this.pluginDir + '/worker-asr.js', 'utf-8');
    const asrBlob = new Blob([asrCode], { type: 'application/javascript' });
    this.asrWorker = new Worker(URL.createObjectURL(asrBlob), { type: 'module' });

    this.asrWorker.onerror = (e) => {
      debugErr('ASR Worker error:', e.message);
      view.setStatus('error', 'ASR Worker: ' + e.message);
    };

    this.asrWorker.onmessage = (e: MessageEvent<AsrToMain>) => {
      this.handleAsrMessage(e.data, view);
    };

    // Init ASR worker
    const simdAsr = simdWasm.slice(0);
    debugLog(`ASR postMessage: asrBuf=${asrModelBuf.byteLength} puncBuf=${puncModelBuf.byteLength} wasm=${simdAsr.byteLength}`);
    this.asrWorker.postMessage({
      type: 'init',
      config: {
        asrModelBuffer: asrModelBuf,
        puncModelBuffer: puncModelBuf,
        asrCmvnText: asrCmvn,
        tokensJson: tokensJson,
        puncTokensJson: puncTokensJson,
        simdWasm: simdAsr,
      },
    }, [asrModelBuf, puncModelBuf, simdAsr]);  // Transfer ownership — main thread releases these buffers
    this.addLog(`[mem:5-after-asr-transfer] ${memLabel()} asrBuf now=${asrModelBuf.byteLength}B puncBuf now=${puncModelBuf.byteLength}B`);

    this.addLog(`[mem:6-waiting-workers] ${memLabel()}`);
    // Wait for both workers to be ready
    await new Promise<void>(resolve => {
      const iv = setInterval(() => {
        if (this.vadReady && this.asrReady) { clearInterval(iv); resolve(); }
      }, 100);
    });
    this.addLog(`[mem:7-workers-ready] ${memLabel()}`);
    this.addLog('[workers] both workers ready');

    // Delayed snapshot — catch GC / WASM heap growth
    const memStart = memRSS();
    const self = this;
    setTimeout(() => {
      self.addLog(`[mem:8-steady-5s] ${memLabel()} rss_delta=${((memRSS()-memStart)/1048576).toFixed(0)}MB`);
      self.flushLog('mem-report');
    }, 5000);

    this.flushLog('createWorkers-ok');
  }

  // ---- Message routing ----

  handleVadMessage(msg: VadToMain, view: VermilionVoiceView) {
    if (msg.type !== 'progress') this.addLog(`VAD → ${msg.type}${'status' in msg ? ':' + msg.status : ''}`);
    switch (msg.type) {
      case 'ready':
        this.vadReady = true;
        this.addLog(`VAD ready, asrReady=${this.asrReady}`);
        if (this.asrReady) {
          view.setStatus('ready', t('status.ready'));
          this.vadWorker!.postMessage({ type: 'start' });
          this.addLog('START sent to VAD');
        }
        break;
      case 'status':
        if (msg.status === 'listening') view.setStatus('recording', t('status.listening'));
        else if (msg.status === 'speech') view.setStatus('recording', t('status.speaking'));
        break;
      case 'segment':
        this.addLog(`VAD segment ${(msg.startMs/1000).toFixed(1)}s-${(msg.endMs/1000).toFixed(1)}s`);
        this.bumpActivity(view);
        this.dispatchSegment(msg.audio, msg.startMs, msg.endMs, msg.reason);
        break;
      case 'error':
        this.addLog(`VAD ERROR: ${msg.message}`);
        view.setStatus('error', msg.message);
        this.flushLog('VAD-error');
        break;
      case 'progress':
        view.setStatus('loading', `${msg.phase.toUpperCase()}: ${msg.pct}%`);
        if ((msg as any).log) this.addLog(`[vad:mem] ${(msg as any).log}`);
        break;
    }
  }

  handleAsrMessage(msg: AsrToMain, view: VermilionVoiceView) {
    if (msg.type !== 'progress') this.addLog(`ASR → ${msg.type}${'status' in msg ? ':' + msg.status : ''}`);
    switch (msg.type) {
      case 'ready':
        this.asrReady = true;
        this.addLog(`ASR ready, vadReady=${this.vadReady}`);
        if (this.vadReady) {
          view.setStatus('ready', t('status.ready'));
          this.vadWorker!.postMessage({ type: 'start' });
          this.addLog('START sent to VAD');
        }
        break;
      case 'status':
        if (msg.status === 'asr') view.setStatus('processing', t('status.recording'));
        else if (msg.status === 'punc') view.setStatus('processing', t('status.punc'));
        break;
      case 'result': {
        this.addLog(`ASR result: "${msg.text.slice(0, 40)}..." reason=${msg.reason || 'silence'}`);
        this.bumpActivity(view);
        this.handleAsrResult(msg.text, msg.startMs, msg.endMs, msg.reason, view, msg.perf);
        break;
      }
      case 'punc_result': {
        this.addLog(`ASR punc_result: "${msg.text.slice(0, 40)}..."`);
        this.bumpActivity(view);
        if (this.puncTimer) { clearTimeout(this.puncTimer); this.puncTimer = 0; }
        this.puncPending = null;
        const fromCarry = this.puncFromCarry;
        this.puncFromCarry = false;
        this.handleAsrResult(msg.text, msg.startMs, msg.endMs, undefined, view, undefined, fromCarry);
        break;
      }
      case 'error':
        this.addLog(`ASR ERROR: ${msg.message}`);
        view.setStatus('error', msg.message);
        this.asrBusy = false;
        this.drainPending();
        this.flushLog('ASR-error');
        break;
      case 'progress':
        view.setStatus('loading', `${msg.phase.toUpperCase()}: ${msg.pct}%`);
        if ((msg as any).log) this.addLog(`[asr:mem] ${(msg as any).log}`);
        break;
    }
  }

  // M2: pending segments soft cap (was 5 — too tight for slow ASR drains).
  // Now 20 with explicit warning + counter so user sees dropped data instead
  // of silently losing it.
  private static readonly PENDING_SEGMENT_SOFT_CAP = 20;
  private pendingSegmentDrops = 0;

  dispatchSegment(audioBuf: ArrayBuffer, startMs: number, endMs: number, reason: 'silence' | 'forced' = 'silence') {
    if (this.asrBusy) {
      this.addLog(`DISPATCH queue (busy, pending=${this.pendingSegments.length + 1})`);
      if (this.pendingSegments.length < VermilionVoicePlugin.PENDING_SEGMENT_SOFT_CAP) {
        this.pendingSegments.push({
          audio: new Float32Array(audioBuf),
          startMs,
          endMs,
          reason,
        });
      } else {
        // Soft cap hit — ASR too slow. Warn rather than silently drop.
        this.pendingSegmentDrops++;
        if (this.pendingSegmentDrops === 1 || this.pendingSegmentDrops % 10 === 0) {
          this.addLog(`[WARN] pendingSegments cap=${VermilionVoicePlugin.PENDING_SEGMENT_SOFT_CAP} reached, dropping audio (drops=${this.pendingSegmentDrops}, pending=${this.pendingSegments.length})`);
        }
      }
      return;
    }
    const skipPunc = !!this.textProc.getCarryBuffer();
    this.addLog(`DISPATCH send to ASR (reason=${reason}, skipPunc=${skipPunc})`);
    this.asrBusy = true;
    const audio = new Float32Array(audioBuf);
    this.asrWorker!.postMessage(
      { type: 'segment', audio: audio.buffer, startMs, endMs, reason, skipPunc },
      [audio.buffer],
    );
  }

  /**
   * Unified ASR result handling:
   * 1. If carry exists → combine carry + text, send to punc, check for re-split
   * 2. If forced → split at second-to-last punctuation, store carry
   * 3. Otherwise → output directly
   */
  private handleAsrResult(
    text: string, startMs: number, endMs: number,
    reason: string | undefined, view: VermilionVoiceView, perf?: any,
    isCarryCombined: boolean = false,
  ) {
    const carry = this.textProc.getCarryBuffer();
    this.addLog(`[handleAsrResult] text="${text.slice(0,30)}..." reason=${reason} carry="${carry.slice(0,20)}" isCarryCombined=${isCarryCombined}`);

    if (carry) {
      // Has carry from previous forced segment: combine and re-punctuate
      const combined = carry + text;
      this.textProc.clearCarryBuffer();
      this.addLog(`[carry] combined: "${combined.slice(0, 40)}..."`);
      // Timeout protection: if punc doesn't respond in 5s, output without punc
      this.puncPending = { text: combined, startMs, endMs, view };
      this.puncTimer = window.setTimeout(() => {
        this.addLog('[carry] punc timeout, outputting without punc');
        this.puncTimer = 0;
        this.puncPending = null;
        this.asrBusy = false;
        this.textProc.forceNewline();
        const parts = this.textProc.tick(combined, startMs, endMs);
        for (const p of parts) {
          if (p.text) {
            view.addSegment(p.text, startMs, endMs);
            if (this.settings.outputToNote) this.appendToNote(p.text);
          }
        }
        this.drainPending();
      }, 5000);
      this.puncFromCarry = true;
      this.asrWorker!.postMessage({ type: 'punc', text: combined, startMs, endMs });
      return;
    }

    // No carry
    if (isCarryCombined) this.textProc.forceNewline();

    if (reason === 'forced' || isCarryCombined) {
      // Forced segment: split at second-to-last punctuation, store carry
      const outputPart = this.textProc.setCarryText(text);
      if (outputPart) {
        const parts = this.textProc.tick(outputPart, startMs, endMs);
        for (const p of parts) {
          if (p.text) {
            view.addSegment(p.text, startMs, endMs, perf);
            if (this.settings.outputToNote) this.appendToNote(p.text);
          }
        }
      }
    } else {
      // Normal segment: output directly, no splitting
      const parts = this.textProc.tick(text, startMs, endMs);
      for (const p of parts) {
        if (p.text) {
          view.addSegment(p.text, startMs, endMs, perf);
          if (this.settings.outputToNote) this.appendToNote(p.text);
        }
      }
    }

    this.asrBusy = false;
    this.drainPending();
  }

  drainPending() {
    if (this.pendingSegments.length === 0) return;
    this.addLog(`DISPATCH drain (pending=${this.pendingSegments.length})`);
    const next = this.pendingSegments.shift()!;
    const skipPunc = !!this.textProc.getCarryBuffer();
    this.asrBusy = true;
    this.asrWorker!.postMessage(
      { type: 'segment', audio: next.audio.buffer, startMs: next.startMs, endMs: next.endMs, reason: next.reason, skipPunc },
      [next.audio.buffer],
    );
  }

  // ---- File output helpers ----

  private async ensureFolder(folderPath: string) {
    const parts = folderPath.split('/');
    let cur = '';
    for (const part of parts) {
      cur = cur ? cur + '/' + part : part;
      if (!cur) continue;
      try {
        if (!this.app.vault.getAbstractFileByPath(cur)) {
          await this.app.vault.createFolder(cur);
        }
      } catch { /* exists or can't create */ }
    }
  }

  private async ensureOutputFile() {
    const now = new Date();
    const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const ds = `${ym}-${String(now.getDate()).padStart(2, '0')}`;
    const folder = this.settings.outputFolder || 'Transcriptions';
    const targetDir = this.settings.organizeByMonth ? `${folder}/${ym}` : folder;
    await this.ensureFolder(targetDir);
    this.currentNotePath = `${targetDir}/转写_${ds}.md`;
    try {
      const file = this.app.vault.getAbstractFileByPath(this.currentNotePath);
      if (!file) {
        await this.app.vault.create(this.currentNotePath, '');
      }
    } catch { /* ignore */ }
  }

  private async insertNoteHeader() {
    if (!this.currentNotePath) return;
    const file = this.app.vault.getAbstractFileByPath(this.currentNotePath);
    if (!file) return;
    const now = new Date();
    const ts = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    const header = `\n\n---\n### ${ts}\n`;
    const content = await this.app.vault.read(file);
    await this.app.vault.modify(file, content + header);
  }

  private async insertAudioPlaceholder(filename: string) {
    if (!this.currentNotePath) return;
    const file = this.app.vault.getAbstractFileByPath(this.currentNotePath);
    if (!file) return;
    const now = new Date();
    const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    const placeholder = `🔴 **录音中** — ${ts} 开始 · \`${filename}\`\n`;
    this.pendingPlaceholder = placeholder;
    const content = await this.app.vault.read(file);
    await this.app.vault.modify(file, content + placeholder);
  }

  private async replacePlaceholderWithEmbed() {
    if (!this.currentNotePath || !this.pendingPlaceholder || !this.recordingPath) return;
    const file = this.app.vault.getAbstractFileByPath(this.currentNotePath);
    if (!file) return;
    // Compute vault-relative path from absolute recording path
    const vaultRoot = (this.app.vault.adapter as any).basePath as string;
    const vaultPrefix = vaultRoot.replace(/\\/g, '/').replace(/\/$/, '') + '/';
    const relPath = this.recordingPath.replace(/\\/g, '/').replace(vaultPrefix, '');
    const embed = `![[${relPath}]]`;
    const content = await this.app.vault.read(file);
    const replaced = content.replace(this.pendingPlaceholder.trim(), embed);
    await this.app.vault.modify(file, replaced);
    this.pendingPlaceholder = '';
  }

  private appendToNote(text: string) {
    if (!this.currentNotePath || !text) return;
    const file = this.app.vault.getAbstractFileByPath(this.currentNotePath);
    if (!file) return;
    this.app.vault.read(file).then((content: string) => {
      this.app.vault.modify(file, content + text);
    });
  }

  // ---- Audio capture ----

  async startMic(view: VermilionVoiceView) {
    const fs: any = (window as any).require?.('fs') || require('fs');
    const workletCode = fs.readFileSync(this.pluginDir + '/mic_worklet.js', 'utf-8');

    const audioCfg = this.appConfig?.audio_capture;

    // Use AudioCaptureManager for unified mic + system audio handling
    this.audioCaptureMgr = new AudioCaptureManager(
      {
        onData: async (data: Float32Array) => {
          // FLAC recording
          if (this.flacEncoder) {
            const flacFs: any = (window as any).require?.('fs') || require('fs');
            await this.flacEncoder.processChunk(data, flacFs);
          }
          // Forward to VAD (transfer buffer)
          if (this.vadWorker) {
            const buf = data.buffer.slice(0);
            this.vadWorker.postMessage({ type: 'chunk', data: buf }, [buf]);
          }
        },
        onStatus: (status) => {
          this.addLog(`[audio] status: ${status}`);
        },
        onError: (msg) => {
          this.addLog(`[audio] error: ${msg}`);
          new Notice(msg, 5000);
        },
      },
      workletCode,
      audioCfg || { mic_enabled: true, output_enabled: true, output_source: 'system', mix_mode: 'merge' },
    );

    this.addLog('[audio] starting capture...');
    this.audioCtx = await this.audioCaptureMgr.start(this.settings.audioDevice || undefined);
    this.addLog(`[audio] started (sampleRate=${this.audioCtx.sampleRate})`);

    // Listen for OS playback-device switches so we can rebind the desktop-audio
    // MediaStreamTrack (chromeMediaSource: 'desktop' is bound to a specific
    // endpoint at capture time and silently breaks when the user switches).
    const handler = () => {
      if (this.deviceChangeTimer) clearTimeout(this.deviceChangeTimer);
      this.deviceChangeTimer = window.setTimeout(async () => {
        this.deviceChangeTimer = null;
        if (this.audioCaptureMgr) {
          this.addLog('[audio] devicechange detected → reconnecting output');
          try {
            await this.audioCaptureMgr.reconnectOutput();
            this.addLog('[audio] output reconnected');
            new Notice('已自动重新连接桌面音频（播放设备已切换）', 3000);
          } catch (e: any) {
            this.addLog(`[audio] reconnect failed: ${e.message}`);
            new Notice(`设备切换后重连失败：${e.message}`, 5000);
          }
        }
      }, 2000);
    };
    navigator.mediaDevices.addEventListener('devicechange', handler);
    this.deviceChangeHandler = handler;
  }

  /** Restart audio capture with current config (e.g. after settings change). */
  async restartAudioCapture() {
    if (!this.audioCaptureMgr) return; // not running
    const fs: any = (window as any).require?.('fs') || require('fs');
    const workletCode = fs.readFileSync(this.pluginDir + '/mic_worklet.js', 'utf-8');
    const audioCfg = this.appConfig?.audio_capture;

    // Flush and reset TextProcessor (flush sets needsSessionNewline for next session)
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    const view = leaves.length > 0 ? leaves[0].view as VermilionVoiceView : null;
    const parts = this.textProc.flush(Date.now());
    if (view) {
      for (const p of parts) {
        if (p.text) {
          view.addSegment(p.text, 0, 0);
          if (this.settings.outputToNote) this.appendToNote(p.text);
        }
      }
    }
    this.textProc.reset();

    // Reset VAD state
    if (this.vadWorker) {
      this.vadWorker.postMessage({ type: 'stop' });
      this.vadWorker.postMessage({ type: 'start' });
    }

    // Stop current capture
    if (this.deviceChangeHandler) {
      navigator.mediaDevices.removeEventListener('devicechange', this.deviceChangeHandler);
      this.deviceChangeHandler = null;
    }
    if (this.deviceChangeTimer) {
      clearTimeout(this.deviceChangeTimer);
      this.deviceChangeTimer = null;
    }
    this.audioCaptureMgr.stop();
    this.audioCaptureMgr = null;
    this.audioCtx = null;

    // Recreate with new config
    this.audioCaptureMgr = new AudioCaptureManager(
      {
        onData: async (data: Float32Array) => {
          if (this.flacEncoder) {
            const flacFs: any = (window as any).require?.('fs') || require('fs');
            await this.flacEncoder.processChunk(data, flacFs);
          }
          if (this.vadWorker) {
            const buf = data.buffer.slice(0);
            this.vadWorker.postMessage({ type: 'chunk', data: buf }, [buf]);
          }
        },
        onStatus: (status) => { this.addLog(`[audio] status: ${status}`); },
        onError: (msg) => { this.addLog(`[audio] error: ${msg}`); new Notice(msg, 5000); },
      },
      workletCode,
      audioCfg || { mic_enabled: true, output_enabled: true, output_source: 'system', mix_mode: 'merge' },
    );

    this.addLog('[audio] restarting capture...');
    this.audioCtx = await this.audioCaptureMgr.start(this.settings.audioDevice || undefined);
    this.addLog(`[audio] restarted (sampleRate=${this.audioCtx.sampleRate})`);
  }

  // ---- Settings ----

  async loadSettings() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    // Defensive migration: explicit nullish-guards for v0.3.0 fields.
    // Object.assign() preserves defaults when source key is missing, but if the
    // saved JSON ever carries an explicit null/undefined for a newer key we want
    // the default to win rather than disable the feature silently.
    const m: any = this.settings;
    if (m.correctionLogEnabled == null) m.correctionLogEnabled = DEFAULT_SETTINGS.correctionLogEnabled;
    if (!m.correctionLogPath) m.correctionLogPath = DEFAULT_SETTINGS.correctionLogPath;
    if (!m.correctionLogMaxBytes || m.correctionLogMaxBytes <= 0) m.correctionLogMaxBytes = DEFAULT_SETTINGS.correctionLogMaxBytes;
    if (m.autoStopEnabled == null) m.autoStopEnabled = DEFAULT_SETTINGS.autoStopEnabled;
    if (!m.autoStopSilenceMs || m.autoStopSilenceMs < 0) m.autoStopSilenceMs = DEFAULT_SETTINGS.autoStopSilenceMs;
    if (m.autoStopBeepEnabled == null) m.autoStopBeepEnabled = DEFAULT_SETTINGS.autoStopBeepEnabled;
    // Migrate legacy autoSaveToNote → outputToNote
    if ((saved as any).autoSaveToNote && !saved.outputToNote) {
      this.settings.outputToNote = true;
    }
    // Trace loaded values to aid future debugging
    this.addLog(`[settings] autoStop=${m.autoStopEnabled} silenceMs=${m.autoStopSilenceMs} beep=${m.autoStopBeepEnabled} corrLog=${m.correctionLogEnabled} corrPath=${m.correctionLogPath}`);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  private loadAppConfig() {
    const fs: any = (globalThis as any).require?.('fs') || require('fs');
    const path: any = (globalThis as any).require?.('path') || require('path');
    const cfgPath = path.join(this.pluginDir, 'settings.json');
    try {
      if (fs.existsSync(cfgPath)) {
        const raw = fs.readFileSync(cfgPath, 'utf-8');
        this.appConfig = JSON.parse(raw);
        this.vadCfg = this.appConfig?.vad || null;
        this.addLog(`[config] loaded settings.json`);
      }
    } catch (e: any) {
      this.addLog(`[config] failed to load settings.json: ${e.message}`);
    }

    // Sync UI settings into appConfig and persist to keep settings.json in sync
    this.syncUiToAppConfig();
    this.saveAppConfig();
  }

  /** Sync UI settings (this.settings) into appConfig and rebuild TextProcessor/VadConfig. */
  syncUiToAppConfig() {
    if (!this.appConfig) this.appConfig = { text_processor: {} as any, vad: {} as any };
    if (!this.appConfig.text_processor) this.appConfig.text_processor = {} as any;
    if (!this.appConfig.vad) this.appConfig.vad = {} as any;
    if (!this.vadCfg) this.vadCfg = this.appConfig.vad;

    const s = this.settings;
    const tp = this.appConfig.text_processor;
    const vad = this.appConfig.vad;

    // UI → settings.json mapping
    tp.silence_threshold = s.silenceThreshold;
    tp.max_line_chars = s.maxLineChars;
    vad.max_speech_duration = s.maxSpeechDuration;
    // outputInterval: only in UI, not in settings.json

    // Update config in-place — preserves all runtime state (hasOutput, buffer, etc.)
    this.textProc.updateConfig({
      silence_threshold: tp.silence_threshold,
      max_line_chars: tp.max_line_chars,
      dedup_window: tp.dedup_window,
      newline_punctuation: tp.newline_punctuation,
      carry_punctuation: tp.carry_punctuation,
    });

    // Sync finance corrector config (no-op if corrector not loaded)
    // Note: finance corrector is held inside TextProcessor; reach in via setFinanceCorrector's
    // returned reference or re-create. Simpler: re-apply via the existing instance.
    // (Implementation: the corrector reads its own config each correct() call,
    //  so we only need to push settings here.)
  }

  /** Write current appConfig to settings.json. */
  saveAppConfig() {
    try {
      const fs: any = (globalThis as any).require?.('fs') || require('fs');
      const path: any = (globalThis as any).require?.('path') || require('path');
      const cfgPath = path.join(this.pluginDir, 'settings.json');
      fs.writeFileSync(cfgPath, JSON.stringify(this.appConfig, null, 2), 'utf-8');
    } catch (e: any) {
      this.addLog(`[config] failed to save settings.json: ${e.message}`);
    }
  }
}

// ---- Settings Tab ----

class VermilionVoiceSettingTab extends PluginSettingTab {
  plugin: VermilionVoicePlugin;

  constructor(app: App, plugin: VermilionVoicePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    containerEl.createEl('h2', { text: t('settings.title') });

    // ═══ Language (first setting) ═══
    new Setting(containerEl)
      .setName(t('settings.language'))
      .setDesc(t('settings.language.desc'))
      .addDropdown(d => {
        d.addOption('zh', '中文');
        d.addOption('en', 'English');
        d.setValue(s.language);
        d.onChange(async (v) => {
          this.plugin.settings.language = v as 'zh' | 'en';
          await this.plugin.saveSettings();
          setLanguage(v as 'zh' | 'en');
          this.display(); // re-render with new language
        });
      });

    // ═══ Model ═══
    this.sectionHeading(containerEl, t('settings.model'));

    new Setting(containerEl)
      .setName(t('settings.inference'))
      .setDesc(t('settings.inference.desc'))
      .addDropdown(d => {
        d.addOption('standard', t('settings.inference.standard'));
        d.addOption('performance', t('settings.inference.performance'));
        d.setValue(s.asrModelTier);
        d.onChange(async (v) => {
          this.plugin.settings.asrModelTier = v as 'standard' | 'performance';
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.modelDir'))
      .setDesc(t('settings.modelDir.desc'))
      .addText(text => text
        .setPlaceholder(t('settings.modelDir.placeholder'))
        .setValue(s.modelBasePath)
        .onChange(async (v) => {
          this.plugin.settings.modelBasePath = v;
          await this.plugin.saveSettings();
        }));

    // ═══ Output ═══
    this.sectionHeading(containerEl, t('settings.output'));

    let outputFolderText: any;
    let recordingFolderText: any;

    new Setting(containerEl)
      .setName(t('settings.outputToNote'))
      .setDesc(t('settings.outputToNote.desc'))
      .addToggle(toggle => {
        toggle.setValue(s.outputToNote);
        toggle.onChange(async (v) => {
          this.plugin.settings.outputToNote = v;
          await this.plugin.saveSettings();
          this.setDependentDisabled(outputFolderText, !v);
        });
      });

    new Setting(containerEl)
      .setName(t('settings.outputFolder'))
      .setDesc(t('settings.outputFolder.desc'))
      .setClass('vermilion-voice-setting-indent')
      .addText(text => {
        outputFolderText = text;
        text.setPlaceholder('03.语音转写');
        text.setValue(s.outputFolder);
        text.onChange(async (v) => {
          this.plugin.settings.outputFolder = v;
          await this.plugin.saveSettings();
        });
      });
    this.setDependentDisabled(outputFolderText, !s.outputToNote);

    new Setting(containerEl)
      .setName(t('settings.saveAudio'))
      .setDesc(t('settings.saveAudio.desc'))
      .addToggle(toggle => {
        toggle.setValue(s.saveAudio);
        toggle.onChange(async (v) => {
          this.plugin.settings.saveAudio = v;
          await this.plugin.saveSettings();
          this.setDependentDisabled(recordingFolderText, !v);
        });
      });

    new Setting(containerEl)
      .setName(t('settings.recordingFolder'))
      .setDesc(t('settings.recordingFolder.desc'))
      .setClass('vermilion-voice-setting-indent')
      .addText(text => {
        recordingFolderText = text;
        text.setPlaceholder('04.录音文件');
        text.setValue(s.recordingFolder);
        text.onChange(async (v) => {
          this.plugin.settings.recordingFolder = v;
          await this.plugin.saveSettings();
        });
      });
    this.setDependentDisabled(recordingFolderText, !s.saveAudio);

    new Setting(containerEl)
      .setName(t('settings.organizeByMonth'))
      .setDesc(t('settings.organizeByMonth.desc'))
      .setClass('vermilion-voice-setting-indent')
      .addToggle(toggle => {
        toggle.setValue(s.organizeByMonth);
        toggle.onChange(async (v) => {
          this.plugin.settings.organizeByMonth = v;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.postProcess'))
      .setDesc(t('settings.postProcess.desc'))
      .addToggle(toggle => {
        toggle.setValue(s.postProcessEnabled);
        toggle.onChange(async (v) => {
          this.plugin.settings.postProcessEnabled = v;
          await this.plugin.saveSettings();
        });
      });

    // ═══ Recognition ═══
    this.sectionHeading(containerEl, t('settings.granularity'));

    new Setting(containerEl)
      .setName(t('settings.vadSensitivity'))
      .setDesc(t('settings.vadSensitivity.desc'))
      .addDropdown(d => {
        d.addOption('high', t('settings.vadSensitivity.high'));
        d.addOption('medium', t('settings.vadSensitivity.medium'));
        d.addOption('low', t('settings.vadSensitivity.low'));
        d.setValue(s.vadSensitivity);
        d.onChange(async (v) => {
          this.plugin.settings.vadSensitivity = v as 'low' | 'medium' | 'high';
          await this.plugin.saveSettings();
          this.plugin.syncUiToAppConfig();
          this.plugin.saveAppConfig();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.outputInterval'))
      .setDesc(t('settings.outputInterval.desc'))
      .addDropdown(d => {
        d.addOption('1000', t('settings.outputInterval.1s'));
        d.addOption('3000', t('settings.outputInterval.3s'));
        d.addOption('5000', t('settings.outputInterval.5s'));
        d.setValue(String(s.outputInterval));
        d.onChange(async (v) => {
          this.plugin.settings.outputInterval = Number(v);
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.silenceThreshold'))
      .setDesc(t('settings.silenceThreshold.desc'))
      .addDropdown(d => {
        d.addOption('1.5', s.language === 'en' ? '1.5s (compact)' : '1.5 秒（紧凑）');
        d.addOption('2.0', '2.0s');
        d.addOption('2.5', s.language === 'en' ? '2.5s (default)' : '2.5 秒（默认）');
        d.addOption('3.0', s.language === 'en' ? '3.0s (loose)' : '3.0 秒（宽松）');
        d.setValue(Number(s.silenceThreshold).toFixed(1));
        d.onChange(async (v) => {
          this.plugin.settings.silenceThreshold = Number(v);
          await this.plugin.saveSettings();
          this.plugin.syncUiToAppConfig();
          this.plugin.saveAppConfig();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.maxLineChars'))
      .setDesc(t('settings.maxLineChars.desc'))
      .addDropdown(d => {
        d.addOption('60', '60');
        d.addOption('90', s.language === 'en' ? '90 (default)' : '90（默认）');
        d.addOption('120', '120');
        d.addOption('0', t('settings.maxLineChars.unlimited'));
        d.setValue(String(s.maxLineChars));
        d.onChange(async (v) => {
          this.plugin.settings.maxLineChars = Number(v);
          await this.plugin.saveSettings();
          this.plugin.syncUiToAppConfig();
          this.plugin.saveAppConfig();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.maxSpeechDuration'))
      .setDesc(t('settings.maxSpeechDuration.desc'))
      .addDropdown(d => {
        const isEn = s.language === 'en';
        const unit = (n: number) => isEn ? `${n}s` : `${n} 秒`;
        const wrap = (text: string) => isEn ? ` (${text})` : `（${text}）`;
        d.addOption('3', `${unit(3)}${wrap(t('settings.maxSpeechDuration.short'))}`);
        d.addOption('4', `${unit(4)}${wrap(t('settings.maxSpeechDuration.default'))}`);
        d.addOption('6', `${unit(6)}${wrap(t('settings.maxSpeechDuration.long'))}`);
        d.addOption('8', `${unit(8)}${wrap(t('settings.maxSpeechDuration.extra'))}`);
        d.setValue(String(s.maxSpeechDuration));
        d.onChange(async (v) => {
          this.plugin.settings.maxSpeechDuration = Number(v);
          await this.plugin.saveSettings();
          this.plugin.syncUiToAppConfig();
          this.plugin.saveAppConfig();
        });
      });

    // Auto-stop on silence (Feature 2)
    new Setting(containerEl)
      .setName(t('settings.autoStop'))
      .setDesc(t('settings.autoStop.desc'))
      .addToggle(toggle => {
        toggle.setValue(s.autoStopEnabled);
        toggle.onChange(async (v) => {
          this.plugin.settings.autoStopEnabled = v;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.autoStop.timeout'))
      .setDesc(t('settings.autoStop.timeout.desc'))
      .addDropdown(d => {
        d.addOption('0', t('settings.autoStop.timeout.disabled'));
        d.addOption('30000', t('settings.autoStop.timeout.30s'));
        d.addOption('60000', t('settings.autoStop.timeout.1min'));
        d.addOption('120000', t('settings.autoStop.timeout.2min'));
        d.addOption('300000', t('settings.autoStop.timeout.5min'));
        d.setValue(String(s.autoStopSilenceMs));
        d.onChange(async (v) => {
          this.plugin.settings.autoStopSilenceMs = Number(v);
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.autoStop.beep'))
      .setDesc(t('settings.autoStop.beep.desc'))
      .addToggle(toggle => {
        toggle.setValue(s.autoStopBeepEnabled);
        toggle.onChange(async (v) => {
          this.plugin.settings.autoStopBeepEnabled = v;
          await this.plugin.saveSettings();
        });
      });

    // Correction audit log (Feature 1)
    new Setting(containerEl)
      .setName(t('settings.correctionLog'))
      .setDesc(t('settings.correctionLog.desc'))
      .addToggle(toggle => {
        toggle.setValue(s.correctionLogEnabled);
        toggle.onChange(async (v) => {
          this.plugin.settings.correctionLogEnabled = v;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.correctionLog.path'))
      .setDesc(t('settings.correctionLog.path.desc'))
      .addText(text => {
        text.setPlaceholder('04.录音文件/corrections.jsonl');
        text.setValue(s.correctionLogPath);
        text.onChange(async (v) => {
          this.plugin.settings.correctionLogPath = v;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.correctionLog.maxBytes'))
      .addText(text => {
        text.setPlaceholder(String(5 * 1024 * 1024));
        text.setValue(String(s.correctionLogMaxBytes));
        text.onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!isNaN(n) && n > 0) {
            this.plugin.settings.correctionLogMaxBytes = n;
            await this.plugin.saveSettings();
          }
        });
      });

    // ═══ Audio ═══
    this.sectionHeading(containerEl, t('settings.audio'));

    const audioCfg = this.plugin.appConfig?.audio_capture || { mic_enabled: true, output_enabled: true, output_source: 'system', mix_mode: 'merge' };

    const updateMicEnabled = () => {
      const disabled = audioCfg.output_enabled && !audioCfg.mic_enabled;
      if (audioSelectEl) audioSelectEl.disabled = disabled;
      if (micSettingRow) {
        const info = micSettingRow.querySelector('.setting-item-info') as HTMLElement;
        if (info) info.style.opacity = disabled ? '0.4' : '1';
        micSettingRow.classList.toggle('vermilion-voice-setting-disabled', disabled);
      }
    };

    new Setting(containerEl)
      .setName(t('settings.audioMode'))
      .setDesc(t('settings.audioMode.desc'))
      .addDropdown(d => {
        d.addOption('merge', t('settings.audioMode.merge'));
        d.addOption('mic', t('settings.audioMode.mic'));
        d.addOption('output', t('settings.audioMode.output'));
        const current = audioCfg.mix_mode === 'merge' && audioCfg.output_enabled ? 'merge'
          : audioCfg.output_enabled && !audioCfg.mic_enabled ? 'output'
          : 'mic';
        d.setValue(current);
        d.onChange(async (v) => {
          if (v === 'mic') {
            audioCfg.mic_enabled = true;
            audioCfg.output_enabled = false;
            audioCfg.mix_mode = undefined;
          } else if (v === 'output') {
            audioCfg.mic_enabled = false;
            audioCfg.output_enabled = true;
            audioCfg.mix_mode = undefined;
          } else {
            audioCfg.mic_enabled = true;
            audioCfg.output_enabled = true;
            audioCfg.mix_mode = 'merge';
          }
          this.plugin.syncUiToAppConfig();
          this.plugin.saveAppConfig();
          updateMicEnabled();
          if (this.plugin.audioCaptureMgr) {
            try {
              await this.plugin.restartAudioCapture();
              new Notice(t('notice.audioModeSwitched'));
            } catch (e: any) {
              new Notice(t('notice.audioModeFailed') + ': ' + e.message);
            }
          } else {
            new Notice(t('notice.audioModeNextStart'));
          }
        });
      });

    let audioSelectEl: HTMLSelectElement;
    let micSettingRow: HTMLElement;

    const audioSetting = new Setting(containerEl)
      .setName(t('settings.micDevice'))
      .setDesc(t('settings.micDevice.desc'))
      .addDropdown(d => {
        d.addOption('', t('settings.micDevice.default'));
        if (s.audioDevice) d.addOption(s.audioDevice, s.audioDevice);
        d.setValue(s.audioDevice);
        audioSelectEl = d.selectEl;
        d.onChange(async (v) => {
          this.plugin.settings.audioDevice = v;
          await this.plugin.saveSettings();
        });
      });

    micSettingRow = audioSetting.settingEl;
    updateMicEnabled();

    audioSetting.addExtraButton(btn => {
      btn.setIcon('refresh-cw');
      btn.setTooltip(t('settings.micDevice.refresh'));
      btn.onClick(async () => {
        await this.refreshAudioDevices(audioSelectEl);
      });
    });

    this.refreshAudioDevices(audioSelectEl);

  }

  private sectionHeading(el: HTMLElement, title: string) {
    const h = el.createDiv({ cls: 'vermilion-voice-settings-heading' });
    h.setText(title);
  }

  /** Disable the text input AND the setting row label/desc. */
  private setDependentDisabled(textComp: any, disabled: boolean) {
    if (!textComp) return;
    textComp.inputEl.disabled = disabled;
    // Gray out the setting row's label area
    const row = textComp.inputEl.closest('.setting-item');
    if (row) {
      const info = row.querySelector('.setting-item-info') as HTMLElement;
      if (info) info.style.opacity = disabled ? '0.4' : '1';
      (row as HTMLElement).classList.toggle('vermilion-voice-setting-disabled', disabled);
    }
  }

  private async refreshAudioDevices(selectEl: HTMLSelectElement) {
    // Request mic permission first so labels become available
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(t => t.stop());
    } catch {
      // User denied or no mic — still try to enumerate (may get empty labels)
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices.filter(d => d.kind === 'audioinput');
      const currentVal = selectEl.value;
      selectEl.innerHTML = '';
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = t('settings.micDevice.default');
      selectEl.appendChild(opt);
      for (const d of inputs) {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || `设备 ${d.deviceId.slice(0, 8)}...`;
        if (d.deviceId === currentVal) o.selected = true;
        selectEl.appendChild(o);
      }
    } catch (e) {
      debugLog('Cannot enumerate audio devices:', e);
    }
  }
}
