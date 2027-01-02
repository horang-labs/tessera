import { create } from 'zustand';
import type { MasterEntry, MasterServerMessage, MasterSnapshot } from '@/lib/master/types';
import { readUiStorageItem, writeUiStorageItem } from '@/lib/persistence/ui-storage';

/** `home` takes the whole workspace; `dock` keeps the conversation beside it. */
export type MasterMode = 'closed' | 'home' | 'dock';

/** The Master's message box. */
export const MASTER_INPUT_ID = 'master-input';
/** Its messages, under the attribute every message list carries. */
export const MASTER_MESSAGES_ID = 'master';

const MODE_KEY = 'tessera:master-mode';
const DOCK_WIDTH_KEY = 'tessera:master-dock-width';
export const MASTER_DOCK_DEFAULT_WIDTH = 420;
export const MASTER_DOCK_MIN_WIDTH = 320;
const FIRST_LOAD_TIMEOUT_MS = 5_000;

/** What had the focus before the keyboard moved it to the Master. */
let cameFrom: HTMLElement | null = null;

interface MasterStoreState {
  mode: MasterMode;
  snapshot: MasterSnapshot | null;
  loadFailed: boolean;
  /** The Master said something while it was closed. */
  unseen: boolean;
  /** The Master lies over the workspace right now. */
  coversWorkspace: boolean;
  /** How wide the user made the docked conversation. */
  dockWidth: number;
  setDockWidth: (width: number) => void;
  setMode: (mode: MasterMode) => void;
  /** Make room for something the user asked to see in the workspace. */
  stepAside: () => void;
  /** By keyboard: call the Master beside the work, move into it, or go back to where one was. */
  toggleByKeyboard: () => void;
  /** Return to where the user left the Master in this browser. */
  restoreMode: () => void;
  /** Whether what this Session reached at `at` is the Master's to tell. Waits for the first load. */
  isFollowing: (sessionId: string, at?: number) => Promise<boolean>;
  load: () => Promise<void>;
  receive: (message: MasterServerMessage) => void;
  request: (body: Record<string, unknown>) => Promise<boolean>;
}

function mergeEntries(current: MasterEntry[], changed: MasterEntry[]): MasterEntry[] {
  if (changed.length === 0) return current;
  const byId = new Map(changed.map((entry) => [entry.id, entry]));
  const known = new Set(current.map((entry) => entry.id));
  return [
    ...current.map((entry) => byId.get(entry.id) ?? entry),
    ...changed.filter((entry) => !known.has(entry.id)),
  ];
}

export const useMasterStore = create<MasterStoreState>()((set, get) => ({
  mode: 'closed',
  snapshot: null,
  loadFailed: false,
  unseen: false,
  coversWorkspace: false,
  dockWidth: MASTER_DOCK_DEFAULT_WIDTH,
  setDockWidth: (dockWidth) => {
    writeUiStorageItem(DOCK_WIDTH_KEY, String(dockWidth));
    set({ dockWidth });
  },
  stepAside: () => {
    if (get().coversWorkspace) get().setMode('closed');
  },
  setMode: (mode) => {
    writeUiStorageItem(MODE_KEY, mode);
    set({ mode, unseen: false });
  },
  toggleByKeyboard: () => {
    const input = document.getElementById(MASTER_INPUT_ID);
    const focused = document.activeElement;
    if (get().mode === 'closed') {
      cameFrom = focused instanceof HTMLElement ? focused : null;
      get().setMode('dock');
    } else if (input && !input.closest('aside')?.contains(focused)) {
      cameFrom = focused instanceof HTMLElement ? focused : null;
      input.focus();
    } else {
      get().setMode('closed');
      cameFrom?.focus();
    }
  },
  restoreMode: () => {
    const saved = readUiStorageItem(MODE_KEY);
    if (saved === 'home' || saved === 'dock') set({ mode: saved });
    const width = Number(readUiStorageItem(DOCK_WIDTH_KEY));
    if (width >= MASTER_DOCK_MIN_WIDTH) set({ dockWidth: width });
  },

  isFollowing: async (sessionId, at) => {
    // What happened while no window was open arrives before the jobs do.
    if (!get().snapshot && !get().loadFailed) await firstLoad();
    return Boolean(get().snapshot?.jobs.some((job) => (
      (job.state === 'active' || (at ?? Infinity) <= job.updatedAt)
      && job.tasks.some((task) => task.id === sessionId)
    )));
  },

  load: async () => {
    try {
      const response = await fetch('/api/master');
      if (!response.ok) throw new Error(String(response.status));
      set({ snapshot: await response.json() as MasterSnapshot, loadFailed: false });
    } catch {
      set({ loadFailed: true });
    }
  },

  receive: (message) => set((state) => {
    if (!state.snapshot) return state;
    if (message.type === 'master_draft') {
      return { snapshot: { ...state.snapshot, draft: message.text } };
    }
    return {
      snapshot: {
        ...state.snapshot,
        ...message.state,
        entries: mergeEntries(state.snapshot.entries, message.entries),
      },
      unseen: state.mode === 'closed'
        && (state.unseen || message.entries.some((entry) => entry.kind === 'master')),
    };
  }),

  request: async (body) => {
    try {
      const response = await fetch('/api/master', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => null) as { ok?: boolean } | null;
      return response.ok && result?.ok !== false;
    } catch {
      return false;
    } finally {
      if (!get().snapshot) void get().load();
    }
  },
}));

function firstLoad(): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); stop(); resolve(); };
    const timer = setTimeout(finish, FIRST_LOAD_TIMEOUT_MS);
    const stop = useMasterStore.subscribe((state) => {
      if (state.snapshot || state.loadFailed) finish();
    });
  });
}
