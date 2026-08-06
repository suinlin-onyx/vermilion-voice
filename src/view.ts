import { ItemView, WorkspaceLeaf } from 'obsidian';
import { t } from './i18n';

export const VIEW_TYPE = 'vermilion-voice-view';

export type StopReason = 'manual' | 'auto' | 'error' | 'close';

export class VermilionVoiceView extends ItemView {
  private isRunning = false;
  private statusEl: HTMLElement;
  private outputEl: HTMLElement;
  private bufferEl: HTMLElement;
  private segCountEl: HTMLElement;
  private btnStart: HTMLButtonElement;
  private btnStop: HTMLButtonElement;
  private btnClear: HTMLButtonElement;
  private btnReconnectAudio: HTMLButtonElement;
  private activityEl: HTMLElement;
  private segCount = 0;

  // Activity clock state (auto-stop countdown)
  private lastActivityTime = 0;
  private autoStopTimeoutMs = 0;
  private autoStopEnabled = false;
  private activityClockTimer: number = 0;

  // Callbacks set by main plugin
  onStart: (() => Promise<void>) | null = null;
  onStop: (() => void) | null = null;
  onReconnectAudio: (() => Promise<void>) | null = null;

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'Vermilion Voice';
  }

  getIcon(): string {
    return 'mic';
  }

  async onOpen() {
    const container = this.containerEl.children[1];
    container.empty();
    container.addClass('vermilion-voice-container');

    // Header
    const header = container.createEl('div', { cls: 'vermilion-voice-header' });
    header.createEl('span', { text: t('view.title'), cls: 'vermilion-voice-title' });

    this.statusEl = header.createEl('span', {
      text: t('view.status.idle'),
      cls: 'vermilion-voice-status vermilion-voice-idle',
    });

    // Controls
    const controls = container.createEl('div', { cls: 'vermilion-voice-controls' });
    this.btnStart = controls.createEl('button', {
      text: t('view.btn.start'),
      cls: 'vermilion-voice-btn vermilion-voice-btn-start',
    });
    this.btnStop = controls.createEl('button', {
      text: t('view.btn.stop'),
      cls: 'vermilion-voice-btn vermilion-voice-btn-stop',
    });
    this.btnStop.disabled = true;

    this.btnClear = controls.createEl('button', {
      text: t('view.btn.clear'),
      cls: 'vermilion-voice-btn vermilion-voice-btn-clear',
    });

    this.btnReconnectAudio = controls.createEl('button', {
      text: t('view.btn.reconnectAudio'),
      cls: 'vermilion-voice-btn vermilion-voice-btn-reconnect',
    });
    this.btnReconnectAudio.disabled = true;

    // Auto-stop countdown indicator (rightmost)
    this.activityEl = controls.createEl('span', {
      text: '',
      cls: 'vermilion-voice-activity',
    });
    this.activityEl.style.display = 'none';

    this.btnStart.addEventListener('click', async () => {
      if (this.onStart) {
        this.btnStart.disabled = true;
        this.btnClear.disabled = true;
        this.btnReconnectAudio.disabled = true;
        this.setStatus('loading', t('status.requestMic'));
        try {
          await this.onStart();
          this.isRunning = true;
          this.btnStop.disabled = false;
          this.btnReconnectAudio.disabled = false;
          this.setStatus('recording', t('status.recording'));
        } catch (e: any) {
          this.setStatus('error', e.message);
          this.btnStart.disabled = false;
          this.btnClear.disabled = false;
          this.btnReconnectAudio.disabled = true;
        }
      }
    });

    this.btnStop.addEventListener('click', () => {
      // State update is driven by main.ts via setStopped() once stopRecognition() completes.
      if (this.onStop) this.onStop();
    });

    this.btnClear.addEventListener('click', () => {
      this.clear();
    });

    this.btnReconnectAudio.addEventListener('click', async () => {
      if (this.onReconnectAudio) {
        this.btnReconnectAudio.disabled = true;
        try {
          await this.onReconnectAudio();
        } finally {
          this.btnReconnectAudio.disabled = !this.isRunning;
        }
      }
    });

    // Stats bar
    const stats = container.createEl('div', { cls: 'vermilion-voice-stats' });
    this.bufferEl = stats.createEl('span', { text: `${t('view.buffer')}: 0s`, cls: 'vermilion-voice-stat' });
    this.segCountEl = stats.createEl('span', { text: `${t('view.segments')}: 0`, cls: 'vermilion-voice-stat' });

    // Output
    this.outputEl = container.createEl('div', { cls: 'vermilion-voice-output' });
    this.outputEl.createEl('div', {
      text: t('view.placeholder'),
      cls: 'vermilion-voice-placeholder',
    });
  }

  async onClose() {
    this.stopActivityClock();
    if (this.isRunning && this.onStop) this.onStop();
  }

  /**
   * Unified stopped-state UI update, driven by main.ts after stopRecognition().
   * Replaces the inline state mutation that previously lived in btnStop's click handler.
   */
  setStopped(reason: StopReason = 'manual') {
    this.isRunning = false;
    this.btnStart.disabled = false;
    this.btnStop.disabled = true;
    this.btnClear.disabled = false;
    this.btnReconnectAudio.disabled = true;
    this.stopActivityClock();
    if (reason === 'auto') {
      this.setActivityText(t('view.activity.autoStopped'));
    } else if (reason !== 'error') {
      // 'manual' | 'close': hide countdown; 'error': leave status alone for caller.
      this.hideActivity();
    }
    if (reason !== 'error') {
      this.setStatus('idle', t('status.stopped'));
    }
  }

  setStatus(cls: string, text: string) {
    this.statusEl.className = 'vermilion-voice-status vermilion-voice-' + cls;
    this.statusEl.textContent = text;
  }

  // ---- Activity clock (auto-stop countdown) ----

  /** Begin countdown rendering. Called by main.ts after startSilenceWatchdog(). */
  startActivityClock(lastActivityTime: number, timeoutMs: number, enabled: boolean) {
    this.stopActivityClock();
    this.lastActivityTime = lastActivityTime;
    this.autoStopTimeoutMs = timeoutMs;
    this.autoStopEnabled = enabled;
    if (!enabled || timeoutMs <= 0) {
      this.hideActivity();
      return;
    }
    this.activityEl.style.display = '';
    this.tickActivityClock();
    this.activityClockTimer = window.setInterval(() => this.tickActivityClock(), 1000);
  }

  /** Reset the idle clock immediately when a new recognition event arrives. */
  updateActivityTime(ts: number) {
    if (!this.activityClockTimer) return;  // not running
    this.lastActivityTime = ts;
    this.tickActivityClock();
  }

  stopActivityClock() {
    if (this.activityClockTimer) {
      clearInterval(this.activityClockTimer);
      this.activityClockTimer = 0;
    }
  }

  private tickActivityClock() {
    if (!this.autoStopEnabled || this.autoStopTimeoutMs <= 0) {
      this.hideActivity();
      return;
    }
    const idleSec = Math.floor((Date.now() - this.lastActivityTime) / 1000);
    const remainingMs = this.autoStopTimeoutMs - idleSec * 1000;
    if (idleSec < 0) {
      this.hideActivity();
      return;
    }
    this.activityEl.textContent = `${t('view.activity.lastSpeech')} ${idleSec}s`;
    this.activityEl.classList.toggle('vermilion-voice-activity-warn', remainingMs <= 10_000 && remainingMs > 0);
    this.activityEl.classList.toggle('vermilion-voice-activity-imminent', remainingMs <= 5_000 && remainingMs > 0);
    this.activityEl.classList.remove('vermilion-voice-activity-stopped');
  }

  private setActivityText(text: string) {
    this.activityEl.textContent = text;
    this.activityEl.classList.remove('vermilion-voice-activity-warn', 'vermilion-voice-activity-imminent');
    this.activityEl.classList.add('vermilion-voice-activity-stopped');
  }

  private hideActivity() {
    this.activityEl.textContent = '';
    this.activityEl.classList.remove('vermilion-voice-activity-warn', 'vermilion-voice-activity-imminent', 'vermilion-voice-activity-stopped');
    this.activityEl.style.display = 'none';
  }

  setBuffer(seconds: number) {
    this.bufferEl.textContent = `${t('view.buffer')}: ${seconds.toFixed(1)}s`;
  }

  addSegment(text: string, startMs: number, endMs: number, perf?: any) {
    this.segCount++;
    this.segCountEl.textContent = `${t('view.segments')}: ${this.segCount}`;

    const ph = this.outputEl.querySelector('.vermilion-voice-placeholder');
    if (ph) ph.remove();

    const seg = this.outputEl.createEl('div', { cls: 'vermilion-voice-segment' });

    let timeStr = `${(startMs / 1000).toFixed(1)}s — ${(endMs / 1000).toFixed(1)}s`;
    if (perf) {
      timeStr += ` | VAD ${perf.vadMs}ms | FB ${perf.asrFbankMs}ms | ASR ${perf.asrInferMs}ms | DEC ${perf.asrDecodeMs}ms | PUNC ${perf.puncMs}ms | Heap ${perf.heapMB}MB`;
    }
    seg.createEl('div', { text: timeStr, cls: 'vermilion-voice-seg-time' });
    seg.createEl('div', { text, cls: 'vermilion-voice-seg-text' });

    this.outputEl.scrollTop = this.outputEl.scrollHeight;
  }

  clear() {
    this.outputEl.empty();
    this.outputEl.createEl('div', {
      text: t('view.placeholder'),
      cls: 'vermilion-voice-placeholder',
    });
    this.segCount = 0;
    this.segCountEl.textContent = `${t('view.segments')}: 0`;
    this.bufferEl.textContent = `${t('view.buffer')}: 0s`;
  }
}
