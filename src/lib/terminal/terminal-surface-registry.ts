'use client';

import { PTY_LATENCY_ENABLED, traceTerminalLatency } from './terminal-latency-diagnostics';

import type { IBufferLine, ITheme, IUnicodeHandling } from '@xterm/xterm';
import { shouldUseLinuxTerminalIme } from './terminal-ime-platform';
import { v4 as uuidv4 } from 'uuid';
import { wsClient } from '@/lib/ws/client';
import type { ServerTransportMessage } from '@/lib/ws/message-types';
import type { TerminalInterruptInputPolicy } from '@/lib/cli/providers/types';
import { useSessionStore } from '@/stores/session-store';
import { useNotificationStore } from '@/stores/notification-store';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import {
  setPendingTerminalLaunch,
  takePendingTerminalLaunch,
  type PendingTerminalLaunch,
} from './pending-terminal-launch';
import { isGlobalShortcutKeydown } from '@/lib/keyboard/terminal-passthrough';
import { dispatchTerminalLaunchResult } from './terminal-launch-result';
import { clearClientTerminalHandoff } from './client-terminal-handoff-state';
import {
  getTerminalTheme,
  getTerminalThemePresets,
  type TesseraTerminalTheme,
} from './terminal-theme';
import type {
  TerminalAppearance,
  TerminalColorSchemeMode,
  TerminalLaunchIntent,
} from './types';
import {
  detectTerminalClientPlatform,
  isTerminalCopyShortcut,
  isTerminalPasteShortcut,
  resolveTerminalInputAction,
} from './terminal-key-input';
import {
  pasteTerminalClipboard,
  uploadTerminalClipboardFile,
  uploadTerminalClipboardImage,
  type ElectronTerminalClipboardApi,
} from './terminal-clipboard-paste';
import {
  installTerminalOsc52Handler,
  type TerminalOsc52Parser,
} from './terminal-osc52';
import {
  scheduleTerminalScrollIntentSync,
  TerminalScrollController,
  type TerminalScrollRestorePoint,
  type TerminalScrollTarget,
} from './terminal-scroll-controller';
import { LayoutSettleRunner } from './layout-settle-runner';
import {
  waitForStableStartupGrid,
  type TerminalGridDimensions,
} from './terminal-startup-grid-settle';
import {
  reconcileTerminalGrid,
  type TerminalGridAck,
  type TerminalGridReconcileHandle,
} from './terminal-grid-reconcile';
import { createTerminalExternalLinkHandlers } from './terminal-external-link';
import {
  QuietTerminalRenderRecovery,
  TerminalBackgroundSgrDetector,
  resetAndRefreshTerminalRenderers,
} from './terminal-render-recovery';
import { forceRepaintThroughRenderPause } from './terminal-render-pause-release';
import {
  writeForegroundTerminalChunk,
  discardForegroundRenderSettle,
} from './terminal-foreground-render-settle';
import {
  attachTerminalMouseWheelMultiplier,
  isTerminalTuiOwnedWheelEvent,
} from './terminal-mouse-wheel';
import { activateTesseraTerminalUnicodeProvider } from './terminal-unicode-provider';
import { buildTerminalSnapshotReplay } from './terminal-snapshot-replay';
import {
  sanitizeXtermGeneratedData,
  type TerminalKeyboardOwner,
} from './terminal-input-policy';
import { subscribeSessionRestart } from '@/lib/session/session-restart-lifecycle';

export type TerminalSurfaceStatus = 'starting' | 'running' | 'exited' | 'error';

export interface TerminalSurfaceSnapshot {
  video?: { path: string; sessionId: string };
  status: TerminalSurfaceStatus;
  subtitle: string;
  isAtBottom: boolean;
  appearanceMode: TerminalColorSchemeMode;
  themeRestartRequired: boolean;
  themeRestartAllowed: boolean;
}

export interface TerminalSurfaceOptions {
  registryKey: string;
  terminalId: string;
  theme: TesseraTerminalTheme;
  appearanceMode: TerminalColorSchemeMode;
  fontSize: number;
  cwd?: string | null;
  sessionId?: string | null;
  launch?: { providerId: string; sessionId: string };
  previewOwned?: boolean;
}

/**
 * Rows around the cursor that belong to the CLI's input box — its border above,
 * and the border plus hint/status line below (Claude Code and Codex both draw
 * roughly this shape).
 */
const PROMPT_BOX_ROWS_ABOVE = 2;
const PROMPT_BOX_ROWS_BELOW = 2;

type XtermLike = TerminalScrollTarget & {
  buffer: { active: { getLine(index: number): IBufferLine | undefined } };
  cols: number;
  rows: number;
  options: { theme?: ITheme; fontSize?: number };
  unicode: IUnicodeHandling;
  modes: { sendFocusMode: boolean };
  parser: TerminalOsc52Parser;
  textarea?: HTMLTextAreaElement;
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void;
  attachCustomWheelEventHandler(handler: (event: WheelEvent) => boolean): void;
  element?: HTMLElement;
  loadAddon(addon: unknown): void;
  open(element: HTMLElement): void;
  focus(): void;
  getSelection(): string;
  hasSelection(): boolean;
  paste(data: string): void;
  write(data: string, callback?: () => void): void;
  reset(): void;
  resize(cols: number, rows: number): void;
  refresh(start: number, end: number): void;
  onData(callback: (data: string) => void): { dispose(): void };
  onScroll(callback: (viewportY: number) => void): { dispose(): void };
  dispose(): void;
};

type XtermTextareaState = {
  readOnly: boolean;
  tabIndex: number;
  inputMode: string | null;
  inert: boolean;
};

type FitAddonLike = {
  fit(): void;
  proposeDimensions(): { cols: number; rows: number } | undefined;
  dispose?(): void;
};

type WebglAddonLike = {
  clearTextureAtlas(): void;
  dispose(): void;
  onContextLoss(listener: () => void): void;
};

// While Chromium refuses WebGL context creation (GPU process crashed, or WebGL
// blocked after repeated resets), every attach attempt burns a canvas and a
// failed getContext. Latch the first failure and skip attempts until the next
// wake/reveal recovery boundary clears it.
let webglAttachFailedSinceRecovery = false;

/**
 * xterm clears the drawing buffer on dispose but Windows/ANGLE can keep the
 * driver context alive, so rapid surface churn runs into Chromium's active
 * WebGL context budget. Release the context and collapse the canvas so the
 * slot frees immediately. All access is typeof-guarded: an xterm upgrade
 * degrades this to a no-op.
 */
function releaseXtermWebglContext(addon: unknown): void {
  try {
    const renderer = (
      addon as {
        _renderer?: {
          _gl?: { getExtension(name: string): { loseContext(): void } | null };
          _canvas?: { width: number; height: number };
        };
      } | null
    )?._renderer;
    renderer?._gl?.getExtension('WEBGL_lose_context')?.loseContext();
    if (renderer?._canvas) {
      renderer._canvas.width = 0;
      renderer._canvas.height = 0;
    }
  } catch {
    // Best-effort; the context may already be lost.
  }
}

const surfaces = new Map<string, TerminalSurface>();
function recoverAllTerminalRenderers(): void {
  resetAndRefreshTerminalRenderers(surfaces.values());
}

// Wake recovery. Windows reclaims GPU contexts across sleep/display-off and
// window occlusion far more aggressively than macOS, so a resume must retry
// WebGL and repaint. Strength is tiered like orca's: plain refocus (alt-tab)
// is frequent and often lands mid-stream — wiping the shared glyph atlas then
// provokes xterm's page-merge race — so focus keeps the warm atlas and only a
// genuine visibility resume clears it.
let wakeRecoveryInstalled = false;
let wakeRecoveryFrameId: number | null = null;
let wakeRecoveryClearAtlases = false;

function recoverTerminalsAfterWake(clearAtlases: boolean): void {
  if (wakeRecoveryFrameId !== null) {
    // A pending settled pass may only upgrade in strength — a plain focus
    // landing after a genuine wake must not skip its atlas clear.
    wakeRecoveryClearAtlases ||= clearAtlases;
    return;
  }
  wakeRecoveryClearAtlases = clearAtlases;
  for (const surface of surfaces.values()) surface.resumeRenderingAfterWake();
  // The synchronous pass can run before revealed surfaces are laid out, where
  // the WebGL renderer drops redraw requests. Follow with a settled frame.
  wakeRecoveryFrameId = requestAnimationFrame(() => {
    wakeRecoveryFrameId = null;
    const clearAtlasesOnSettle = wakeRecoveryClearAtlases;
    wakeRecoveryClearAtlases = false;
    if (clearAtlasesOnSettle) {
      recoverAllTerminalRenderers();
      return;
    }
    for (const surface of surfaces.values()) surface.refreshTerminalViewport();
  });
}

function installTerminalWakeRecovery(): void {
  if (wakeRecoveryInstalled || typeof window === 'undefined') return;
  wakeRecoveryInstalled = true;
  window.addEventListener('focus', () => recoverTerminalsAfterWake(false));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') recoverTerminalsAfterWake(true);
  });
}
const sharedTerminalRenderRecovery = new QuietTerminalRenderRecovery(
  recoverAllTerminalRenderers,
);
let parkingLot: HTMLElement | null = null;

/**
 * How long a surface stays hot (xterm/WebGL alive) after its tab goes
 * inactive, or after its host unmounts, before it cold-parks: see
 * `TerminalSurface.coldPark`.
 */
const COLD_PARK_DELAY_MS = 30_000;
const TERMINAL_RESIZE_SETTLE_DELAY_MS = 150;
const SNAPSHOT_REPLAY_STALL_TIMEOUT_MS = 4_000;

type SnapshotReplayState =
  | { epoch: number; phase: 'parsing'; watchdogTimerId: number | null }
  | { epoch: number; phase: 'fitting' };

function hasFrameClock(): boolean {
  return typeof requestAnimationFrame === 'function'
    && typeof cancelAnimationFrame === 'function';
}

