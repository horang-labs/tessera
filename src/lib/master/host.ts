import type { ControlService } from '@/lib/control/service';
import logger from '@/lib/logger';
import { sendTerminalUserMessage } from '@/lib/terminal/shared-terminal-manager';
import { removeStaleStepDirectories } from './claude-step';
import { MasterAgent } from './master-agent';
import { MasterStore } from './store';
import { TelegramBridge } from './telegram-bridge';

export interface MasterHost {
  master: MasterAgent;
  telegram: TelegramBridge;
}

interface StartOptions {
  control: ControlService;
  /** The one account whose Sessions the Control service operates on. */
  resolveUserId: () => Promise<string | undefined>;
}

interface HostState {
  options: StartOptions | null;
  hosts: Map<string, Promise<MasterHost>>;
}

// The custom server owns the Master; Next route handlers reach it through here.
const HOST_KEY = Symbol.for('tessera.master');
const shared = globalThis as unknown as Record<symbol, HostState | undefined>;
const state = (shared[HOST_KEY] ??= { options: null, hosts: new Map() });

/** Null while the server is starting or stopping, and for anyone but the owner of the Sessions. */
export async function getMasterHost(userId: string): Promise<MasterHost | null> {
  const { options } = state;
  if (!options || userId !== await options.resolveUserId()) return null;
  let host = state.hosts.get(userId);
  if (!host) {
    host = openHost(userId, options.control);
    state.hosts.set(userId, host);
    host.catch(() => state.hosts.delete(userId));
  }
  return host;
}

async function openHost(userId: string, control: ControlService): Promise<MasterHost> {
  const store = await MasterStore.open(userId);
  const master = new MasterAgent(userId, store, control, (message) => {
    sendTerminalUserMessage(userId, message);
  });
  const telegram = new TelegramBridge(master);
  master.messenger = telegram;
  await telegram.sync().catch((error) => {
    logger.error({ error }, 'The Telegram connection could not be read');
  });
  master.resume();
  return { master, telegram };
}

/** Started with the server, so Telegram works before any window is open. */
export async function startMaster(options: StartOptions): Promise<void> {
  state.options = options;
  void removeStaleStepDirectories();
  const userId = await options.resolveUserId();
  if (userId) await getMasterHost(userId);
}

/** Call before Sessions are shut down, or their exits would be taken for failures. */
export async function stopMaster(): Promise<void> {
  state.options = null;
  const hosts = await Promise.allSettled([...state.hosts.values()]);
  state.hosts.clear();
  await Promise.all(hosts.map(async (host) => {
    if (host.status !== 'fulfilled') return;
    await host.value.telegram.close();
    await host.value.master.close();
  }));
}