function getParkingLot(): HTMLElement {
  if (parkingLot?.isConnected) return parkingLot;

  const element = document.createElement('div');
  element.dataset.tesseraTerminalParking = 'true';
  Object.assign(element.style, {
    position: 'fixed',
    left: '-10000px',
    top: '-10000px',
    width: '1px',
    height: '1px',
    overflow: 'hidden',
    visibility: 'hidden',
    pointerEvents: 'none',
  });
  document.body.appendChild(element);
  parkingLot = element;
  return element;
}

function isModifierOnlyKey(key: string): boolean {
  return key === 'Shift'
    || key === 'Control'
    || key === 'Alt'
    || key === 'Meta'
    || key === 'CapsLock'
    || key === 'NumLock'
    || key === 'ScrollLock';
}

/**
 * Browser-side terminal surface with a lifetime independent from React.
 *
 * The xterm instance and its DOM stay alive while a session is temporarily out
 * of view. A WebSocket reconnect reattaches the same surface and uses the
 * server's serialized snapshot as the cold-recovery path.
 */
export class TerminalSurface {
  readonly surfaceId = uuidv4();

  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeMessages: () => void;
  private state: TerminalSurfaceSnapshot = {
    status: 'starting',
    subtitle: 'Starting terminal...',
    isAtBottom: true,
    appearanceMode: 'dark',
    themeRestartRequired: false,
    themeRestartAllowed: false,
  };
  private actualTerminalId: string;
  private theme: TesseraTerminalTheme;
  private appearanceMode: TerminalColorSchemeMode;
  private requestedTheme: { theme: TesseraTerminalTheme; mode: TerminalColorSchemeMode } | null = null;
  private themeRestartLaunchIntent: TerminalLaunchIntent | null = null;
  private themeRestartPending = false;
  private fontSize: number;
  private terminal: XtermLike | null = null;
  private fitAddon: FitAddonLike | null = null;
  private webglAddon: WebglAddonLike | null = null;
  private webglCtor: (new () => WebglAddonLike) | null = null;
  private webglDisabledAfterContextLoss = false;
  private readonly backgroundSgrDetector = new TerminalBackgroundSgrDetector();
  private inputDisposable: { dispose(): void } | null = null;
  private scrollDisposable: { dispose(): void } | null = null;
  private scrollController: TerminalScrollController | null = null;
  private unsubscribeScrollController: (() => void) | null = null;
  private scrollTrackingCleanup: (() => void) | null = null;
  private pendingScrollStateFrameId: number | null = null;
  private scrollRebuildSettleTimerId: number | null = null;
  private readonly scrollSyncSettler = new LayoutSettleRunner();
  private pasteListener: ((event: ClipboardEvent) => void) | null = null;
  private compositionEndListener: ((event: CompositionEvent) => void) | null = null;
  private osc52Disposable: { dispose(): void } | null = null;
  private suppressNextNativePaste = false;
  private pasteSuppressionTimerId: number | null = null;
  private clipboardPasteQueue: Promise<void> = Promise.resolve();
  private root: HTMLDivElement | null = null;
  private intendedHost: HTMLElement | null = null;
  private mountedHost: HTMLElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private pendingFitFrameId: number | null = null;
  private pendingFitClaim = false;
  private resizeSettleTimerId: number | null = null;
  /** Last grid the server reported the PTY at; null until the first echo. */
  private appliedGrid: TerminalGridAck | null = null;
  /** Grid sent with the last create request — where reconcile starts counting. */
  private lastRequestedGrid: TerminalGridDimensions | null = null;
  private gridReconcile: TerminalGridReconcileHandle | null = null;
  private startupGridPromise: Promise<TerminalGridDimensions | undefined> | null = null;
  private initializePromise: Promise<boolean> | null = null;
  private coldParkTimerId: number | null = null;
  private attachedConnectionGeneration = 0;
  private pendingLaunch: PendingTerminalLaunch | null = null;
  private serverGeneration: number | null = null;
  private interruptInputPolicy: TerminalInterruptInputPolicy = 'none';
  private lastSequence = 0;
  // xterm's write queue is the output-ordering boundary. This state only
  // blocks onData while snapshot bytes are parsing and remembers the fit that
  // must follow; live PTY output continues into xterm's FIFO immediately.
  private snapshotReplay: SnapshotReplayState | null = null;
  private replayEpoch = 0;
  private snapshotReplayRecoveryAttempted = false;
  private onInput: (() => void) | null = null;
  private terminalInputOriginArmed = false;
  private terminalInputOriginEpoch = 0;
  private keyboardOwner: TerminalKeyboardOwner = 'xterm';
  private xtermTextareaState: XtermTextareaState | null = null;
  private disposed = false;
  private autoConnect = true;
  private sessionWasPresent = false;
  private readonly unsubscribeSessionStore: (() => void) | null;
  private readonly unsubscribeSessionRestart: (() => void) | null;

  constructor(private readonly options: TerminalSurfaceOptions) {
    this.theme = { ...options.theme };
    this.appearanceMode = options.appearanceMode;
    this.state = { ...this.state, appearanceMode: options.appearanceMode };
    this.fontSize = options.fontSize;
    this.actualTerminalId = options.terminalId;
    this.unsubscribeMessages = wsClient.subscribeServerMessages((message) => {
      this.handleServerMessage(message);
    });
    this.sessionWasPresent = Boolean(
      options.sessionId && projectViewWorkspaceState.resolveSession(options.sessionId),
    );
    this.unsubscribeSessionStore = options.sessionId
      ? useSessionStore.subscribe((state) => {
          const present = Boolean(projectViewWorkspaceState.resolveSession(options.sessionId!));
          if (this.sessionWasPresent && !present) {
            // The REST/WS session-close path owns PTY termination. This only
            // releases the renderer surface and its subscriber.
            this.dispose();
            return;
          }
          if (present) this.sessionWasPresent = true;
        })
      : null;
    this.unsubscribeSessionRestart = options.sessionId
      ? subscribeSessionRestart(options.sessionId, (succeeded, message) => {
          if (!succeeded) {
            this.autoConnect = false;
            this.updateState('error', message ?? 'Session restart failed');
            return;
          }
          void this.restart();
        })
      : null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): TerminalSurfaceSnapshot => this.state;

  setTheme(theme: TesseraTerminalTheme, mode: TerminalColorSchemeMode): void {
    this.requestedTheme = { theme: { ...theme }, mode };
    if (this.attachedConnectionGeneration > 0 && this.state.status === 'running') {
      const sent = wsClient.setTerminalAppearance(
        this.actualTerminalId,
        this.surfaceId,
        this.toAppearance(theme, mode),
      );
      if (sent) return;
    }
    this.applyTheme(theme, mode);
    this.setThemeRestartRequired(false);
  }

  restartForTheme(): void {
    if (
      this.disposed
      || !this.requestedTheme
      || !this.state.themeRestartRequired
      || !this.state.themeRestartAllowed
    ) return;
    const { theme, mode } = this.requestedTheme;
    this.applyTheme(theme, mode);
    this.setThemeRestartRequired(false);
    this.themeRestartPending = true;
    this.autoConnect = true;
    this.snapshotReplayRecoveryAttempted = false;
    this.cancelSnapshotReplay();
    this.updateState('starting', 'Restarting terminal to apply theme...');
    wsClient.closeTerminal(this.actualTerminalId);
  }

  setFontSize(fontSize: number): void {
    if (this.fontSize === fontSize) return;
    this.fontSize = fontSize;
    if (!this.terminal) return;
    this.terminal.options.fontSize = fontSize;
    this.requestStableFit(false);
  }

  setInputListener(listener: (() => void) | null): void {
    this.onInput = listener;
  }

  setKeyboardOwner(owner: TerminalKeyboardOwner): void {
    if (this.keyboardOwner === owner) return;
    this.keyboardOwner = owner;
    if (owner === 'input-bar') {
      this.terminalInputOriginArmed = false;
      this.terminalInputOriginEpoch += 1;
    }
    this.applyKeyboardOwnership();
    this.syncScrollStateFromController();
  }

  async mount(host: HTMLElement): Promise<void> {
    if (this.disposed) return;
    this.cancelColdPark();
    this.intendedHost = host;
    if (!(await this.initialize())) return;
    if (this.disposed || this.intendedHost !== host || !this.root || !this.fitAddon) return;

    host.appendChild(this.root);
    this.mountedHost = host;
    this.resizeObserver?.disconnect();
    this.resizeObserver = new ResizeObserver(() => {
      this.requestStableFit(false);
      if (this.resizeSettleTimerId !== null) window.clearTimeout(this.resizeSettleTimerId);
      this.resizeSettleTimerId = window.setTimeout(() => {
        this.resizeSettleTimerId = null;
        this.requestStableFit(false);
      }, TERMINAL_RESIZE_SETTLE_DELAY_MS);
    });
    this.resizeObserver.observe(host);

    // Two frames, not one: the frame right after a reveal can still be laying
    // out the host, and the WebGL renderer silently drops redraw requests until
    // the surface is attached and measured.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (this.mountedHost !== host) return;
        this.requestStableFit(false);
        this.retryWebglAttachOnReveal();
        // While parked, output kept updating the renderer's per-cell model
        // without ever presenting a frame, so on reveal the model diff reports
        // those cells as unchanged and a plain repaint skips them. Rebuild from
        // the buffer. This goes through the shared recovery rather than this
        // surface's atlas alone: terminals with matching font settings share one
        // glyph atlas, and clearing it for a single surface would invalidate the
        // others' cached glyph coordinates without rebuilding their models.
        recoverAllTerminalRenderers();
      });
    });
  }

  unmount(host: HTMLElement): void {
    if (this.intendedHost === host) this.intendedHost = null;
    if (this.mountedHost !== host) return;

    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.cancelPendingFit();
    this.scrollController?.cancelPendingRestore();
    this.mountedHost = null;
    if (this.root && !this.disposed) {
      getParkingLot().appendChild(this.root);
    }
    this.scheduleColdPark();
  }

  async ensureConnected(): Promise<boolean> {
    if (this.disposed || !this.autoConnect) return false;
    if (!(await this.initialize()) || this.disposed) return false;

    const connectionGeneration = wsClient.getConnectionGeneration();
    if (
      connectionGeneration > 0
      && this.attachedConnectionGeneration === connectionGeneration
    ) {
      return true;
    }

    // The grid measured here becomes the PTY's size, and for a session that is
    // never revealed afterwards it stays that size for the runtime's whole life.
    // A pane measured mid-layout hands over a grid no viewport ever had, so wait
    // for the measurement to stop moving before committing to it.
    const dimensions = await this.settleStartupGrid();
    if (this.disposed || !this.autoConnect) return false;
    this.lastRequestedGrid = dimensions ?? null;
    const pendingLaunch = takePendingTerminalLaunch(this.options.terminalId);
    if (pendingLaunch) this.pendingLaunch = pendingLaunch;
    if (pendingLaunch?.locksSourceSession && pendingLaunch.intent) {
      this.themeRestartLaunchIntent = pendingLaunch.intent;
    }
    const sent = wsClient.createTerminal({
      terminalId: this.actualTerminalId,
      surfaceId: this.surfaceId,
      cwd: this.options.cwd,
      sessionId: this.options.sessionId,
      cols: dimensions?.cols,
      rows: dimensions?.rows,
      appearance: {
        mode: this.appearanceMode,
        foreground: this.theme.foreground,
        background: this.theme.background,
      },
      launchIntent: pendingLaunch?.intent,
      prefillInput: pendingLaunch?.prefillInput,
      launch: pendingLaunch?.launch ?? this.options.launch,
      previewOwnerToken: this.options.previewOwned ? this.surfaceId : undefined,
    });

    if (!sent) {
      if (pendingLaunch) {
        setPendingTerminalLaunch(this.options.terminalId, pendingLaunch);
        this.pendingLaunch = null;
      }
      this.updateState('starting', 'Waiting for server connection...');
      return false;
    }

    this.attachedConnectionGeneration = connectionGeneration;
    this.updateState('starting', 'Connecting terminal...');
    return true;
  }

  sendInput(data: string): boolean {
    if (
      this.disposed
      // A cold-parked surface still reflects the running PTY, but the server
      // no longer accepts its subscriber ID. Let shared input routing try the
      // attached surface (for example Peek) instead of reporting a lost send.
      || this.attachedConnectionGeneration === 0
      || this.snapshotReplay?.phase === 'parsing'
      || this.state.status === 'exited'
    ) return false;
    return wsClient.sendTerminalInput(this.actualTerminalId, this.surfaceId, data);
  }

  supportsEscapeInterrupt(): boolean {
    return !this.disposed && this.interruptInputPolicy === 'single-escape';
  }

  /** Sends input that came from an explicit user-facing control. */
  sendUserInput(data: string): boolean {
    const delivered = this.sendInput(data);
    if (delivered) this.notifyTerminalInput();
    return delivered;
  }

  /**
   * Writes text the way a paste would, not a keystroke run.
   *
   * xterm decides here whether the TUI has bracketed paste enabled and wraps the
   * payload accordingly. That matters for multi-line text: sent raw, every
   * newline reads as a separate submit and one message goes out in fragments.
   */
  pasteInput(data: string): boolean {
    if (
      this.disposed
      || this.snapshotReplay?.phase === 'parsing'
      || this.state.status === 'exited'
    ) return false;
    if (!this.terminal) return false;
    this.terminal.paste(data);
    return true;
  }

  /** Pastes data that came from an explicit user-facing control. */
  pasteUserInput(data: string): boolean {
    const delivered = this.pasteInput(data);
    if (delivered) this.notifyTerminalInput();
    return delivered;
  }

  /** Ask the server to close only a runtime created by this preview token. */
  releasePreviewRuntime(): void {
    if (this.disposed) return;
    wsClient.releasePreviewTerminal({
      terminalId: this.actualTerminalId,
      sessionId: this.options.sessionId,
      previewOwnerToken: this.surfaceId,
    });
    this.dispose();
  }

  disposeIfUnmounted(): void {
    if (this.mountedHost === null) this.dispose();
  }

  private hasClaudeJumpHint(): boolean {
    const terminal = this.terminal;
    if (
      !terminal || this.state.status !== 'running'
      || this.keyboardOwner !== 'input-bar' || this.options.launch?.providerId !== 'claude-code'
    ) return false;
    // Claude can scroll its own transcript while xterm is already at the bottom.
    const buffer = terminal.buffer.active;
    for (let row = terminal.rows - 1; row >= 0; row--) {
      const line = buffer.getLine(buffer.baseY + row);
      if (!line || !/Jump to bottom \(ctrl\+end\)\s*↓\s*$/i.test(line.translateToString(true))) continue;
      // The CLI draws the shortcut in a highlighted pill. Ignore plain transcript quotes.
      for (let column = line.length - 1; column >= 0; column--) {
        const cell = line.getCell(column);
        if (!cell?.getChars().trim()) continue;
        if (cell.isInverse() || !cell.isBgDefault()) return true;
        break;
      }
    }
    return false;
  }

  scrollToBottom(): void {
    if (this.hasClaudeJumpHint()) this.sendUserInput('\x1b[1;5F');
    this.scrollController?.scrollToBottom();
  }

  matchesTerminal(terminalId: string): boolean {
    return this.options.terminalId === terminalId || this.actualTerminalId === terminalId;
  }

  /**
   * Client-coordinate band covering the CLI's input box, or null when the
   * terminal is not mounted. A TUI frames its prompt with a border and a status
   * line around the cursor row, and parks the whole thing wherever the content
   * ends — so a drop target aimed at "the input area" has to follow the cursor
   * and span the rows around it.
   */
  getPromptBounds(): { top: number; bottom: number } | null {
    const terminal = this.terminal;
    const element = terminal?.element;
    if (!terminal || !element || terminal.rows <= 0) return null;

    const rect = element.getBoundingClientRect();
    if (rect.height <= 0) return null;

    const rowHeight = rect.height / terminal.rows;
    const cursorRow = Math.min(terminal.buffer.active.cursorY, terminal.rows - 1);
    const cursorTop = rect.top + cursorRow * rowHeight;
    return {
      top: Math.max(cursorTop - rowHeight * PROMPT_BOX_ROWS_ABOVE, rect.top),
      bottom: Math.min(
        cursorTop + rowHeight * (1 + PROMPT_BOX_ROWS_BELOW),
        rect.bottom,
      ),
    };
  }

  resetWebglTextureAtlas(): void {
    this.webglAddon?.clearTextureAtlas();
  }

  refreshTerminalViewport(): void {
    if (!this.terminal) return;
    // A paused RenderService swallows refresh() — it latches the request instead
    // of servicing it — so drive the render directly whenever that gate is up.
    if (forceRepaintThroughRenderPause(this.terminal)) return;
    this.terminal.refresh(0, Math.max(0, this.terminal.rows - 1));
  }

  private attachWebglRenderer(): void {
    if (!this.terminal || this.webglAddon || !this.webglCtor) return;
    if (this.webglDisabledAfterContextLoss || webglAttachFailedSinceRecovery) return;
    try {
      const webglAddon = new this.webglCtor();
      webglAddon.onContextLoss(() => {
        try {
          webglAddon.dispose();
        } catch {
          // already torn down
        }
        if (this.webglAddon === webglAddon) this.webglAddon = null;
        // Chromium reclaims terminal contexts under pressure; recreating
        // immediately can loop the loss and leave xterm blank. Stay on the DOM
        // renderer until the next wake/reveal boundary retries the attach.
        this.webglDisabledAfterContextLoss = true;

        // DOM and WebGL renderers can calculate slightly different cell
        // metrics. Wait until the DOM renderer owns the screen, then refit
        // the stable grid so panel bounds and PTY dimensions stay aligned.
        requestAnimationFrame(() => {
          if (this.disposed || !this.terminal) return;
          this.fitAndResize(false, true);
          try {
            this.terminal.refresh(0, Math.max(0, this.terminal.rows - 1));
          } catch {
            // The renderer may be torn down during the recovery frame.
          }
        });
      });
      this.terminal.loadAddon(webglAddon);
      this.webglAddon = webglAddon;
      // A newly attached WebGL canvas starts empty; repaint immediately so the
      // surface does not look frozen until the next output arrives.
      try {
        this.terminal.refresh(0, Math.max(0, this.terminal.rows - 1));
      } catch {
        // The surface may be mid-teardown.
      }
    } catch (error) {
      webglAttachFailedSinceRecovery = true;
      console.warn('[terminal] WebGL unavailable — using DOM renderer', error);
    }
  }

  /**
   * Wake/reveal recovery boundary: clear the context-loss and attach-failure
   * latches, retry the WebGL attach, and re-align the grid. Called for every
   * surface on window focus and visibility resume — the only points where
   * retrying WebGL is safe without looping a context-loss storm.
   */
  resumeRenderingAfterWake(): void {
    if (this.disposed) return;
    this.webglDisabledAfterContextLoss = false;
    webglAttachFailedSinceRecovery = false;
    if (!this.isMountedHostVisible()) return;
    this.attachWebglRenderer();
    this.requestStableFit(false);
  }

  /**
   * Reveal is a WebGL recovery boundary, matching orca's reveal repaint chain
   * (reattachWebglIfNeeded runs before the atlas reset). A context lost while
   * the surface sat hidden — Windows reclaims hidden canvases first — or a
   * transient attach failure otherwise strands the surface on the DOM
   * renderer until the next window-level focus cycle: the two renderers
   * compute subtly different cell metrics, so a revealed pane draws CJK
   * slightly misaligned and IME composition anchors against the wrong grid.
   * Users' reliable cure — unfocus the app, refocus, watch the pane visibly
   * realign — is the wake path running this exact attach. Do it on reveal so
   * the pane always comes back on the configured renderer.
   */
  private retryWebglAttachOnReveal(): void {
    if (this.disposed || !this.webglCtor || this.webglAddon) return;
    this.webglDisabledAfterContextLoss = false;
    webglAttachFailedSinceRecovery = false;
    this.attachWebglRenderer();
    this.requestStableFit(false);
  }

  close(): void {
    if (this.disposed) return;
    this.autoConnect = false;
    this.cancelSnapshotReplay();
    clearClientTerminalHandoff(this.options.terminalId);
    wsClient.closeTerminal(this.actualTerminalId);
    this.attachedConnectionGeneration = 0;
    this.updateState('exited', 'Terminal closed');
  }

  async restart(): Promise<boolean> {
    if (this.disposed) return false;
    this.autoConnect = true;
    this.snapshotReplayRecoveryAttempted = false;
    this.serverGeneration = null;
    this.lastSequence = 0;
    this.cancelSnapshotReplay();
    this.terminal?.reset();
    this.scrollController?.scrollToBottom();
    this.updateState('starting', 'Restarting terminal...');
    return this.ensureConnected();
  }

  /**
   * Tracks whether this surface's tab is the active one. LRU keeps up to
   * five inactive tabs mounted (visibility: hidden) rather than unmounting
   * them, so `mount`/`unmount` never fire on a tab switch — this is the
   * signal that actually starts/cancels the cold-park timer for that case.
   */
  setHostVisible(visible: boolean): void {
    if (this.disposed) return;
    if (!visible) {
      this.scheduleColdPark();
      return;
    }
    this.cancelColdPark();
    if (!this.terminal && this.mountedHost) void this.mount(this.mountedHost);
    requestAnimationFrame(() => {
      if (this.disposed || !this.isMountedHostVisible()) return;
      // A snapshot can finish parsing while its retained tab is hidden. Its
      // fit request deliberately cannot measure then, so reveal must retry it
      // even when WebGL stayed attached (retryWebglAttachOnReveal otherwise
      // returns early and never requests a fit).
      this.requestStableFit(false);
      this.retryWebglAttachOnReveal();
      recoverAllTerminalRenderers();
    });
  }

  activate(): void {
    if (this.disposed || !this.isMountedHostVisible()) return;
    requestAnimationFrame(() => {
      if (!this.isMountedHostVisible()) return;
      this.requestStableFit(true);
      if (this.keyboardOwner === 'xterm') this.terminal?.focus();
    });
  }

  dispose(options: { detach?: boolean } = {}): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelColdPark();
    this.gridReconcile?.cancel();
    this.gridReconcile = null;
    if (options.detach !== false && this.attachedConnectionGeneration > 0) {
      wsClient.detachTerminal(this.actualTerminalId, this.surfaceId);
    }
    this.unsubscribeMessages();
    this.unsubscribeSessionStore?.();
    this.unsubscribeSessionRestart?.();
    this.releaseRenderResources();
    if (surfaces.get(this.options.registryKey) === this) {
      surfaces.delete(this.options.registryKey);
    }
  }

  /**
   * Releases xterm/WebGL/DOM resources for a surface whose tab has been
   * hidden for COLD_PARK_DELAY_MS, without disposing the surface itself:
   * the server-side PTY detaches from this surface but keeps running,
   * `mountedHost` is left in place, and the surface stays registered.
   * `setHostVisible(true)` reinitializes and reattaches, replaying the
   * terminal_snapshot the server already holds for the still-live PTY.
   */
  private coldPark(): void {
    if (this.disposed || !this.terminal) return;
    if (this.attachedConnectionGeneration > 0) {
      wsClient.detachTerminal(this.actualTerminalId, this.surfaceId);
      this.attachedConnectionGeneration = 0;
    }
    // The PTY outlives the park, but this surface's measurements do not: the
    // grid it settles on next belongs to the next attach, not this one.
    this.gridReconcile?.cancel();
    this.gridReconcile = null;
    this.appliedGrid = null;
    this.releaseRenderResources();
  }

  private releaseRenderResources(): void {
    this.cancelSnapshotReplay();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.cancelPendingFit();
    this.cancelScheduledScrollSync();
    this.cancelScheduledSurfaceScrollStateSync();
    if (this.scrollRebuildSettleTimerId !== null) {
      window.clearTimeout(this.scrollRebuildSettleTimerId);
      this.scrollRebuildSettleTimerId = null;
    }
    this.inputDisposable?.dispose();
    this.inputDisposable = null;
    this.scrollDisposable?.dispose();
    this.scrollDisposable = null;
    this.scrollTrackingCleanup?.();
    this.scrollTrackingCleanup = null;
    this.unsubscribeScrollController?.();
    this.unsubscribeScrollController = null;
    this.scrollController?.dispose();
    this.scrollController = null;
    if (this.root && this.pasteListener) {
      this.root.removeEventListener('paste', this.pasteListener, true);
    }
    this.pasteListener = null;
    if (this.root && this.compositionEndListener) {
      this.root.removeEventListener('compositionend', this.compositionEndListener, true);
    }
    this.compositionEndListener = null;
    this.osc52Disposable?.dispose();
    this.osc52Disposable = null;
    this.suppressNextNativePaste = false;
    if (this.pasteSuppressionTimerId !== null) {
      window.clearTimeout(this.pasteSuppressionTimerId);
      this.pasteSuppressionTimerId = null;
    }
    if (this.terminal) discardForegroundRenderSettle(this.terminal);
    if (this.webglAddon) releaseXtermWebglContext(this.webglAddon);
    try {
      this.webglAddon?.dispose();
    } catch {
      // A lost WebGL context may already have torn the addon down.
    }
    this.webglAddon = null;
    this.fitAddon?.dispose?.();
    this.fitAddon = null;
    this.terminal?.dispose();
    this.terminal = null;
    this.xtermTextareaState = null;
    this.root?.remove();
    this.root = null;
  }

  private async initialize(): Promise<boolean> {
    if (this.terminal) return true;
    if (this.disposed) return false;
    if (this.initializePromise) return this.initializePromise;

    this.initializePromise = this.initializeTerminal()
      .then(() => Boolean(this.terminal && !this.disposed))
      .catch(() => false);
    try {
      return await this.initializePromise;
    } finally {
      this.initializePromise = null;
    }
  }

  private async initializeTerminal(): Promise<void> {
    try {
      const [
        { Terminal },
        { FitAddon },
        { WebglAddon },
        { Unicode11Addon },
        { WebLinksAddon },
        { SearchAddon },
        { SerializeAddon },
      ] = await Promise.all([
        shouldUseLinuxTerminalIme(navigator.userAgent, (
          window as Window & { electronAPI?: { platform?: string } }
        ).electronAPI?.platform)
          ? import('./vendor/xterm-linux-ime.mjs')
          : import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-webgl'),
        import('@xterm/addon-unicode11'),
        import('@xterm/addon-web-links'),
        import('@xterm/addon-search'),
        import('@xterm/addon-serialize'),
      ]);
      if (this.disposed) return;

      const root = document.createElement('div');
      root.className = 'tessera-terminal-surface h-full min-h-0 overflow-hidden';
      getParkingLot().appendChild(root);

      const { webLinkHandler, oscLinkHandler } = createTerminalExternalLinkHandlers();
      // No windowsPty hint: orca ships one for native Windows shells but
      // explicitly excludes WSL sessions even though its daemon also spawns
      // wsl.exe through ConPTY, and tessera's terminals are WSL sessions.
      // Applying it here regressed Korean IME input (composition drawn at
      // stale cursor positions) — if native cmd/powershell terminals need the
      // hint later, gate it on the shell kind from terminal_created.
      const terminal = new Terminal({
        cursorBlink: true,
        convertEol: true,
        allowProposedApi: true,
        minimumContrastRatio: 4.5,
        scrollback: 5_000,
        scrollbar: {
          showScrollbar: true,
          width: 7,
        },
        fontFamily: 'Menlo, Monaco, Consolas, "Liberation Mono", monospace',
        fontSize: this.fontSize,
        theme: this.theme,
        linkHandler: oscLinkHandler,
      }) as XtermLike;

      terminal.open(root);
      const fitAddon = new FitAddon() as FitAddonLike;
      terminal.loadAddon(fitAddon);
      terminal.loadAddon(new SearchAddon());
      terminal.loadAddon(new SerializeAddon());
      terminal.loadAddon(new Unicode11Addon());
      terminal.loadAddon(new WebLinksAddon(webLinkHandler));
      activateTesseraTerminalUnicodeProvider(terminal);
      attachTerminalMouseWheelMultiplier(terminal);
      // TUI copy (OpenCode, tmux) arrives as OSC 52; xterm does not handle the
      // sequence itself, so route it to the desktop clipboard here.
      this.osc52Disposable = installTerminalOsc52Handler(terminal);

      // Renderer choice. WebGL is the default outside Linux Wayland — the postinstall patch
      // (scripts/patch-xterm-webgl-atlas.mjs) fixes the addon's atlas-wipe
      // no-op and propagates wipes to every renderer sharing the atlas, which
      // were what garbled Windows/ANGLE. 'dom' stays available as an escape
      // hatch and as a diagnostic (a report that survives on the DOM renderer
      // is buffer corruption, not a renderer artifact):
      //   localStorage.setItem('tessera.terminal.renderer', 'dom')
      let rendererOverride: string | null = null;
      try {
        rendererOverride = window.localStorage.getItem('tessera.terminal.renderer');
      } catch {
        // storage unavailable (private mode) — keep the default renderer
      }

      const electronRuntime = (
        window as Window & {
          electronAPI?: Partial<ElectronTerminalClipboardApi> & { linuxWayland?: boolean };
        }
      ).electronAPI;
      const useDomRenderer = rendererOverride === 'dom'
        || (rendererOverride !== 'webgl' && electronRuntime?.linuxWayland === true);

      this.webglCtor =
        useDomRenderer ? null : (WebglAddon as new () => WebglAddonLike);
      this.attachWebglRenderer();

      this.root = root;
      this.terminal = terminal;
      this.fitAddon = fitAddon;
      this.applyKeyboardOwnership();
      const scrollController = new TerminalScrollController(terminal);
      this.scrollController = scrollController;
      this.unsubscribeScrollController = scrollController.subscribe(() => {
        this.syncScrollStateFromController();
      });
      this.scrollTrackingCleanup = this.attachScrollTracking(root, scrollController);
      const inputContext = {
        platform: detectTerminalClientPlatform(navigator.userAgent),
      } as const;
      const electronClipboard = electronRuntime;
      terminal.attachCustomKeyEventHandler((event) => {
        // App-level shortcuts must bubble to the window listener instead of
        // being cancelled by xterm or encoded into PTY input.
        if (isGlobalShortcutKeydown(event)) return false;

        // On a phone the visible input bar owns software and hardware keyboard input.
        // Returning false leaves xterm's parser and pointer/touch reporting enabled.
        if (this.keyboardOwner === 'input-bar') return false;

        if (
          event.type === 'keydown'
          && event.shiftKey
          && !event.metaKey
          && !event.ctrlKey
          && !event.altKey
        ) {
          if (event.key === 'PageUp') {
            scrollController.pinViewport();
            this.scheduleScrollIntentSync(scrollController, true);
          } else if (event.key === 'PageDown') {
            this.scheduleScrollIntentSync(scrollController, false);
          }
        }

        if (
          typeof electronClipboard?.writeTerminalClipboardText === 'function'
          && isTerminalCopyShortcut(
            event,
            inputContext.platform,
            terminal.hasSelection(),
          )
        ) {
          // Bare Ctrl+C remains SIGINT unless xterm has a selection. Copy the
          // selection explicitly so xterm cannot encode the chord as PTY input.
          event.preventDefault();
          event.stopPropagation();
          const selection = terminal.getSelection();
          if (selection) {
            void electronClipboard.writeTerminalClipboardText(selection).catch((error: unknown) => {
              this.reportClipboardCopyError(error);
            });
          }
          return false;
        }

        if (
          typeof electronClipboard?.readTerminalClipboard === 'function'
          && isTerminalPasteShortcut(event, inputContext.platform)
        ) {
          // xterm encodes bare Ctrl+V as \x16. Handle an explicit desktop paste
          // before xterm so terminal TUIs receive clipboard text, not a control key.
          event.preventDefault();
          event.stopPropagation();
          this.armNativePasteSuppression();
          this.notifyTerminalInput();
          this.enqueueClipboardPaste(() => (
            this.pasteDesktopClipboard(terminal, electronClipboard as ElectronTerminalClipboardApi)
          ));
          return false;
        }

        const action = resolveTerminalInputAction(event, inputContext);
        if (action === null) {
          if (event.type === 'keydown' && !event.isComposing && !isModifierOnlyKey(event.key)) {
            this.armTerminalInputOrigin();
          }
          return true;
        }

        event.preventDefault();
        event.stopPropagation();
        if (action.type === 'send-input') {
          this.notifyTerminalInput();
          this.sendInput(action.data);
        } else if (action.position === 'top') {
          scrollController.scrollToTop();
        } else {
          scrollController.scrollToBottom();
        }
        return false;
      });
      this.inputDisposable = terminal.onData((data) => {
        traceTerminalLatency('xterm-input', this.surfaceId, data.length);
        if (this.terminalInputOriginArmed) {
          this.terminalInputOriginArmed = false;
          this.notifyTerminalInput();
        }
        if (this.keyboardOwner === 'input-bar') {
          const sanitized = sanitizeXtermGeneratedData(data);
          if (sanitized.droppedMouseReports > 0) {
            console.warn('[terminal] Dropped malformed xterm mouse report', {
              terminalId: this.actualTerminalId,
              count: sanitized.droppedMouseReports,
            });
          }
          if (sanitized.data) this.sendInput(sanitized.data);
          return;
        }
        this.sendInput(data);
      });
      this.scrollDisposable = terminal.onScroll(() => {
        scrollController.notifyViewportChanged();
        this.scheduleSurfaceScrollStateSync();
      });
      this.syncScrollStateFromController();
      this.pasteListener = (event) => {
        if (this.keyboardOwner === 'input-bar') {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (this.consumeNativePasteSuppression(event)) return;
        if (event.clipboardData?.getData('text/plain')) {
          this.armTerminalInputOrigin();
          return;
        }
        const imageFile = Array.from(event.clipboardData?.items ?? [])
          .find((item) => item.kind === 'file' && item.type.startsWith('image/'))
          ?.getAsFile();
        if (!imageFile) return;

        event.preventDefault();
        event.stopPropagation();
        this.notifyTerminalInput();
        this.enqueueClipboardPaste(() => this.pasteBrowserClipboardImage(terminal, imageFile));
      };
      root.addEventListener('paste', this.pasteListener, true);
      this.compositionEndListener = (event) => {
        if (this.keyboardOwner === 'xterm' && event.data) this.notifyTerminalInput();
      };
      root.addEventListener('compositionend', this.compositionEndListener, true);
    } catch (error) {
      this.updateState(
        'error',
        error instanceof Error ? error.message : 'Terminal failed to load.',
      );
      throw error;
    }
  }

  private async pasteDesktopClipboard(
    terminal: XtermLike,
    electronClipboard: ElectronTerminalClipboardApi,
  ): Promise<void> {
    const payload = await electronClipboard.readTerminalClipboard();
    if (this.disposed || this.terminal !== terminal) return;
    await pasteTerminalClipboard(payload, {
      paste: (data) => {
        if (!this.disposed && this.terminal === terminal) terminal.paste(data);
      },
      uploadImage: uploadTerminalClipboardImage,
    });
  }

  private async pasteBrowserClipboardImage(terminal: XtermLike, file: File): Promise<void> {
    const uploadedPath = await uploadTerminalClipboardFile(file);
    if (!this.disposed && this.terminal === terminal) terminal.paste(uploadedPath);
  }

  private enqueueClipboardPaste(operation: () => Promise<void>): void {
    this.clipboardPasteQueue = this.clipboardPasteQueue
      .then(async () => {
        if (!this.disposed) await operation();
      })
      .catch((error: unknown) => {
        this.reportClipboardPasteError(error);
      });
  }

  private notifyTerminalInput(): void {
    this.onInput?.();
  }

  private applyKeyboardOwnership(): void {
    const textarea = this.terminal?.textarea;
    if (!textarea) return;

    if (!this.xtermTextareaState) {
      this.xtermTextareaState = {
        readOnly: textarea.readOnly,
        tabIndex: textarea.tabIndex,
        inputMode: textarea.getAttribute('inputmode'),
        inert: textarea.inert,
      };
    }

    if (this.keyboardOwner === 'input-bar') {
      if (textarea.ownerDocument.activeElement === textarea) textarea.blur();
      textarea.readOnly = true;
      textarea.tabIndex = -1;
      textarea.setAttribute('inputmode', 'none');
      textarea.inert = true;
      return;
    }

    const baseline = this.xtermTextareaState;
    textarea.readOnly = baseline.readOnly;
    textarea.tabIndex = baseline.tabIndex;
    textarea.inert = baseline.inert;
    if (baseline.inputMode === null) textarea.removeAttribute('inputmode');
    else textarea.setAttribute('inputmode', baseline.inputMode);
  }

  private armNativePasteSuppression(): void {
    // Chromium may dispatch a paste event after the keydown. The Electron IPC
    // path already owns this gesture, so suppress that one follow-up event.
    this.suppressNextNativePaste = true;
    if (this.pasteSuppressionTimerId !== null) {
      window.clearTimeout(this.pasteSuppressionTimerId);
    }
    this.pasteSuppressionTimerId = window.setTimeout(() => {
      this.pasteSuppressionTimerId = null;
      this.suppressNextNativePaste = false;
    }, 0);
  }

  private consumeNativePasteSuppression(event: ClipboardEvent): boolean {
    if (!this.suppressNextNativePaste) return false;
    this.suppressNextNativePaste = false;
    if (this.pasteSuppressionTimerId !== null) {
      window.clearTimeout(this.pasteSuppressionTimerId);
      this.pasteSuppressionTimerId = null;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  private armTerminalInputOrigin(): void {
    this.terminalInputOriginArmed = true;
    const epoch = ++this.terminalInputOriginEpoch;
    queueMicrotask(() => {
      if (this.terminalInputOriginEpoch === epoch) {
        this.terminalInputOriginArmed = false;
      }
    });
  }

  private reportClipboardPasteError(error: unknown): void {
    if (this.disposed) return;
    const message = error instanceof Error ? error.message : 'Failed to paste clipboard.';
    console.warn('[terminal] Clipboard paste failed', error);
    useNotificationStore.getState().showToast(message, 'error');
  }

  private reportClipboardCopyError(error: unknown): void {
    if (this.disposed) return;
    const message = error instanceof Error ? error.message : 'Failed to copy terminal selection.';
    console.warn('[terminal] Clipboard copy failed', error);
    useNotificationStore.getState().showToast(message, 'error');
  }

  private handleServerMessage(message: ServerTransportMessage): void {
    if (this.disposed || !('terminalId' in message)) return;

    // No PTY exists yet — the agent is being held until the worktree finishes
    // its blocking preparation — so the surface says so where the terminal
    // would otherwise sit blank. `terminal_started` replaces this.
    if (message.type === 'terminal_awaiting_preparation' && message.surfaceId === this.surfaceId) {
      this.updateState('starting', 'Waiting for preparation to finish before starting the agent...');
      return;
    }

    if (message.terminalId === this.actualTerminalId && message.type === 'terminal_prefill_written') {
      this.finishPendingLaunch('started');
      return;
    }

    if (message.terminalId === this.actualTerminalId && message.type === 'terminal_prefill_cancelled') {
      this.finishPendingLaunch('error', message.message);
      return;
    }

    if (message.type === 'terminal_error') {
      const surfaceMatches = message.surfaceId
        ? message.surfaceId === this.surfaceId
        : message.terminalId === this.actualTerminalId;
      if (!surfaceMatches) return;
      this.autoConnect = false;
      this.attachedConnectionGeneration = 0;
      this.cancelSnapshotReplay();
      clearClientTerminalHandoff(this.options.terminalId);
      this.updateState('error', message.message);
      this.finishPendingLaunch('error', message.message);
      return;
    }

    if (!('surfaceId' in message) || message.surfaceId !== this.surfaceId) return;

    if (message.type === 'terminal_video') {
      this.state = { ...this.state, video: { path: message.path, sessionId: message.sessionId } };
      this.notifyListeners();
      return;
    }

    if (message.type === 'terminal_started') {
      this.actualTerminalId = message.terminalId;
      this.interruptInputPolicy = message.interruptInputPolicy ?? 'none';
      if (this.serverGeneration !== message.generation) {
        this.cancelSnapshotReplay();
        this.serverGeneration = message.generation;
        this.lastSequence = 0;
      }
      if (message.appearance) this.applyServerAppearance(message.appearance);
      this.updateState('running', `${message.shell} - ${message.cwd}`);
      const requested = this.requestedTheme;
      if (
        requested
        && message.appearance
        && (
          requested.mode !== message.appearance.mode
          || requested.theme.foreground !== message.appearance.foreground
          || requested.theme.background !== message.appearance.background
        )
      ) {
        wsClient.setTerminalAppearance(
          this.actualTerminalId,
          this.surfaceId,
          this.toAppearance(requested.theme, requested.mode),
        );
      }
      this.startGridReconcile();
      return;
    }

    if (message.type === 'terminal_grid') {
      this.appliedGrid = {
        cols: message.cols,
        rows: message.rows,
        accepted: message.accepted,
      };
      return;
    }

    if (message.type === 'terminal_appearance') {
      if (message.restartIntent) this.themeRestartLaunchIntent = message.restartIntent;
      this.applyServerAppearance(message.appearance);
      const hasSafeRestartRecipe = Boolean(this.options.launch || this.themeRestartLaunchIntent);
      this.setThemeRestartState(
        message.restartRequired,
        message.restartAllowed && hasSafeRestartRecipe,
      );
      if (!message.restartRequired) this.requestedTheme = null;
      return;
    }

    if (message.type === 'terminal_snapshot') {
      if (
        this.serverGeneration !== null
        && message.generation !== this.serverGeneration
      ) return;
      this.serverGeneration = message.generation;
      this.lastSequence = message.seq;
      const replayEpoch = ++this.replayEpoch;
      this.clearSnapshotReplayWatchdog();
      this.snapshotReplay = { epoch: replayEpoch, phase: 'parsing', watchdogTimerId: null };
      const restorePoint = this.scrollController?.captureRestorePoint();
      // Recovery after a replay is unconditional (see onParsed below), but the
      // detector still consumes the chunk to keep its cross-chunk scan state.
      this.backgroundSgrDetector.consume(message.data);
      this.terminal?.reset();
      // The snapshot serializes wrapped rows with cursor-motion sequences that
      // only reproduce the original line layout at the grid width they were
      // serialized on. Replaying at a different width plants misplaced
      // fragments permanently into the scrollback, so match the snapshot's
      // grid first and refit to the real pane size after the replay.
      const snapshotResized =
        this.terminal
        && Number.isInteger(message.cols) && Number.isInteger(message.rows)
        && message.cols >= 2 && message.rows >= 1
        && (this.terminal.cols !== message.cols || this.terminal.rows !== message.rows);
      if (snapshotResized) this.terminal?.resize(message.cols, message.rows);
      if (!this.terminal) {
        this.cancelSnapshotReplay();
        return;
      }
      const replayData = buildTerminalSnapshotReplay(message);
      const replayTerminal = this.terminal;
      const finishParsing = (): void => {
        if (
          this.replayEpoch !== replayEpoch
          || this.serverGeneration !== message.generation
          || this.snapshotReplay?.epoch !== replayEpoch
          || this.snapshotReplay.phase !== 'parsing'
        ) return;
        this.clearSnapshotReplayWatchdog();
        this.snapshotReplay = { epoch: replayEpoch, phase: 'fitting' };
        this.snapshotReplayRecoveryAttempted = false;
        if (restorePoint) this.scrollController?.restore(restorePoint);
        this.scheduleScrollRebuildSettle();
        this.scheduleSurfaceScrollStateSync();
        // Unconditional, not SGR-gated: a replay rasterizes CJK glyphs into
        // whatever renderer state preceded the reveal, and that state stays
        // subtly wrong until an atlas recovery re-rasterizes it.
        this.requestStableFit(false);
        this.retryWebglAttachOnReveal();
        this.recoverRendererPresentation();
      };
      const replayWriteAccepted = writeForegroundTerminalChunk(replayTerminal, replayData, {
        forceViewportRefresh: true,
        // A snapshot replay rewrites the whole grid; always follow up on the
        // settled frame in case the immediate repaint raced layout.
        followupViewportRefresh: true,
        shouldRefreshViewportSynchronously: () => !this.webglAddon,
        onParsed: finishParsing,
        onWriteFailure: () => {
          if (
            this.replayEpoch === replayEpoch
            && this.serverGeneration === message.generation
          ) {
            this.cancelSnapshotReplay();
          }
        },
      });
      if (replayWriteAccepted) {
        // A zero-byte FIFO fence covers the narrow case where xterm accepts and
        // parses the snapshot but loses that write's completion callback. If
        // the whole WriteBuffer is wedged, the watchdog below cold-remounts the
        // renderer while leaving the PTY alive.
        writeForegroundTerminalChunk(replayTerminal, '', { onParsed: finishParsing });
        this.armSnapshotReplayWatchdog(replayEpoch);
      }
      return;
    }

    if (message.type === 'terminal_output') {
      if (message.generation !== this.serverGeneration || message.seq <= this.lastSequence) return;
      this.lastSequence = message.seq;
      // xterm serializes writes. A frame received during snapshot parsing is
      // naturally queued after the snapshot, without a second buffer that can
      // strand visible output behind a missed fit.
      this.applyTerminalOutput(message.data);
      return;
    }

    if (message.type === 'terminal_exit') {
      if (message.generation !== this.serverGeneration) return;
      this.attachedConnectionGeneration = 0;
      if (this.themeRestartPending) {
        this.themeRestartPending = false;
        if (this.themeRestartLaunchIntent) {
          setPendingTerminalLaunch(this.options.terminalId, {
            intent: this.themeRestartLaunchIntent,
            locksSourceSession: true,
          });
        }
        this.serverGeneration = null;
        this.lastSequence = 0;
        this.cancelSnapshotReplay();
        this.terminal?.reset();
        this.scrollController?.scrollToBottom();
        void this.ensureConnected();
        return;
      }
      this.autoConnect = false;
      this.cancelSnapshotReplay();
      clearClientTerminalHandoff(this.options.terminalId);
      this.updateState('exited', `Terminal exited with code ${message.exitCode}`);
      this.finishPendingLaunch('error', `Terminal exited with code ${message.exitCode}`);
    }
  }

  private applyTerminalOutput(data: string): void {
    const diagnosticStart = PTY_LATENCY_ENABLED ? performance.now() : 0;
    traceTerminalLatency('output-received', this.surfaceId, data.length);
    const restorePoint = this.scrollController?.captureRestorePoint();
    const shouldRecoverRenderer = this.backgroundSgrDetector.consume(data);
    if (!this.terminal) return;
    writeForegroundTerminalChunk(this.terminal, data, {
      forceViewportRefresh: true,
      shouldRefreshViewportSynchronously: () => !this.webglAddon,
      onParsed: () => {
        if (PTY_LATENCY_ENABLED) traceTerminalLatency('output-parsed', this.surfaceId, data.length, performance.now() - diagnosticStart);
        if (restorePoint) this.scrollController?.restore(restorePoint);
        this.scheduleScrollRebuildSettle();
        this.scheduleSurfaceScrollStateSync();
        if (shouldRecoverRenderer) this.recoverRendererPresentation();
      },
    });
  }

  private cancelSnapshotReplay(): void {
    this.clearSnapshotReplayWatchdog();
    this.replayEpoch += 1;
    this.snapshotReplay = null;
  }

  private finishSnapshotReplay(replayEpoch: number): void {
    if (
      this.replayEpoch !== replayEpoch
      || this.snapshotReplay?.epoch !== replayEpoch
      || this.snapshotReplay.phase !== 'fitting'
    ) return;
    this.snapshotReplay = null;

    const terminal = this.terminal;
    if (!terminal) return;
    // Live output may already be queued behind the snapshot. Put focus
    // reporting behind a FIFO fence so mode changes in those writes are parsed
    // before modes.sendFocusMode is read.
    writeForegroundTerminalChunk(terminal, '', {
      onParsed: () => {
        const activeElement = document.activeElement;
        if (
          this.terminal === terminal
          && terminal.modes.sendFocusMode
          && activeElement
          && terminal.element?.contains(activeElement)
        ) {
          wsClient.sendTerminalInput(this.actualTerminalId, this.surfaceId, '\x1b[I');
        }
      },
    });
  }

  private clearSnapshotReplayWatchdog(): void {
    const replay = this.snapshotReplay;
    if (replay?.phase !== 'parsing' || replay.watchdogTimerId === null) return;
    window.clearTimeout(replay.watchdogTimerId);
    replay.watchdogTimerId = null;
  }

  private armSnapshotReplayWatchdog(replayEpoch: number): void {
    const replay = this.snapshotReplay;
    if (replay?.phase !== 'parsing' || replay.epoch !== replayEpoch) return;
    this.clearSnapshotReplayWatchdog();
    replay.watchdogTimerId = window.setTimeout(() => {
      if (
        this.snapshotReplay?.phase !== 'parsing'
        || this.snapshotReplay.epoch !== replayEpoch
      ) return;
      this.recoverStalledSnapshotReplay(replayEpoch);
    }, SNAPSHOT_REPLAY_STALL_TIMEOUT_MS);
  }

  private recoverStalledSnapshotReplay(replayEpoch: number): void {
    if (
      this.snapshotReplay?.phase !== 'parsing'
      || this.snapshotReplay.epoch !== replayEpoch
    ) return;
    const host = this.mountedHost;
    const wasVisible = this.isMountedHostVisible();
    if (this.snapshotReplayRecoveryAttempted) {
      this.autoConnect = false;
      this.coldPark();
      this.updateState('error', 'Terminal renderer stalled while restoring. Restart to retry.');
      return;
    }
    this.snapshotReplayRecoveryAttempted = true;
    this.coldPark();
    if (!host || !wasVisible || this.disposed) return;
    void this.mount(host).then(() => {
      if (this.disposed) return;
      void this.ensureConnected().then((connected) => {
        if (connected && this.isMountedHostVisible()) this.activate();
      });
    });
  }

  private recoverRendererPresentation(): void {
    // A synchronous repaint repairs stale cells immediately. The shared atlas
    // reset waits for output/resize activity to settle so it cannot flicker.
    try {
      this.refreshTerminalViewport();
    } finally {
      sharedTerminalRenderRecovery.request();
    }
  }

  private finishPendingLaunch(status: 'started' | 'error', message?: string): void {
    const pendingLaunch = this.pendingLaunch;
    if (!pendingLaunch) return;
    this.pendingLaunch = null;
    if (status === 'error' && !pendingLaunch.locksSourceSession) {
      clearClientTerminalHandoff(this.options.terminalId);
    }
    if (!pendingLaunch.sourceSessionId || !pendingLaunch.intent) return;
    dispatchTerminalLaunchResult({
      terminalId: this.options.terminalId,
      sourceSessionId: pendingLaunch.sourceSessionId,
      commandInput: pendingLaunch.intent.commandInput,
      status,
      ...(message ? { message } : {}),
    });
  }

  private attachScrollTracking(
    root: HTMLElement,
    controller: TerminalScrollController,
  ): () => void {
    let pointerScrollActive = false;
    let touchScrollActive = false;
    let previousTouchY: number | null = null;
    const isScrollbarTarget = (target: EventTarget | null): boolean => (
      target instanceof Element
      && target.closest('.xterm-viewport, .xterm-scrollbar, .xterm-slider') !== null
    );
    const onWheel = (event: WheelEvent) => {
      // A mouse-reporting TUI (Claude Code select prompts, ...) owns this
      // wheel: xterm sends it to the PTY as mouse reports and never moves
      // the viewport. Pinning here would silently break follow-output.
      if (isTerminalTuiOwnedWheelEvent(event, this.terminal?.element)) return;
      if (event.deltaY < 0) controller.pinViewport();
      this.scheduleScrollIntentSync(controller, event.deltaY < 0);
    };
    const onPointerDown = (event: PointerEvent) => {
      pointerScrollActive = isScrollbarTarget(event.target);
    };
    const onPointerDone = () => {
      if (!pointerScrollActive) return;
      pointerScrollActive = false;
      controller.syncFromViewport();
    };
    const onTouchStart = (event: TouchEvent) => {
      touchScrollActive = true;
      previousTouchY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const currentY = event.touches[0]?.clientY;
      if (
        touchScrollActive
        && previousTouchY !== null
        && currentY !== undefined
        && currentY > previousTouchY
      ) {
        // A downward finger drag means the reader is moving into history.
        // Claim that intent before xterm applies the viewport change so a PTY
        // chunk queued behind this event cannot restore stale follow-output.
        controller.pinViewport();
      }
      previousTouchY = currentY ?? previousTouchY;
    };
    const onTouchDone = () => {
      if (!touchScrollActive) return;
      touchScrollActive = false;
      previousTouchY = null;
      controller.syncFromViewport();
    };
    const onScroll = () => {
      controller.notifyViewportChanged();
      if (pointerScrollActive || touchScrollActive) controller.syncFromViewport();
    };

    root.addEventListener('wheel', onWheel, { capture: true, passive: true });
    root.addEventListener('pointerdown', onPointerDown, true);
    root.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    root.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
    root.addEventListener('scroll', onScroll, true);
    window.addEventListener('pointerup', onPointerDone, true);
    window.addEventListener('pointercancel', onPointerDone, true);
    window.addEventListener('touchend', onTouchDone, true);
    window.addEventListener('touchcancel', onTouchDone, true);
    return () => {
      root.removeEventListener('wheel', onWheel, true);
      root.removeEventListener('pointerdown', onPointerDown, true);
      root.removeEventListener('touchstart', onTouchStart, true);
      root.removeEventListener('touchmove', onTouchMove, true);
      root.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('pointerup', onPointerDone, true);
      window.removeEventListener('pointercancel', onPointerDone, true);
      window.removeEventListener('touchend', onTouchDone, true);
      window.removeEventListener('touchcancel', onTouchDone, true);
    };
  }

  private scheduleScrollIntentSync(
    controller: TerminalScrollController,
    preservePinnedAtBottom: boolean,
  ): void {
    scheduleTerminalScrollIntentSync(
      controller,
      this.scrollSyncSettler,
      preservePinnedAtBottom,
      () => !this.disposed && this.scrollController === controller,
    );
  }

  private cancelScheduledScrollSync(): void {
    this.scrollSyncSettler.cancel();
  }

  private requestStableFit(claim: boolean): void {
    this.pendingFitClaim ||= claim;
    if (this.pendingFitFrameId !== null || !this.isMountedHostVisible()) return;

    let previous = this.getProposedDimensions();
    let frameCount = 0;
    const waitForStableGrid = () => {
      this.pendingFitFrameId = requestAnimationFrame(() => {
        this.pendingFitFrameId = null;
        if (!this.isMountedHostVisible() || !this.terminal) {
          this.pendingFitClaim = false;
          return;
        }

        const next = this.getProposedDimensions();
        frameCount += 1;
        const matchesTerminal = next
          && next.cols === this.terminal.cols
          && next.rows === this.terminal.rows;
        const dimensionsStable = next
          && previous
          && next.cols === previous.cols
          && next.rows === previous.rows;
        if (!next || matchesTerminal || dimensionsStable || frameCount >= 8) {
          const pendingClaim = this.pendingFitClaim;
          this.pendingFitClaim = false;
          this.fitAndResize(pendingClaim, !matchesTerminal);
          return;
        }

        previous = next;
        waitForStableGrid();
      });
    };
    waitForStableGrid();
  }

  private scheduleColdPark(): void {
    if (this.coldParkTimerId !== null || this.disposed) return;
    this.coldParkTimerId = window.setTimeout(() => {
      this.coldParkTimerId = null;
      this.coldPark();
    }, COLD_PARK_DELAY_MS);
  }

  private cancelColdPark(): void {
    if (this.coldParkTimerId === null) return;
    window.clearTimeout(this.coldParkTimerId);
    this.coldParkTimerId = null;
  }

  private cancelPendingFit(): void {
    if (this.pendingFitFrameId !== null) cancelAnimationFrame(this.pendingFitFrameId);
    this.pendingFitFrameId = null;
    this.pendingFitClaim = false;
    if (this.resizeSettleTimerId !== null) window.clearTimeout(this.resizeSettleTimerId);
    this.resizeSettleTimerId = null;
  }

  private fitAndResize(claim: boolean, shouldFit = true): void {
    if (!this.isMountedHostVisible() || !this.fitAddon || !this.terminal) return;
    const replayFitEpoch = this.snapshotReplay?.phase === 'fitting'
      ? this.snapshotReplay.epoch
      : null;
    // A ResizeObserver/activation fit can race snapshot parsing. Preserve the
    // exact source grid until the replay write callback establishes a barrier.
    if (this.snapshotReplay?.phase === 'parsing') {
      // Activation may reach this barrier after requestStableFit consumed its
      // pending claim. Carry it into the post-parse fit so a hidden surface
      // cannot keep ownership of the PTY's old, smaller viewport.
      this.pendingFitClaim ||= claim;
      return;
    }
    let didFit = false;
    let fitCompleted = !shouldFit;
    let restorePoint: TerminalScrollRestorePoint | null = null;
    try {
      if (shouldFit) {
        restorePoint = this.scrollController?.captureRestorePoint() ?? null;
        this.fitAddon.fit();
        didFit = true;
        fitCompleted = true;
      }
      const dimensions = this.getDimensions();
      if (dimensions && this.attachedConnectionGeneration > 0) {
        wsClient.resizeTerminal(
          this.actualTerminalId,
          this.surfaceId,
          dimensions.cols,
          dimensions.rows,
          claim,
          replayFitEpoch !== null,
        );
      }
    } catch {
      // A zero-sized panel can briefly make FitAddon unable to calculate cells.
      // Do not strand a parsed snapshot behind the replay barrier: repaint at
      // its exact source grid now and let the next ResizeObserver fit retry.
      if (replayFitEpoch !== null) {
        if (this.attachedConnectionGeneration > 0) {
          wsClient.resizeTerminal(
            this.actualTerminalId,
            this.surfaceId,
            this.terminal.cols,
            this.terminal.rows,
            claim,
            true,
          );
        }
        fitCompleted = true;
      }
    } finally {
      if (restorePoint) this.scrollController?.restoreAfterLayout(restorePoint);
      // Reflow plus the ConPTY resize repaint can strand the viewport in a
      // blank region: the reflow scroll bumps the controller revision, which
      // silently invalidates the queued restore. When the user was following
      // the bottom before the resize, the bottom is an invariant, not a
      // position — re-assert it once layout settles.
      if (restorePoint?.intent === 'follow-output') {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (this.disposed || !this.scrollController) return;
            this.scrollController.scrollToBottom();
          });
        });
      }
      this.scheduleSurfaceScrollStateSync();
      // WebGL can finish a rapid resize with the correct xterm buffer but an
      // empty presentation model. Force the same full repaint and quiet atlas
      // recovery Orca uses for stale terminal presentation.
      if (didFit) this.recoverRendererPresentation();
      if (replayFitEpoch !== null && fitCompleted) {
        this.finishSnapshotReplay(replayFitEpoch);
      }
    }
  }

  private isMountedHostVisible(): boolean {
    if (!this.mountedHost?.isConnected) return false;
    if (this.mountedHost.closest('[aria-hidden="true"]')) return false;
    const rect = this.mountedHost.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * Resolve the grid to spawn or attach at, once layout has stopped moving.
   *
   * Never hangs: the settle loop always calls back — including for a surface
   * disposed mid-wait — and a pane that cannot be measured at all resolves
   * immediately with whatever dimensions are already known.
   */
  private settleStartupGrid(): Promise<TerminalGridDimensions | undefined> {
    if (this.startupGridPromise) return this.startupGridPromise;
    if (!hasFrameClock() || !this.isMountedHostVisible()) {
      return Promise.resolve(this.getDimensions());
    }
    const promise = new Promise<TerminalGridDimensions | undefined>((resolve) => {
      waitForStableStartupGrid({
        isAlive: () => !this.disposed,
        measure: () => this.measureProposedGrid(),
        onSettled: (grid) => {
          this.startupGridPromise = null;
          resolve(grid ?? this.getDimensions());
        },
        requestFrame: (callback) => requestAnimationFrame(callback),
        cancelFrame: (handle) => cancelAnimationFrame(handle),
      });
    });
    this.startupGridPromise = promise;
    return promise;
  }

  /**
   * The grid the container currently wants, or null while it cannot be read.
   *
   * Blind only while the snapshot is *parsing*, matching `fitAndResize`: the
   * replay holds xterm at the source grid until the write barrier lands, and a
   * measurement taken then would describe the grid the snapshot came from.
   *
   * Not blind during the `fitting` phase that follows, deliberately. That phase
   * ends when a fit completes, and the fit it waits on is a plain
   * `requestStableFit` that silently returns early whenever a chain is already
   * in flight. If that one request is lost, the replay never finishes and xterm
   * stays on the snapshot's grid — so this is exactly the state the reconcile
   * has to be able to see and act on.
   */
  private measureProposedGrid(): TerminalGridDimensions | null {
    if (this.snapshotReplay?.phase === 'parsing' || !this.isMountedHostVisible()) return null;
    const proposed = this.getProposedDimensions();
    if (!proposed || proposed.cols <= 2 || proposed.rows <= 1) return null;
    return proposed;
  }

  /**
   * Drive this surface's grid and the PTY's to the same value, and verify it.
   *
   * Runs on every attach rather than only on a detected mismatch: from
   * `terminal_started` alone the surface cannot tell whether the runtime it
   * joined was spawned at a sane grid, and the snapshot it is about to replay
   * was serialized at whatever that grid was.
   */
  private startGridReconcile(): void {
    // Both loops are frame-driven, and terminal_started can land in a context
    // that has no frame clock at all. There is nothing to reconcile across then.
    if (!hasFrameClock()) return;
    this.gridReconcile?.cancel();
    // A stale echo describes the previous attachment's PTY, not this one's.
    this.appliedGrid = null;
    this.gridReconcile = reconcileTerminalGrid({
      initialGrid: this.lastRequestedGrid ?? { cols: 0, rows: 0 },
      isAlive: () => !this.disposed && this.attachedConnectionGeneration > 0,
      isAuthoritative: () => (
        this.isMountedHostVisible() && this.snapshotReplay?.phase !== 'parsing'
      ),
      measure: () => this.measureProposedGrid(),
      getRendererGrid: () => (
        this.terminal ? { cols: this.terminal.cols, rows: this.terminal.rows } : null
      ),
      // fitAndResize is the one place that resizes xterm and forwards the result
      // together. Sending behind its back would let the reconcile correct the
      // PTY while xterm stayed stale — the same split-grid state it exists to
      // prevent, just mirrored.
      forward: () => this.fitAndResize(false, true),
      getAppliedGrid: () => this.appliedGrid,
      requestFrame: (callback) => requestAnimationFrame(callback),
      cancelFrame: (handle) => cancelAnimationFrame(handle),
      onSettled: () => {
        this.gridReconcile = null;
      },
    });
  }

  private getDimensions(): { cols: number; rows: number } | undefined {
    const proposed = this.fitAddon?.proposeDimensions();
    // FitAddon clamps to 2x1 when measuring the 1px parking lot; sending that
    // to the server would create the PTY and its headless model at a 2-column
    // grid and permanently wrap early output into 1-2 character fragments.
    if (proposed && proposed.cols > 2 && proposed.rows > 1) return proposed;
    return this.terminal ? { cols: this.terminal.cols, rows: this.terminal.rows } : undefined;
  }

  private getProposedDimensions(): { cols: number; rows: number } | undefined {
    try {
      return this.fitAddon?.proposeDimensions();
    } catch {
      return undefined;
    }
  }

  private updateState(status: TerminalSurfaceStatus, subtitle: string): void {
    if (this.state.status === status && this.state.subtitle === subtitle) return;
    this.state = { ...this.state, status, subtitle };
    this.syncScrollStateFromController();
    this.notifyListeners();
  }

  private toAppearance(
    theme: TesseraTerminalTheme,
    mode: TerminalColorSchemeMode,
  ): TerminalAppearance {
    return {
      mode,
      foreground: theme.foreground,
      background: theme.background,
    };
  }

  private applyServerAppearance(appearance: TerminalAppearance): void {
    const requested = this.requestedTheme?.mode === appearance.mode
      && this.requestedTheme.theme.foreground === appearance.foreground
      && this.requestedTheme.theme.background === appearance.background
      ? this.requestedTheme.theme
      : null;
    const matchingPreset = getTerminalThemePresets(appearance.mode).find(({ theme }) => (
      theme.foreground === appearance.foreground
      && theme.background === appearance.background
    ));
    this.applyTheme(
      requested ?? matchingPreset?.theme ?? getTerminalTheme(appearance.mode === 'dark'),
      appearance.mode,
    );
  }

  private applyTheme(theme: TesseraTerminalTheme, mode: TerminalColorSchemeMode): void {
    this.theme = { ...theme };
    this.appearanceMode = mode;
    if (this.terminal) this.terminal.options.theme = this.theme;
    if (this.state.appearanceMode !== mode) {
      this.state = { ...this.state, appearanceMode: mode };
      this.notifyListeners();
    }
  }

  private setThemeRestartRequired(themeRestartRequired: boolean): void {
    this.setThemeRestartState(themeRestartRequired, false);
  }

  private setThemeRestartState(themeRestartRequired: boolean, themeRestartAllowed: boolean): void {
    if (
      this.state.themeRestartRequired === themeRestartRequired
      && this.state.themeRestartAllowed === themeRestartAllowed
    ) return;
    this.state = { ...this.state, themeRestartRequired, themeRestartAllowed };
    this.notifyListeners();
  }

  private syncScrollStateFromController(): void {
    const isAtBottom = (this.scrollController?.getSnapshot().isAtBottom ?? true) && !this.hasClaudeJumpHint();
    if (this.state.isAtBottom === isAtBottom) return;
    this.state = { ...this.state, isAtBottom };
    this.notifyListeners();
  }

  private scheduleSurfaceScrollStateSync(): void {
    if (this.pendingScrollStateFrameId !== null || this.disposed) return;
    this.pendingScrollStateFrameId = requestAnimationFrame(() => {
      this.pendingScrollStateFrameId = null;
      if (!this.disposed) this.syncScrollStateFromController();
    });
  }

  private scheduleScrollRebuildSettle(): void {
    if (this.scrollRebuildSettleTimerId !== null) {
      window.clearTimeout(this.scrollRebuildSettleTimerId);
    }
    this.scrollRebuildSettleTimerId = window.setTimeout(() => {
      this.scrollRebuildSettleTimerId = null;
      this.scrollController?.finishBufferRebuild();
    }, TERMINAL_RESIZE_SETTLE_DELAY_MS);
  }

  private cancelScheduledSurfaceScrollStateSync(): void {
    if (this.pendingScrollStateFrameId !== null) {
      cancelAnimationFrame(this.pendingScrollStateFrameId);
    }
    this.pendingScrollStateFrameId = null;
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) listener();
  }
}

export function getTerminalSurface(options: TerminalSurfaceOptions): TerminalSurface {
  installTerminalWakeRecovery();
  const existing = surfaces.get(options.registryKey);
  if (existing) return existing;
  const surface = new TerminalSurface(options);
  surfaces.set(options.registryKey, surface);
  return surface;
}

export function closeAndDisposeTerminalSurface(surface: TerminalSurface): void {
  surface.close();
  surface.dispose({ detach: false });
}

/** Send through an already-attached surface, preferring the visible/running one. */
export function sendInputToTerminal(terminalId: string, data: string): boolean {
  const candidates = [...surfaces.values()].filter((surface) => surface.matchesTerminal(terminalId));
  for (const surface of candidates) {
    if (surface.getSnapshot().status === 'running' && surface.sendInput(data)) return true;
  }
  return candidates.some((surface) => surface.sendInput(data));
}

/** Whether the provider attached behind this terminal declares one-Escape cancellation. */
export function terminalSupportsEscapeInterrupt(terminalId: string): boolean {
  return [...surfaces.values()].some(
    (surface) => surface.matchesTerminal(terminalId) && surface.supportsEscapeInterrupt(),
  );
}

/** Paste-mode counterpart of sendInputToTerminal (see TerminalSurface.pasteInput). */
export function pasteInputToTerminal(terminalId: string, data: string): boolean {
  const candidates = [...surfaces.values()].filter((surface) => surface.matchesTerminal(terminalId));
  for (const surface of candidates) {
    if (surface.getSnapshot().status === 'running' && surface.pasteInput(data)) return true;
  }
  return candidates.some((surface) => surface.pasteInput(data));
}

export function getSessionTerminalId(sessionId: string): string {
  return `session-${sessionId}`;
}

/** Where the input box currently sits on screen, preferring the running surface. */
export function getTerminalPromptBounds(
  terminalId: string,
): { top: number; bottom: number } | null {
  const candidates = [...surfaces.values()].filter((surface) => surface.matchesTerminal(terminalId));
  for (const surface of candidates) {
    if (surface.getSnapshot().status !== 'running') continue;
    const bounds = surface.getPromptBounds();
    if (bounds) return bounds;
  }
  for (const surface of candidates) {
    const bounds = surface.getPromptBounds();
    if (bounds) return bounds;
  }
  return null;
}
