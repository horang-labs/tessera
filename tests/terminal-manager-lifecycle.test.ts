import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { before } from 'node:test';
import type { ServerTransportMessage } from '@/lib/ws/message-types';
import type { TerminalCreateOptions, TerminalPtyFactory } from '@/lib/terminal/types';
import { mintPaneToken, resolvePaneToken } from '@/lib/terminal/pane-token-registry';
import { codexAdapter } from '@/lib/cli/providers/codex/adapter';

process.env.TESSERA_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'tessera-terminal-test-'));
process.env.NODE_ENV = 'test';

let TerminalManager: typeof import('@/lib/terminal/terminal-manager').TerminalManager;
let TerminalSessionWaitTimeoutError: typeof import('@/lib/terminal/terminal-manager').TerminalSessionWaitTimeoutError;
let workspace = '';

before(async () => {
  const [{ initDatabase }, { registerProject }, { createSession }, terminalModule] = await Promise.all([
    import('@/lib/db/database'),
    import('@/lib/db/projects'),
    import('@/lib/db/sessions'),
    import('@/lib/terminal/terminal-manager'),
  ]);
  TerminalManager = terminalModule.TerminalManager;
  TerminalSessionWaitTimeoutError = terminalModule.TerminalSessionWaitTimeoutError;
  await initDatabase();
  workspace = mkdtempSync(path.join(tmpdir(), 'tessera-terminal-workspace-'));
  registerProject('terminal-test-project', workspace, 'Terminal test project');
  for (const sessionId of [
    'session-a',
    'session-child',
    'session-cursor',
    'session-one',
    'session-query',
    'session-reset',
    'session-two',
  ]) {
    createSession(sessionId, 'terminal-test-project', sessionId, 'codex', {
      workDir: workspace,
    });
  }
});

class FakePty {
  readonly writes: string[] = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  readonly killSignals: Array<string | undefined> = [];
  killCount = 0;
  writeError: Error | null = null;
  private dataListeners: Array<(data: string) => void> = [];
  private exitListeners: Array<(event: { exitCode: number; signal?: number }) => void> = [];

  onData(callback: (data: string) => void): void {
    this.dataListeners.push(callback);
  }

  onExit(callback: (event: { exitCode: number; signal?: number }) => void): void {
    this.exitListeners.push(callback);
  }

  write(data: string): void {
    if (this.writeError) throw this.writeError;
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }

  kill(signal?: string): void {
    this.killSignals.push(signal);
    this.killCount += 1;
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }

  emitExit(exitCode: number, signal?: number): void {
    for (const listener of this.exitListeners) listener({ exitCode, signal });
  }
}

function createFactory(spawned: FakePty[]): TerminalPtyFactory {
  return {
    spawn() {
      const pty = new FakePty();
      spawned.push(pty);
      return pty;
    },
  };
}

function createOptions(overrides: Partial<TerminalCreateOptions> = {}): TerminalCreateOptions {
  return {
    terminalId: 'terminal-a',
    userId: 'user-a',
    connectionId: 'connection-a',
    surfaceId: 'surface-a',
    cwd: workspace,
    sessionId: 'session-a',
    shellKind: 'powershell',
    cols: 100,
    rows: 30,
    ...overrides,
  };
}

function nextImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('Windows input pipe EPIPE preserves output and normal exit without closing other terminals', async () => {
  const delivered: ServerTransportMessage[] = [];
  const inputPipe = new EventEmitter();
  const exiting = Object.assign(new FakePty(), { _agent: { inSocket: inputPipe } });
  const other = new FakePty();
  const pending = [exiting, other];
  const manager = new TerminalManager(
    (_connectionId, message) => delivered.push(message),
    async () => ({ spawn: () => pending.shift()! }),
  );
  try {
    await manager.create(createOptions());
    await manager.create(createOptions({ terminalId: 'terminal-b', sessionId: 'session-two' }));
    await nextImmediate();
    assert.doesNotThrow(() => inputPipe.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
    assert.equal(exiting.killCount, 0);
    exiting.emitData('final output');
    await nextImmediate();
    assert.ok(delivered.some(message => message.type === 'terminal_output' && message.data === 'final output'));
    exiting.emitExit(1);
    assert.equal(delivered.filter(message => message.type === 'terminal_exit' && message.terminalId === 'terminal-a').length, 1);
    manager.write('terminal-b', 'user-a', 'connection-a', 'surface-a', 'still running');
    assert.deepEqual(other.writes, ['still running']);
    assert.equal(other.killCount, 0);
    const unexpected = Object.assign(new Error('unexpected pipe error'), { code: 'EIO' });
    assert.throws(() => inputPipe.emit('error', unexpected), error => error === unexpected);
  } finally {
    await manager.closeAllForUser('user-a');
  }
});

test('concurrent session opens spawn once and disconnect only detaches its surface', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const factory = createFactory(spawned);
  let firstLaunchObserverDisposeCount = 0;
  let secondLaunchObserverDisposeCount = 0;
  let releaseLoader!: () => void;
  const loaderGate = new Promise<void>((resolve) => { releaseLoader = resolve; });
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => {
      await loaderGate;
      return factory;
    },
  );

  const first = manager.create(createOptions({
    interruptInputPolicy: 'single-escape',
    launchObserverDisposer: () => { firstLaunchObserverDisposeCount += 1; },
  }));
  const second = manager.create(createOptions({
    terminalId: 'terminal-proposed-by-second-window',
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
    launchObserverDisposer: () => { secondLaunchObserverDisposeCount += 1; },
  }));
  releaseLoader();
  await Promise.all([first, second]);

  assert.equal(spawned.length, 1);
  assert.equal(firstLaunchObserverDisposeCount, 0);
  assert.equal(secondLaunchObserverDisposeCount, 1);
  const starts = delivered.filter(({ message }) => message.type === 'terminal_started');
  assert.deepEqual(starts.map(({ connectionId }) => connectionId).sort(), ['connection-a', 'connection-b']);
  assert.ok(starts.every(({ message }) => message.type === 'terminal_started' && message.terminalId === 'terminal-a'));
  assert.ok(starts.every(({ message }) => (
    message.type === 'terminal_started' && message.interruptInputPolicy === 'single-escape'
  )));
  assert.deepEqual(manager.getRuntimeSummary(), { activeCount: 1, sessionCount: 1 });

  delivered.length = 0;
  manager.detachConnection('connection-a');
  manager.write('terminal-a', 'user-a', 'connection-a', 'surface-a', 'rejected');
  manager.write('terminal-a', 'user-a', 'connection-b', 'surface-b', 'accepted');
  assert.deepEqual(spawned[0].writes, ['accepted']);

  spawned[0].emitData('only-the-attached-surface');
  await nextImmediate();
  const outputs = delivered.filter(({ message }) => message.type === 'terminal_output');
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].connectionId, 'connection-b');
  assert.equal(spawned[0].killCount, 0);

  await manager.closeSession('session-a', 'user-a');
  assert.equal(spawned[0].killCount, 1);
  assert.equal(firstLaunchObserverDisposeCount, 1);
  assert.equal(secondLaunchObserverDisposeCount, 1);
  assert.deepEqual(manager.getRuntimeSummary(), { activeCount: 0, sessionCount: 0 });
});

test('terminal reservations isolate concurrent sessions before either PTY starts', async () => {
  const delivered: ServerTransportMessage[] = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (_connectionId, message) => delivered.push(message),
    async () => createFactory(spawned),
  );
  const firstTerminalId = manager.reserveTerminalId('user-a', 'shared-proposal', 'session-one');
  const secondTerminalId = manager.reserveTerminalId('user-a', 'shared-proposal', 'session-two');
  assert.notEqual(firstTerminalId, secondTerminalId);
  const abandonedTerminalId = manager.reserveTerminalId(
    'user-a',
    'abandoned-proposal',
    'abandoned-session',
  );
  manager.releaseTerminalReservation(
    'user-a',
    'abandoned-session',
    abandonedTerminalId,
  );
  assert.equal(
    manager.reserveTerminalId('user-a', 'abandoned-proposal', 'replacement-session'),
    'abandoned-proposal',
    'preparation failure cleanup must release both reservation directions',
  );
  manager.releaseTerminalReservation('user-a', 'replacement-session', 'abandoned-proposal');
  const firstToken = mintPaneToken({
    terminalId: firstTerminalId,
    userId: 'user-a',
    sessionId: 'session-one',
    providerId: 'codex',
  });
  const secondToken = mintPaneToken({
    terminalId: secondTerminalId,
    userId: 'user-a',
    sessionId: 'session-two',
    providerId: 'codex',
  });

  await Promise.all([
    manager.create(createOptions({
      terminalId: 'shared-proposal',
      sessionId: 'session-one',
      paneToken: firstToken,
    })),
    manager.create(createOptions({
      terminalId: 'shared-proposal',
      sessionId: 'session-two',
      connectionId: 'connection-b',
      surfaceId: 'surface-b',
      paneToken: secondToken,
    })),
  ]);

  assert.equal(spawned.length, 2);
  const startedTerminalIds = delivered
    .filter((message) => message.type === 'terminal_started')
    .map((message) => message.type === 'terminal_started' ? message.terminalId : '')
    .sort();
  assert.deepEqual(startedTerminalIds, [firstTerminalId, secondTerminalId].sort());
  assert.equal(resolvePaneToken(firstToken)?.terminalId, firstTerminalId);
  assert.equal(resolvePaneToken(secondToken)?.terminalId, secondTerminalId);
  assert.deepEqual(manager.getRuntimeSummary(), { activeCount: 2, sessionCount: 2 });

  await manager.shutdownAll();
});

test('detached startup reports whether failure happened after PTY spawn', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      createHeadlessModel: () => {
        throw new Error('forced model initialization failure');
      },
    },
  );

  await assert.rejects(
    manager.startDetached(createOptions()),
    (error: unknown) => error instanceof Error
      && 'runtimeSpawned' in error
      && error.runtimeSpawned === true,
  );
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]?.killCount, 1);
});

test('session PTY lifecycle reports running until the process exits', async () => {
  const spawned: FakePty[] = [];
  const runtimeStates: Array<{
    sessionId: string;
    terminalId: string;
    userId: string;
    running: boolean;
  }> = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      onSessionRuntimeStateChange: (state) => runtimeStates.push(state),
    },
  );

  await manager.create(createOptions());
  assert.deepEqual(runtimeStates, [{
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    userId: 'user-a',
    running: true,
  }]);
  assert.deepEqual([...manager.getActiveSessionIds('user-a')], ['session-a']);

  manager.detachConnection('connection-a');
  assert.deepEqual(runtimeStates, [{
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    userId: 'user-a',
    running: true,
  }]);
  assert.deepEqual([...manager.getActiveSessionIds('user-a')], ['session-a']);

  spawned[0].emitExit(0);
  assert.deepEqual(runtimeStates, [
    { sessionId: 'session-a', terminalId: 'terminal-a', userId: 'user-a', running: true },
    { sessionId: 'session-a', terminalId: 'terminal-a', userId: 'user-a', running: false },
  ]);
  assert.deepEqual([...manager.getActiveSessionIds('user-a')], []);
});

test('only a crash is reported as an unexpected exit, not a quit or a close', async () => {
  const spawned: FakePty[] = [];
  const exits: Array<true | undefined> = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      onSessionRuntimeStateChange: (state) => {
        if (!state.running) exits.push(state.unexpectedExit);
      },
    },
  );

  // 135 (SIGBUS) and 1 are what live PTYs reported when WSL went down.
  for (const exitCode of [135, 1, 0, 130]) {
    await manager.create(createOptions());
    spawned.at(-1)!.emitExit(exitCode);
  }
  await manager.create(createOptions());
  await manager.closeSession('session-a', 'user-a');

  assert.deepEqual(exits, [true, true, undefined, undefined, undefined]);
});

test('server-side Session snapshots expose the bounded live screen and normalized lifecycle', async () => {
  const delivered: ServerTransportMessage[] = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (_connectionId, message) => delivered.push(message),
    async () => createFactory(spawned),
  );

  await manager.startDetached(createOptions({ cols: 12, rows: 4 }));
  spawned[0].emitData('\x1b[?1049hhello world');
  await nextImmediate();
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'completed',
    hookEvent: 'Stop',
    stateAt: 1234,
    preview: 'response\u0000ready',
  }, 'user-a');

  assert.deepEqual(await manager.readSessionSnapshot('session-a', 'user-a'), {
    screen: 'hello world',
    cols: 12,
    rows: 4,
    alternateScreen: true,
    outputSequence: 1,
    terminalId: 'terminal-a',
    runtimeState: 'turn-complete',
    stateAt: 1234,
    lifecyclePreview: 'responseready',
  });
  assert.deepEqual(delivered, [], 'reading must not attach a terminal surface');
});

test('semantic Session prompts use one bracketed paste, synthesize running, and delay Enter', async () => {
  const spawned: FakePty[] = [];
  const lifecycle: ServerTransportMessage[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      semanticPromptSubmitDelayMs: 20,
      onSessionStateChange: ({ message }) => lifecycle.push(message),
    },
  );
  await manager.startDetached(createOptions());
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'completed',
    hookEvent: 'Stop',
    stateAt: 100,
  }, 'user-a');

  let settled = false;
  const submission = manager.submitSessionPrompt(
    'session-a',
    'user-a',
    'first line\r\nsecond line\n\x1b[201~\x1b[31mvisible escape',
  );
  void submission.then(() => { settled = true; });

  assert.deepEqual(spawned[0].writes, [
    '\x1b[200~first line\rsecond line\r␛[201~␛[31mvisible escape\x1b[201~',
  ]);
  await Promise.resolve();
  assert.equal(settled, false, 'submission must not resolve before Enter reaches the PTY');
  assert.notEqual(
    lifecycle.at(-1)?.type === 'session_state' ? lifecycle.at(-1)?.hookEvent : undefined,
    'ControlPromptSubmit',
  );
  const submitted = await submission;
  assert.deepEqual(spawned[0].writes, [
    '\x1b[200~first line\rsecond line\r␛[201~␛[31mvisible escape\x1b[201~',
    '\r',
  ]);
  assert.equal(submitted.runtimeState, 'running');
  assert.equal(submitted.terminalId, 'terminal-a');
  assert.equal(
    lifecycle.at(-1)?.type === 'session_state' ? lifecycle.at(-1)?.hookEvent : undefined,
    'ControlPromptSubmit',
  );
});

test('semantic Session prompt rejects when its delayed Enter cannot reach the PTY', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    { semanticPromptSubmitDelayMs: 10 },
  );
  await manager.startDetached(createOptions());
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'completed',
    hookEvent: 'Stop',
    stateAt: 100,
  }, 'user-a');

  const submission = manager.submitSessionPrompt('session-a', 'user-a', 'must submit');
  assert.deepEqual(spawned[0].writes, ['\x1b[200~must submit\x1b[201~']);
  assert.equal(
    manager.rebindSession('terminal-a', 'user-a', 'session-a', 'session-child'),
    false,
    'a session cannot rebind between semantic paste and Enter',
  );
  await assert.rejects(
    manager.submitSessionPrompt('session-a', 'user-a', 'must not interleave'),
    (error: unknown) => error instanceof Error && error.name === 'TerminalSessionInputError',
  );
  spawned[0].writeError = new Error('PTY closed during submit');

  await assert.rejects(
    submission,
    (error: unknown) => error instanceof Error && error.name === 'TerminalSessionInputError',
  );
});

test('semantic Session prompt acceptance does not wait for a wedged headless snapshot', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      semanticPromptSubmitDelayMs: 10,
      createHeadlessModel: () => ({
        write: () => {},
        resize: () => {},
        snapshot: () => new Promise(() => {}),
        readVisibleText: () => 'ready',
        dispose: () => {},
      }),
    },
  );
  await manager.startDetached(createOptions());
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'completed',
    hookEvent: 'Stop',
    stateAt: 100,
  }, 'user-a');

  const submitted = await Promise.race([
    manager.submitSessionPrompt('session-a', 'user-a', 'must acknowledge'),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('prompt acceptance waited for snapshot')), 250);
    }),
  ]);

  assert.equal(submitted.runtimeState, 'running');
  assert.deepEqual(spawned[0].writes, [
    '\x1b[200~must acknowledge\x1b[201~',
    '\r',
  ]);
});

for (const source of ['CLI', 'ChatView'] as const) {
  test(`${source} can submit the first prompt after restoring a live terminal runtime`, async () => {
    const spawned: FakePty[] = [];
    const manager = new TerminalManager(
      () => {},
      async () => createFactory(spawned),
      undefined,
      { semanticPromptSubmitDelayMs: 10 },
    );
    await manager.startDetached(createOptions({
      launchSpec: { restoresProviderSession: true },
    }));

    const submitted = source === 'CLI'
      ? await manager.submitSessionPrompt('session-a', 'user-a', 'restored follow-up')
      : await manager.submitSessionChatPrompt(
        'session-a', 'user-a', 'restored follow-up', 'submission-a',
      );
    assert.equal(submitted.runtimeState, 'running');

    assert.deepEqual(spawned[0].writes, [
      '\x1b[200~restored follow-up\x1b[201~',
      '\r',
    ]);
  });

  test(`${source} does not type into a fresh provider runtime before its first lifecycle state`, async () => {
    const spawned: FakePty[] = [];
    const manager = new TerminalManager(
      () => {},
      async () => createFactory(spawned),
      undefined,
      { semanticPromptSubmitDelayMs: 10 },
    );
    await manager.startDetached(createOptions());

    await assert.rejects(
      source === 'CLI'
        ? manager.submitSessionPrompt('session-a', 'user-a', 'too early')
        : manager.submitSessionChatPrompt('session-a', 'user-a', 'too early', 'submission-a'),
      (error: unknown) => error instanceof Error && error.name === 'TerminalSessionInputError',
    );
    assert.deepEqual(spawned[0].writes, []);
  });

  test(`${source} does not interleave with pending prefill in a restored runtime`, async () => {
    const spawned: FakePty[] = [];
    const manager = new TerminalManager(() => {}, async () => createFactory(spawned));
    await manager.startDetached(createOptions({
      launchSpec: { restoresProviderSession: true, prefillInput: 'existing draft' },
    }));
    try {
      await assert.rejects(
        source === 'CLI'
          ? manager.submitSessionPrompt('session-a', 'user-a', 'too early')
          : manager.submitSessionChatPrompt('session-a', 'user-a', 'too early', 'submission-a'),
        (error: unknown) => error instanceof Error && error.name === 'TerminalSessionInputError',
      );
      assert.deepEqual(spawned[0].writes, []);
    } finally {
      await manager.close('terminal-a', 'user-a');
    }
  });
}

test('ChatView retries reuse an accepted submission without writing the prompt twice', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    { semanticPromptSubmitDelayMs: 10 },
  );
  await manager.startDetached(createOptions({
    launchSpec: { restoresProviderSession: true },
  }));

  const first = await manager.submitSessionChatPrompt(
    'session-a', 'user-a', 'retry-safe', 'submission-a',
  );
  const retried = await manager.submitSessionChatPrompt(
    'session-a', 'user-a', 'retry-safe', 'submission-a',
  );

  assert.deepEqual(retried, first);
  assert.deepEqual(spawned[0].writes, [
    '\x1b[200~retry-safe\x1b[201~',
    '\r',
  ]);
});

test('post-Enter lifecycle and screen failures cannot reject an accepted prompt', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      semanticPromptSubmitDelayMs: 10,
      onSessionStateChange: () => { throw new Error('observer failed'); },
      createHeadlessModel: () => ({
        write: () => {},
        resize: () => {},
        snapshot: async () => { throw new Error('snapshot failed'); },
        readVisibleText: () => { throw new Error('screen failed'); },
        dispose: () => {},
      }),
    },
  );
  await manager.startDetached(createOptions());
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'completed',
    hookEvent: 'Stop',
    stateAt: 100,
  }, 'user-a');

  const submitted = await manager.submitSessionPrompt('session-a', 'user-a', 'accepted once');

  assert.equal(submitted.runtimeState, 'running');
  assert.deepEqual(spawned[0].writes, [
    '\x1b[200~accepted once\x1b[201~',
    '\r',
  ]);
});

test('named Session keys preserve their closed-set order and unavailable input writes nothing', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
  );
  await manager.startDetached(createOptions());

  const snapshot = await manager.sendSessionKeys('session-a', 'user-a', [
    'enter', 'escape', 'ctrl-c', 'up', 'down', 'left', 'right',
  ]);
  assert.deepEqual(spawned[0].writes, [
    '\r', '\x1b', '\x03', '\x1b[A', '\x1b[B', '\x1b[D', '\x1b[C',
  ]);
  assert.equal(snapshot.terminalId, 'terminal-a');

  await assert.rejects(
    manager.submitSessionPrompt('session-a', 'user-a', '   \n'),
    (error: unknown) => error instanceof Error && error.name === 'TerminalSessionInputError',
  );
  await assert.rejects(
    manager.sendSessionKeys('missing-session', 'user-a', ['enter']),
    (error: unknown) => error instanceof Error && error.name === 'TerminalSessionRuntimeNotRunningError',
  );
  assert.equal(spawned[0].writes.length, 7);
});

test('stopping a Session waits for runtime exit and leaves its lifecycle observable', async () => {
  const spawned: FakePty[] = [];
  const runtimeStates: boolean[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      onSessionRuntimeStateChange: ({ running }) => runtimeStates.push(running),
    },
  );
  await manager.startDetached(createOptions());

  const stopped = await manager.stopSessionRuntime('session-a', 'user-a');

  assert.equal(spawned[0].killCount, 1);
  assert.equal(stopped.runtimeState, 'exited');
  assert.equal(stopped.terminalId, 'terminal-a');
  assert.deepEqual(runtimeStates, [true, false]);
  assert.deepEqual([...manager.getActiveSessionIds('user-a')], []);
  await assert.rejects(
    manager.stopSessionRuntime('session-a', 'user-a'),
    (error: unknown) => error instanceof Error
      && error.name === 'TerminalSessionRuntimeNotRunningError',
  );
});

test('Session snapshots keep visible text and output sequence on one parser boundary', async () => {
  const spawned: FakePty[] = [];
  let visibleText = '';
  let releaseSnapshot!: () => void;
  let markSnapshotStarted!: () => void;
  const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
  const snapshotStarted = new Promise<void>((resolve) => { markSnapshotStarted = resolve; });
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      createHeadlessModel: (cols, rows) => ({
        write: (data) => { visibleText += data; },
        resize: () => {},
        snapshot: async () => {
          const boundaryText = visibleText;
          markSnapshotStarted();
          await snapshotGate;
          return {
            data: '',
            cols,
            rows,
            alternateScreen: false,
            visibleText: boundaryText,
          };
        },
        readVisibleText: () => visibleText,
        dispose: () => {},
      }),
    },
  );

  await manager.startDetached(createOptions());
  spawned[0].emitData('first boundary');
  await nextImmediate();

  const reading = manager.readSessionSnapshot('session-a', 'user-a');
  await snapshotStarted;
  spawned[0].emitData(' later output');
  await nextImmediate();
  releaseSnapshot();

  const snapshot = await reading;
  assert.equal(snapshot.screen, 'first boundary');
  assert.equal(snapshot.outputSequence, 1);
});

test('Session waiters observe early and late lifecycle transitions without attaching or spawning', async () => {
  const delivered: ServerTransportMessage[] = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (_connectionId, message) => delivered.push(message),
    async () => createFactory(spawned),
  );

  await manager.startDetached(createOptions());
  const first = manager.waitForSessionState('session-a', 'user-a', 'running', 1_000);
  const second = manager.waitForSessionState('session-a', 'user-a', 'running', 1_000);
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'UserPromptSubmit',
    stateAt: 2000,
  }, 'user-a');

  const snapshots = await Promise.all([first, second]);
  assert.ok(snapshots.every((snapshot) => (
    snapshot.runtimeState === 'running' && snapshot.stateAt === 2000
  )));
  assert.equal(
    (await manager.waitForSessionState('session-a', 'user-a', 'running', 1_000)).runtimeState,
    'running',
    'a waiter registered after the transition must resolve from current state',
  );
  assert.equal(spawned.length, 1);
  assert.deepEqual(delivered, [], 'waiting must not attach a terminal surface');
});

test('Session runtime-exit waiters receive the final screen and unsupported progress times out', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
  );

  assert.equal(
    (await manager.readSessionSnapshot('session-a', 'user-a')).runtimeState,
    'exited',
  );
  await manager.startDetached(createOptions());
  spawned[0].emitData('final screen');
  await nextImmediate();
  const exited = manager.waitForSessionState(
    'session-a',
    'user-a',
    'runtime-exit',
    1_000,
  );
  spawned[0].emitExit(17);

  const finalSnapshot = await exited;
  assert.equal(finalSnapshot.runtimeState, 'exited');
  assert.equal(finalSnapshot.terminalId, 'terminal-a');
  assert.equal(finalSnapshot.screen, 'final screen');
  assert.equal(finalSnapshot.outputSequence, 1);
  assert.equal(
    (await manager.readSessionSnapshot('session-a', 'user-a')).terminalId,
    null,
    'a later read must not claim a durable transcript or live terminal',
  );
  await assert.rejects(
    manager.waitForSessionState('session-a', 'user-a', 'running', 10),
    (error: unknown) => error instanceof TerminalSessionWaitTimeoutError
      && error.condition === 'running',
  );
});

test('Session observation reports starting while a detached PTY is still opening', async () => {
  const spawned: FakePty[] = [];
  let releaseLoader!: () => void;
  const loaderGate = new Promise<void>((resolve) => { releaseLoader = resolve; });
  const manager = new TerminalManager(
    () => {},
    async () => {
      await loaderGate;
      return createFactory(spawned);
    },
  );

  const opening = manager.startDetached(createOptions());
  const starting = await manager.readSessionSnapshot('session-a', 'user-a');
  assert.equal(starting.runtimeState, 'starting');
  assert.equal(starting.terminalId, 'terminal-a');
  assert.equal(typeof starting.stateAt, 'number');

  const running = manager.waitForSessionState('session-a', 'user-a', 'running', 1_000);
  releaseLoader();
  await opening;
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'UserPromptSubmit',
    stateAt: 5000,
  }, 'user-a');
  assert.equal((await running).stateAt, 5000);
  assert.equal(spawned.length, 1);
});

test('runtime-exit waiters observe a detached PTY that fails while opening', async () => {
  let releaseLoader!: () => void;
  const loaderGate = new Promise<void>((resolve) => { releaseLoader = resolve; });
  const manager = new TerminalManager(
    () => {},
    async () => {
      await loaderGate;
      throw new Error('forced loader failure');
    },
  );

  const opening = manager.startDetached(createOptions());
  const exited = manager.waitForSessionState(
    'session-a',
    'user-a',
    'runtime-exit',
    1_000,
  );
  releaseLoader();

  await assert.rejects(opening, /forced loader failure/);
  const snapshot = await exited;
  assert.equal(snapshot.runtimeState, 'exited');
  assert.equal(snapshot.terminalId, 'terminal-a');
  assert.equal(typeof snapshot.stateAt, 'number');
});

test('Session snapshots bound and sanitize screen output and lifecycle previews', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      createHeadlessModel: (cols, rows) => ({
        write: () => {},
        resize: () => {},
        snapshot: async () => ({ data: '', cols, rows, alternateScreen: false }),
        readVisibleText: () => `${'x'.repeat(64_100)}\u0000tail`,
        dispose: () => {},
      }),
    },
  );

  await manager.startDetached(createOptions());
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'input_required',
    hookEvent: 'PermissionRequest',
    stateAt: 6000,
    preview: `${'p'.repeat(2_100)}\u0000tail`,
  }, 'user-a');

  const snapshot = await manager.readSessionSnapshot('session-a', 'user-a');
  assert.equal(snapshot.runtimeState, 'input-required');
  assert.equal(snapshot.screen.length, 64_000);
  assert.equal(snapshot.screen.includes('\u0000'), false);
  assert.equal(snapshot.screen.endsWith('tail'), true);
  assert.equal(snapshot.lifecyclePreview?.length, 2_000);
  assert.equal(snapshot.lifecyclePreview?.includes('\u0000'), false);
});

test('Session snapshot lifecycle names are provider boundaries, never workflow completion', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
  );
  await manager.startDetached(createOptions());

  for (const [status, expected] of [
    ['idle', 'idle'],
    ['running', 'running'],
    ['input_required', 'input-required'],
    ['completed', 'turn-complete'],
  ] as const) {
    manager.recordSessionState({
      type: 'session_state',
      sessionId: 'session-a',
      terminalId: 'terminal-a',
      status,
      hookEvent: 'TestLifecycle',
      stateAt: 7000,
    }, 'user-a');
    const snapshot = await manager.readSessionSnapshot('session-a', 'user-a');
    assert.equal(snapshot.runtimeState, expected);
    assert.equal(JSON.stringify(snapshot).includes('done'), false);
  }
});

test('a provider-declared single Escape settles a running turn when the stop hook is omitted', async () => {
  const spawned: FakePty[] = [];
  const inferredStates: ServerTransportMessage[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      interruptSettleMs: 10,
      onSessionStateChange: ({ message }) => inferredStates.push(message),
    },
  );

  await manager.create(createOptions({ interruptInputPolicy: 'single-escape' }));
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'UserPromptSubmit',
  }, 'user-a');

  manager.write('terminal-a', 'user-a', 'connection-a', 'surface-a', '\x1b');
  assert.deepEqual(spawned[0].writes, ['\x1b']);
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(
    manager.getSessionStateForSession('session-a', 'user-a')?.status,
    'idle',
  );
  assert.deepEqual(inferredStates.map((state) => (
    state.type === 'session_state' ? [state.status, state.hookEvent] : [state.type]
  )), [['idle', 'InterruptFallback']]);
});

test('PTY Escape fallback ignores tool activity that arrives before the settle timer', async () => {
  const spawned: FakePty[] = [];
  const inferredStates: ServerTransportMessage[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      interruptSettleMs: 10,
      onSessionStateChange: ({ message }) => inferredStates.push(message),
    },
  );

  await manager.create(createOptions({ interruptInputPolicy: 'single-escape' }));
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'PreToolUse',
  }, 'user-a');

  manager.write('terminal-a', 'user-a', 'connection-a', 'surface-a', '\x1b');
  const acceptedInterruptedTool = manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'PostToolUse',
  }, 'user-a');
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(acceptedInterruptedTool, false);
  assert.equal(
    manager.getSessionStateForSession('session-a', 'user-a')?.status,
    'idle',
  );
  assert.deepEqual(inferredStates.map((state) => (
    state.type === 'session_state' ? [state.status, state.hookEvent] : [state.type]
  )), [['idle', 'InterruptFallback']]);
});

test('a terminal without the single-Escape policy does not infer an interrupt', async () => {
  const spawned: FakePty[] = [];
  const inferredStates: ServerTransportMessage[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      interruptSettleMs: 10,
      onSessionStateChange: ({ message }) => inferredStates.push(message),
    },
  );

  await manager.create(createOptions({ interruptInputPolicy: 'none' }));
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'UserPromptSubmit',
  }, 'user-a');

  manager.write('terminal-a', 'user-a', 'connection-a', 'surface-a', '\x1b');
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(
    manager.getSessionStateForSession('session-a', 'user-a')?.status,
    'running',
  );
  assert.deepEqual(inferredStates, []);
});

test('PTY Escape fallback does not overwrite a stop hook from the same turn', async () => {
  const spawned: FakePty[] = [];
  const inferredStates: ServerTransportMessage[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      interruptSettleMs: 10,
      onSessionStateChange: ({ message }) => inferredStates.push(message),
    },
  );

  await manager.create(createOptions({ interruptInputPolicy: 'single-escape' }));
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'UserPromptSubmit',
  }, 'user-a');

  manager.write('terminal-a', 'user-a', 'connection-a', 'surface-a', '\x1b');
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'completed',
    hookEvent: 'Stop',
  }, 'user-a');
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(
    manager.getSessionStateForSession('session-a', 'user-a')?.status,
    'completed',
  );
  assert.deepEqual(inferredStates, []);
});

test('PTY Escape fallback keeps running while a background subagent is active', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    { interruptSettleMs: 10 },
  );

  await manager.create(createOptions({ interruptInputPolicy: 'single-escape' }));
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'SubagentStart',
    hasWorkingSubagents: true,
  }, 'user-a');

  manager.write('terminal-a', 'user-a', 'connection-a', 'surface-a', '\x1b');
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(
    manager.getSessionStateForSession('session-a', 'user-a')?.status,
    'running',
  );
});

test('PTY Escape fallback rejects late tool activity but accepts the next prompt', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    { interruptSettleMs: 10 },
  );

  await manager.create(createOptions({ interruptInputPolicy: 'single-escape' }));
  manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'UserPromptSubmit',
  }, 'user-a');
  manager.write('terminal-a', 'user-a', 'connection-a', 'surface-a', '\x1b');
  await new Promise((resolve) => setTimeout(resolve, 25));

  const acceptedLateTool = manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'PostToolUse',
  }, 'user-a');
  assert.equal(acceptedLateTool, false);
  assert.equal(
    manager.getSessionStateForSession('session-a', 'user-a')?.status,
    'idle',
  );

  const acceptedNextPrompt = manager.recordSessionState({
    type: 'session_state',
    sessionId: 'session-a',
    terminalId: 'terminal-a',
    status: 'running',
    hookEvent: 'UserPromptSubmit',
  }, 'user-a');
  assert.equal(acceptedNextPrompt, true);
  assert.equal(
    manager.getSessionStateForSession('session-a', 'user-a')?.status,
    'running',
  );
});

test('native CLI fork rebinds one live PTY from the parent session to the child', async () => {
  const spawned: FakePty[] = [];
  const delivered: ServerTransportMessage[] = [];
  const runtimeStates: Array<{
    sessionId: string;
    terminalId: string;
    userId: string;
    running: boolean;
  }> = [];
  const runtimeRebounds: Array<{
    previousSessionId: string;
    sessionId: string;
    terminalId: string;
    userId: string;
  }> = [];
  const observed: string[] = [];
  const disposed: string[] = [];
  const manager = new TerminalManager(
    (_connectionId, message) => delivered.push(message),
    async () => createFactory(spawned),
    ({ sessionId }) => {
      observed.push(sessionId);
      return () => disposed.push(sessionId);
    },
    {
      onSessionRuntimeStateChange: (state) => runtimeStates.push(state),
      onSessionRuntimeRebound: (state) => runtimeRebounds.push(state),
    },
  );

  await manager.create(createOptions());
  await nextImmediate();

  assert.equal(
    manager.markProviderSessionIdentityBackground(
      'terminal-a',
      'user-a',
      'provider-child',
    ),
    true,
  );
  assert.equal(
    manager.isProviderSessionIdentityBackground('terminal-a', 'user-a', 'provider-child'),
    true,
  );
  assert.equal(manager.getSessionIdForTerminal('terminal-a', 'user-a'), 'session-a');

  assert.equal(
    manager.rebindSession('terminal-a', 'user-a', 'session-a', 'session-child'),
    true,
  );
  await nextImmediate();

  assert.deepEqual([...manager.getActiveSessionIds('user-a')], ['session-child']);
  assert.equal(manager.getSessionIdForTerminal('terminal-a', 'user-a'), 'session-child');
  assert.equal(manager.resolveTerminalId('user-a', 'child-proposal', 'session-child'), 'terminal-a');
  assert.equal(manager.submitSessionInput('session-a', 'user-a', 'old session'), false);
  assert.equal(manager.submitSessionInput('session-child', 'user-a', 'new session'), true);
  assert.deepEqual(spawned[0].writes, ['new session\r']);
  assert.equal(spawned[0].killCount, 0);
  assert.equal(
    manager.activateProviderSessionIdentity(
      'terminal-a',
      'user-a',
      'provider-child',
      'provider-parent',
    ),
    true,
  );
  assert.equal(
    manager.isProviderSessionIdentityBackground('terminal-a', 'user-a', 'provider-child'),
    false,
  );
  assert.equal(
    manager.isProviderSessionIdentityRetired('terminal-a', 'user-a', 'provider-parent'),
    true,
  );
  assert.equal(
    manager.activateProviderSessionIdentity('terminal-a', 'user-a', 'provider-parent'),
    false,
  );
  assert.equal(manager.getSessionIdForTerminal('terminal-a', 'user-a'), 'session-child');
  assert.deepEqual(manager.getSessionReboundsForUser('user-a'), [{
    previousSessionId: 'session-a',
    sessionId: 'session-child',
    terminalId: 'terminal-a',
  }]);
  assert.deepEqual(observed, ['session-a', 'session-child']);
  assert.deepEqual(disposed, ['session-a']);
  assert.deepEqual(runtimeStates, [
    { sessionId: 'session-a', terminalId: 'terminal-a', userId: 'user-a', running: true },
  ]);
  assert.deepEqual(runtimeRebounds, [{
    previousSessionId: 'session-a',
    sessionId: 'session-child',
    terminalId: 'terminal-a',
    userId: 'user-a',
  }]);

  assert.equal(manager.hasOrIsOpening('terminal-a', 'user-a', 'session-a'), false);
  const reservedParentTerminalId = manager.reserveTerminalId(
    'user-a',
    'terminal-a',
    'session-a',
  );
  assert.notEqual(reservedParentTerminalId, 'terminal-a');
  const parentPaneToken = mintPaneToken({
    terminalId: reservedParentTerminalId,
    userId: 'user-a',
    sessionId: 'session-a',
    providerId: 'codex',
  });
  delivered.length = 0;
  await manager.create(createOptions({
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
    paneToken: parentPaneToken,
  }));
  assert.equal(spawned.length, 2, 'opening the parent must not attach to the child PTY');
  const parentStart = delivered.find((message) => message.type === 'terminal_started');
  assert.equal(parentStart?.type, 'terminal_started');
  if (parentStart?.type === 'terminal_started') {
    assert.equal(parentStart.terminalId, reservedParentTerminalId);
    assert.equal(resolvePaneToken(parentPaneToken)?.terminalId, parentStart.terminalId);
  }
  assert.deepEqual(
    manager.getSessionReboundsForUser('user-a'),
    [],
    'a reopened parent must not be rewritten to the child on reconnect',
  );

  await manager.shutdownAll();
});

test('cold attach receives one snapshot boundary followed by monotonic live output', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions());
  spawned[0].emitData('snapshot-marker');
  await nextImmediate();
  delivered.length = 0;

  await manager.create(createOptions({
    terminalId: 'different-client-proposal',
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
  }));

  const targeted = delivered.filter(({ connectionId }) => connectionId === 'connection-b');
  // terminal_grid sits after terminal_started on purpose: the surface starts its
  // reconcile loop on `started` and drops any echo it held from a previous
  // attachment, so an echo sent ahead of it would be discarded unread.
  assert.deepEqual(
    targeted.map(({ message }) => message.type),
    ['terminal_started', 'terminal_grid', 'terminal_snapshot'],
  );
  const snapshot = targeted[2].message;
  assert.equal(snapshot.type, 'terminal_snapshot');
  if (snapshot.type === 'terminal_snapshot') {
    assert.equal(snapshot.seq, 1);
    assert.match(snapshot.data, /snapshot-marker/);
  }

  delivered.length = 0;
  spawned[0].emitData('live-marker');
  await nextImmediate();
  const live = delivered.filter(({ message }) => message.type === 'terminal_output');
  assert.equal(live.length, 2);
  for (const { message } of live) {
    assert.equal(message.type, 'terminal_output');
    if (message.type === 'terminal_output') {
      assert.equal(message.seq, 2);
      assert.equal(message.data, 'live-marker');
    }
  }

  await manager.shutdownAll();
});

test('Codex mobile-to-desktop redraw replaces old history for live and cold surfaces', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  try {
    await manager.create(createOptions({
      cols: 34,
      rows: 8,
      resizeScrollbackPolicy: codexAdapter.getTerminalResizeScrollbackPolicy(),
    }));
    spawned[0].emitData('MOBILE_LAYOUT\r\n' + 'narrow history row\r\n'.repeat(80));
    await nextImmediate();

    await manager.create(createOptions({
      connectionId: 'connection-desktop',
      surfaceId: 'surface-desktop',
      cols: 178,
      rows: 24,
    }));
    const mobileSnapshot = delivered.find(({ connectionId, message }) =>
      connectionId === 'connection-desktop' && message.type === 'terminal_snapshot'
    )?.message;
    assert.equal(mobileSnapshot?.type, 'terminal_snapshot');
    if (mobileSnapshot?.type !== 'terminal_snapshot') return;
    assert.match(mobileSnapshot.data, /MOBILE_LAYOUT/);
    delivered.length = 0;

    manager.resize('terminal-a', 'user-a', 'connection-desktop', 'surface-desktop', 178, 24, true);
    // Codex clears the visible screen AND scrollback before replaying history
    // at the new width. Split ED3 across native PTY chunks as on a real pipe.
    spawned[0].emitData('\x1b[r\x1b[0m\x1b[H\x1b[2J\x1b[');
    spawned[0].emitData('3J\x1b[HDESKTOP_LAYOUT\r\nrewrapped history\r\nPROMPT');
    await nextImmediate();

    const desktopOutput = delivered
      .filter(({ connectionId, message }) => connectionId === 'connection-desktop' && message.type === 'terminal_output')
      .map(({ message }) => message.type === 'terminal_output' ? message.data : '')
      .join('');
    assert.match(desktopOutput, /\x1b\[3J/, 'live surfaces must receive the history replacement clear');

    await manager.create(createOptions({
      connectionId: 'connection-cold',
      surfaceId: 'surface-cold',
      cols: 178,
      rows: 24,
    }));
    const desktopSnapshot = delivered.find(({ connectionId, message }) =>
      connectionId === 'connection-cold' && message.type === 'terminal_snapshot'
    )?.message;
    assert.equal(desktopSnapshot?.type, 'terminal_snapshot');
    if (desktopSnapshot?.type !== 'terminal_snapshot') return;
    assert.equal(desktopSnapshot.cols, 178);
    assert.doesNotMatch(desktopSnapshot.data, /MOBILE_LAYOUT|narrow history row/);
    assert.match(desktopSnapshot.data, /DESKTOP_LAYOUT/);
  } finally {
    await manager.shutdownAll();
  }
});

test('resize redraw cannot erase scrollback even when ED3 is split across PTY chunks', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({
    cols: 40,
    rows: 8,
    resizeScrollbackPolicy: 'preserve-on-ed3',
  }));
  const history = Array.from(
    { length: 80 },
    (_, index) => `ROW_${String(index + 1).padStart(4, '0')}\r\n`,
  ).join('');
  spawned[0].emitData(history);
  await nextImmediate();
  delivered.length = 0;

  manager.resize('terminal-a', 'user-a', 'connection-a', 'surface-a', 24, 8, true);
  spawned[0].emitData('\x1b[');
  manager.resize('terminal-a', 'user-a', 'connection-a', 'surface-a', 26, 8, true);
  spawned[0].emitData('3J\x1b[2J\x1b[HRESIZED_REDRAW');
  await nextImmediate();

  const resizeOutput = delivered
    .filter(({ message }) => message.type === 'terminal_output')
    .map(({ message }) => message.type === 'terminal_output' ? message.data : '')
    .join('');
  assert.doesNotMatch(resizeOutput, /\x1b\[3J/);
  assert.match(resizeOutput, /RESIZED_REDRAW/);

  delivered.length = 0;
  await manager.create(createOptions({
    terminalId: 'different-client-proposal',
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
    cols: 26,
    rows: 8,
  }));

  const snapshot = delivered.find(({ connectionId, message }) =>
    connectionId === 'connection-b' && message.type === 'terminal_snapshot'
  )?.message;
  assert.equal(snapshot?.type, 'terminal_snapshot');
  if (snapshot?.type === 'terminal_snapshot') {
    assert.match(snapshot.data, /ROW_0001/);
    assert.match(snapshot.data, /RESIZED_REDRAW/);
  }

  delivered.length = 0;
  manager.resize('terminal-a', 'user-a', 'connection-b', 'surface-b', 28, 8, true);
  spawned[0].emitData('\x1b[');
  manager.write('terminal-a', 'user-a', 'connection-b', 'surface-b', 'user-input');
  spawned[0].emitData('3J');
  await nextImmediate();
  const resizeClear = delivered
    .filter(({ message }) => message.type === 'terminal_output')
    .map(({ message }) => message.type === 'terminal_output' ? message.data : '')
    .join('');
  assert.doesNotMatch(resizeClear, /\x1b\[3J/);

  delivered.length = 0;
  spawned[0].emitData('\x1b[3J');
  await nextImmediate();
  const explicitClear = delivered
    .filter(({ message }) => message.type === 'terminal_output')
    .map(({ message }) => message.type === 'terminal_output' ? message.data : '')
    .join('');
  assert.match(explicitClear, /\x1b\[3J/);

  await manager.shutdownAll();
});

test('a late exit from an older generation cannot erase its replacement runtime', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const runtimeStates: Array<{
    sessionId: string;
    terminalId: string;
    userId: string;
    running: boolean;
  }> = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
    undefined,
    {
      onSessionRuntimeStateChange: (state) => runtimeStates.push(state),
    },
  );

  await manager.create(createOptions());
  const firstStart = delivered.find(({ message }) => message.type === 'terminal_started')?.message;
  assert.equal(firstStart?.type, 'terminal_started');
  await manager.close('terminal-a', 'user-a');

  delivered.length = 0;
  await manager.create(createOptions());
  const secondStart = delivered.find(({ message }) => message.type === 'terminal_started')?.message;
  assert.equal(secondStart?.type, 'terminal_started');
  if (firstStart?.type === 'terminal_started' && secondStart?.type === 'terminal_started') {
    assert.equal(secondStart.generation, firstStart.generation + 1);
  }
  const runtimeStatesBeforeLateExit = [...runtimeStates];

  spawned[0].emitExit(0);
  assert.deepEqual(runtimeStates, runtimeStatesBeforeLateExit);
  assert.deepEqual(manager.getRuntimeSummary(), { activeCount: 1, sessionCount: 1 });
  spawned[1].emitData('replacement-is-alive');
  await nextImmediate();
  assert.ok(delivered.some(({ message }) =>
    message.type === 'terminal_output' && message.data === 'replacement-is-alive',
  ));

  await manager.shutdownAll();
});

test('session close racing an in-flight spawn leaves no orphan PTY', async () => {
  const spawned: FakePty[] = [];
  const factory = createFactory(spawned);
  let releaseLoader!: () => void;
  const loaderGate = new Promise<void>((resolve) => { releaseLoader = resolve; });
  const manager = new TerminalManager(
    () => {},
    async () => {
      await loaderGate;
      return factory;
    },
  );

  const create = manager.create(createOptions());
  const close = manager.closeSession('session-a', 'user-a');
  releaseLoader();
  await Promise.all([create, close]);

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].killCount, 1);
  assert.deepEqual(manager.getRuntimeSummary(), { activeCount: 0, sessionCount: 0 });
});

test('session observer is installed once and a late disposer runs after terminal close', async () => {
  const spawned: FakePty[] = [];
  const observed: Array<{ sessionId: string; terminalId: string; generation: number }> = [];
  let releaseObserver!: () => void;
  const observerGate = new Promise<void>((resolve) => { releaseObserver = resolve; });
  let disposeCount = 0;
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    async ({ sessionId, terminalId, generation }) => {
      observed.push({ sessionId, terminalId, generation });
      await observerGate;
      return () => { disposeCount += 1; };
    },
  );

  await manager.create(createOptions());
  await manager.create(createOptions({ connectionId: 'connection-b', surfaceId: 'surface-b' }));
  assert.deepEqual(observed, [{ sessionId: 'session-a', terminalId: 'terminal-a', generation: 1 }]);

  await manager.closeSession('session-a', 'user-a');
  assert.equal(disposeCount, 0);
  releaseObserver();
  await nextImmediate();

  assert.equal(disposeCount, 1);
  assert.equal(spawned[0].killCount, 1);
});

test('host shutdown counts and drains an in-flight spawn before returning', async () => {
  const spawned: FakePty[] = [];
  const factory = createFactory(spawned);
  let releaseLoader!: () => void;
  const loaderGate = new Promise<void>((resolve) => { releaseLoader = resolve; });
  const manager = new TerminalManager(
    () => {},
    async () => {
      await loaderGate;
      return factory;
    },
  );

  const create = manager.create(createOptions());
  assert.deepEqual(manager.getRuntimeSummary(), { activeCount: 1, sessionCount: 1 });
  const shutdown = manager.shutdownAll();
  releaseLoader();
  await Promise.all([create, shutdown]);

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].killCount, 1);
  assert.deepEqual(manager.getRuntimeSummary(), { activeCount: 0, sessionCount: 0 });
});

test('PTY exit during cold snapshot still delivers fallback snapshot before exit', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const factory: TerminalPtyFactory = {
    spawn() {
      const pty = new FakePty();
      spawned.push(pty);
      queueMicrotask(() => {
        pty.emitData('last-output-before-exit');
        setTimeout(() => pty.emitExit(7), 0);
      });
      return pty;
    },
  };
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => factory,
  );

  await manager.create(createOptions());
  const targeted = delivered
    .filter(({ connectionId }) => connectionId === 'connection-a')
    .map(({ message }) => message);
  const snapshotIndex = targeted.findIndex((message) => message.type === 'terminal_snapshot');
  const exitIndex = targeted.findIndex((message) => message.type === 'terminal_exit');
  assert.ok(snapshotIndex >= 0);
  assert.ok(exitIndex > snapshotIndex, JSON.stringify(targeted));
  const snapshot = targeted[snapshotIndex];
  assert.equal(snapshot.type, 'terminal_snapshot');
  if (snapshot.type === 'terminal_snapshot') {
    assert.match(snapshot.data, /last-output-before-exit/);
  }
  const exit = targeted[exitIndex];
  assert.equal(exit.type, 'terminal_exit');
  if (exit.type === 'terminal_exit') assert.equal(exit.exitCode, 7);
  assert.deepEqual(manager.getRuntimeSummary(), { activeCount: 0, sessionCount: 0 });
});

test('spawn and resize clamp hostile terminal dimensions', async () => {
  const spawned: FakePty[] = [];
  let spawnDimensions: { cols: number; rows: number } | null = null;
  const factory: TerminalPtyFactory = {
    spawn(_command, _args, options) {
      spawnDimensions = { cols: options.cols, rows: options.rows };
      const pty = new FakePty();
      spawned.push(pty);
      return pty;
    },
  };
  const manager = new TerminalManager(() => {}, async () => factory);
  await manager.create(createOptions({ cols: Number.MAX_SAFE_INTEGER, rows: Number.POSITIVE_INFINITY }));
  assert.deepEqual(spawnDimensions, { cols: 1_000, rows: 24 });

  manager.resize('terminal-a', 'user-a', 'connection-a', 'surface-a', 99_999, 99_999, true);
  assert.deepEqual(spawned[0].resizes.at(-1), { cols: 1_000, rows: 500 });
  await manager.shutdownAll();
});

test('claiming an already-sized viewport does not send a redundant PTY resize', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(() => {}, async () => createFactory(spawned));

  await manager.create(createOptions({ cols: 100, rows: 30 }));
  manager.resize('terminal-a', 'user-a', 'connection-a', 'surface-a', 100, 30, true);
  assert.deepEqual(spawned[0].resizes, []);

  manager.resize('terminal-a', 'user-a', 'connection-a', 'surface-a', 120, 40, true);
  assert.deepEqual(spawned[0].resizes, [{ cols: 120, rows: 40 }]);
  await manager.shutdownAll();
});

test('cold attach snapshots the source grid before the destination fit and forces a repaint', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({ cols: 100, rows: 30 }));
  delivered.length = 0;
  await manager.create(createOptions({
    terminalId: 'reattach-proposal',
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
    cols: 140,
    rows: 45,
  }));

  assert.deepEqual(spawned[0].resizes, [], 'attach must not reflow the source before snapshot');
  const snapshot = delivered.find(({ connectionId, message }) => (
    connectionId === 'connection-b' && message.type === 'terminal_snapshot'
  ))?.message;
  assert.equal(snapshot?.type, 'terminal_snapshot');
  if (snapshot?.type === 'terminal_snapshot') {
    assert.deepEqual({ cols: snapshot.cols, rows: snapshot.rows }, { cols: 100, rows: 30 });
  }

  manager.resize('terminal-a', 'user-a', 'connection-b', 'surface-b', 140, 45, false, true);
  manager.resize('terminal-a', 'user-a', 'connection-b', 'surface-b', 140, 45, false, true);
  assert.deepEqual(spawned[0].resizes, [
    { cols: 140, rows: 45 },
    { cols: 140, rows: 45 },
  ]);
  assert.equal(
    spawned[0].killSignals.filter((signal) => signal === 'SIGWINCH').length,
    process.platform === 'win32' ? 0 : 2,
  );
  await manager.shutdownAll();
});

test('attach echoes the grid the PTY is actually on, not the one requested', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({ cols: 100, rows: 30 }));
  delivered.length = 0;
  await manager.create(createOptions({
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
    cols: 140,
    rows: 45,
  }));

  const grid = delivered.find(({ connectionId, message }) => (
    connectionId === 'connection-b' && message.type === 'terminal_grid'
  ))?.message;
  assert.equal(grid?.type, 'terminal_grid');
  if (grid?.type === 'terminal_grid') {
    // The attaching pane asked for 140x45; the PTY is still on the grid it was
    // spawned at. Without being told which, the surface cannot tell a stale PTY
    // from one that already agrees, and its snapshot replay is about to arrive
    // at that same stale grid.
    assert.deepEqual({ cols: grid.cols, rows: grid.rows }, { cols: 100, rows: 30 });
    assert.equal(grid.accepted, true);
  }

  await manager.shutdownAll();
});

test('a resize is answered with the grid the PTY applied', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({ cols: 100, rows: 30 }));
  delivered.length = 0;
  manager.resize('terminal-a', 'user-a', 'connection-a', 'surface-a', 140, 45);

  const grid = delivered.find(({ message }) => message.type === 'terminal_grid')?.message;
  assert.equal(grid?.type, 'terminal_grid');
  if (grid?.type === 'terminal_grid') {
    assert.deepEqual({ cols: grid.cols, rows: grid.rows }, { cols: 140, rows: 45 });
    assert.equal(grid.accepted, true);
  }

  await manager.shutdownAll();
});

test('a surface that lost the viewport is told its resize went nowhere', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({ cols: 100, rows: 30 }));
  await manager.create(createOptions({
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
    cols: 140,
    rows: 45,
  }));
  delivered.length = 0;
  spawned[0].resizes.length = 0;

  manager.resize('terminal-a', 'user-a', 'connection-a', 'surface-a', 200, 60);

  assert.deepEqual(spawned[0].resizes, [], 'a non-owner must not move the PTY');
  const grid = delivered.find(({ connectionId, message }) => (
    connectionId === 'connection-a' && message.type === 'terminal_grid'
  ))?.message;
  assert.equal(grid?.type, 'terminal_grid');
  if (grid?.type === 'terminal_grid') {
    // Silence here is what let a surface keep rendering against a grid it never
    // got: it has to hear that it lost, so it can stop instead of settling.
    assert.equal(grid.accepted, false);
    assert.deepEqual({ cols: grid.cols, rows: grid.rows }, { cols: 100, rows: 30 });
  }

  await manager.shutdownAll();
});

test('PTY spawn normalizes inherited color opt-outs at the manager boundary', async () => {
  let spawnEnv: NodeJS.ProcessEnv | null = null;
  const factory: TerminalPtyFactory = {
    spawn(_command, _args, options) {
      spawnEnv = options.env;
      return new FakePty();
    },
  };
  const manager = new TerminalManager(() => {}, async () => factory);

  await manager.create(createOptions({
    launchEnv: {
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      CLICOLOR: '0',
    },
  }));

  assert.ok(spawnEnv);
  assert.equal(spawnEnv.NO_COLOR, undefined);
  assert.equal(spawnEnv.FORCE_COLOR, undefined);
  assert.equal(spawnEnv.CLICOLOR, undefined);
  assert.equal(spawnEnv.TERM, 'xterm-256color');
  assert.equal(spawnEnv.COLORTERM, 'truecolor');
  assert.equal(spawnEnv.TERM_PROGRAM, 'Tessera');

  await manager.shutdownAll();
});

test('agent PTY startup answers color probes before forwarding renderer output', async () => {
  const delivered: ServerTransportMessage[] = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (_connectionId, message) => delivered.push(message),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({
    launchSpec: { program: 'claude' },
    appearance: {
      mode: 'light',
      foreground: '#25282b',
      background: '#fafaf9',
    },
  }));
  delivered.length = 0;

  spawned[0].emitData('\x1b]10;?\x1b\\\x1b]11;?\x1b\\ready');
  await nextImmediate();

  assert.deepEqual(spawned[0].writes, [
    '\x1b]10;rgb:2525/2828/2b2b\x1b\\',
    '\x1b]11;rgb:fafa/fafa/f9f9\x1b\\',
  ]);
  assert.deepEqual(
    delivered.filter((message) => message.type === 'terminal_output')
      .map((message) => message.type === 'terminal_output' ? message.data : ''),
    ['ready'],
  );

  await manager.shutdownAll();
});

test('subscribed agent PTY receives live terminal color-scheme updates', async () => {
  const delivered: ServerTransportMessage[] = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (_connectionId, message) => delivered.push(message),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({
    launchSpec: { program: 'claude' },
    providerId: 'claude-code',
    appearanceChangePolicy: 'live',
    appearance: {
      mode: 'light',
      foreground: '#25282b',
      background: '#fafaf9',
    },
  }));
  await manager.create(createOptions({
    terminalId: 'second-surface-proposal',
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
    appearance: {
      mode: 'light',
      foreground: '#25282b',
      background: '#fafaf9',
    },
  }));
  delivered.length = 0;

  spawned[0].emitData('\x1b[?2031h');
  manager.setAppearance(
    'terminal-a',
    'user-a',
    'connection-a',
    'surface-a',
    { mode: 'dark', foreground: '#e3e9ed', background: '#161616' },
  );

  assert.deepEqual(spawned[0].writes, [
    '\x1b[?997;2n',
    '\x1b[?997;1n',
  ]);
  assert.ok(delivered.some((message) => (
    message.type === 'terminal_appearance'
    && message.appearance.mode === 'dark'
    && message.restartRequired === false
  )));
  assert.equal(
    delivered.filter((message) => (
      message.type === 'terminal_appearance'
      && message.appearance.mode === 'dark'
    )).length,
    2,
  );

  await manager.shutdownAll();
});

test('running Codex keeps its launch appearance and requests restart when it cannot subscribe', async () => {
  const delivered: ServerTransportMessage[] = [];
  const spawned: FakePty[] = [];
  let resumable = false;
  const manager = new TerminalManager(
    (_connectionId, message) => delivered.push(message),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({
    launchSpec: { program: 'codex' },
    providerId: 'codex',
    appearanceChangePolicy: 'restart',
    canRestartForAppearance: () => resumable,
    appearance: {
      mode: 'light',
      foreground: '#25282b',
      background: '#fafaf9',
    },
  }));
  delivered.length = 0;

  manager.setAppearance(
    'terminal-a',
    'user-a',
    'connection-a',
    'surface-a',
    { mode: 'dark', foreground: '#e3e9ed', background: '#161616' },
  );

  assert.deepEqual(spawned[0].writes, []);
  assert.ok(delivered.some((message) => (
    message.type === 'terminal_appearance'
    && message.appearance.mode === 'light'
    && message.restartRequired === true
    && message.restartAllowed === false
  )));

  delivered.length = 0;
  resumable = true;
  manager.refreshAppearanceRestartAvailability('session-a', 'user-a');
  assert.ok(delivered.some((message) => (
    message.type === 'terminal_appearance'
    && message.restartRequired === true
    && message.restartAllowed === true
  )));

  await manager.shutdownAll();
});

test('cold-attached Codex surface is told when its requested mode needs a restart', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({
    launchSpec: { program: 'codex' },
    providerId: 'codex',
    appearanceChangePolicy: 'restart',
    canRestartForAppearance: () => true,
    appearanceRestartIntent: { kind: 'codex-slash', commandInput: '/resume' },
    appearance: {
      mode: 'light',
      foreground: '#25282b',
      background: '#fafaf9',
    },
  }));
  delivered.length = 0;

  await manager.create(createOptions({
    terminalId: 'different-client-proposal',
    connectionId: 'connection-b',
    surfaceId: 'surface-b',
    appearance: {
      mode: 'dark',
      foreground: '#e3e9ed',
      background: '#161616',
    },
  }));

  assert.ok(delivered.some(({ connectionId, message }) => (
    connectionId === 'connection-b'
    && message.type === 'terminal_appearance'
    && message.appearance.mode === 'light'
    && message.restartRequired === true
    && message.restartAllowed === true
    && message.restartIntent?.kind === 'codex-slash'
  )));

  await manager.shutdownAll();
});

test('a wedged headless model cannot freeze reattach: fallback snapshot then live output', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const deadline = (label: string) => new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(label)), 1_000);
  });
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
    undefined,
    {
      snapshotTimeoutMs: 25,
      // A parser write whose completion callback never fires leaves the
      // model's write chain pending forever — snapshot() then never settles.
      createHeadlessModel: () => ({
        write: () => {},
        resize: () => {},
        snapshot: () => new Promise(() => {}),
        dispose: () => {},
      }),
    },
  );

  await Promise.race([manager.create(createOptions()), deadline('initial attach froze')]);
  spawned[0].emitData('history-before-park\r\n');
  await nextImmediate();

  delivered.length = 0;
  await Promise.race([
    manager.create(createOptions({
      connectionId: 'connection-b',
      surfaceId: 'surface-b',
      cols: 140,
      rows: 45,
    })),
    deadline('reattach froze waiting for the wedged model snapshot'),
  ]);

  const snapshot = delivered.find(({ connectionId, message }) => (
    connectionId === 'connection-b' && message.type === 'terminal_snapshot'
  ))?.message;
  assert.equal(snapshot?.type, 'terminal_snapshot');
  if (snapshot?.type === 'terminal_snapshot') {
    assert.equal(snapshot.fallback, true, 'wedged model must degrade to the raw fallback snapshot');
    assert.match(snapshot.data, /history-before-park/);
    assert.deepEqual(
      { cols: snapshot.cols, rows: snapshot.rows },
      { cols: 100, rows: 30 },
      'fallback bytes must replay at the grid that produced them',
    );
  }

  delivered.length = 0;
  spawned[0].emitData('live-after-reattach');
  await nextImmediate();
  const liveForB = delivered
    .filter(({ connectionId, message }) => (
      connectionId === 'connection-b' && message.type === 'terminal_output'
    ))
    .map(({ message }) => (message.type === 'terminal_output' ? message.data : ''))
    .join('');
  assert.match(liveForB, /live-after-reattach/, 'live output must resume after the fallback snapshot');
});

test('a provider-detected conversation reset is reported once per bound session', async () => {
  const spawned: FakePty[] = [];
  const resets: Array<{ terminalId: string; userId: string }> = [];
  const manager = new TerminalManager(
    () => {},
    async () => createFactory(spawned),
    undefined,
    {
      onTerminalConversationReset: (state) => resets.push(state),
      createHeadlessModel: () => {
        let text = '';
        return {
          write: (data: string) => { text += data; },
          resize: () => {},
          snapshot: async () => ({ data: '', cols: 100, rows: 30, alternateScreen: false }),
          readVisibleText: () => text,
          dispose: () => {},
        };
      },
    },
  );

  await manager.create(createOptions({
    terminalId: 'terminal-reset',
    sessionId: 'session-reset',
    providerId: 'codex',
    detectConversationReset: ({ visibleText, currentProviderSessionId }) =>
      visibleText.includes(`codex resume ${currentProviderSessionId}`),
  }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

  // Nothing is bound yet: an empty PTY has no conversation to fork away from.
  spawned[0].emitData('To continue this session, run codex resume rollout-1\r\n');
  await settle();
  assert.deepEqual(resets, []);

  manager.activateProviderSessionIdentity('terminal-reset', 'user-a', 'rollout-1');
  spawned[0].emitData('To continue this session, run codex resume rollout-1\r\n');
  await settle();
  assert.deepEqual(resets, [{ terminalId: 'terminal-reset', userId: 'user-a' }]);

  // The same screen must not fork again while it stays on screen.
  spawned[0].emitData('more output\r\n');
  await settle();
  assert.equal(resets.length, 1);
});

test('startup device queries are answered by the server and never reach the browser', async () => {
  const delivered: Array<{ connectionId: string; message: ServerTransportMessage }> = [];
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    (connectionId, message) => delivered.push({ connectionId, message }),
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({ terminalId: 'terminal-query', sessionId: 'session-query' }));
  delivered.length = 0;

  // The opening burst codex writes before it draws anything.
  spawned[0].emitData('\x1b[?2004h\x1b[6n\x1b[?u\x1b[c\x1b[?2026hframe');
  // The cursor report waits for the model to finish parsing what came before it.
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Answered locally, so the querying program never waits on a WS round trip.
  assert.deepEqual(spawned[0].writes, ['\x1b[1;1R', '\x1b[?1;2c']);

  const output = delivered
    .filter(({ message }) => message.type === 'terminal_output')
    .map(({ message }) => (message.type === 'terminal_output' ? message.data : ''))
    .join('');
  // The browser must not see the queries it would otherwise answer late, but
  // everything else — including the kitty query we leave alone — passes through.
  assert.doesNotMatch(output, /\x1b\[6n/);
  assert.doesNotMatch(output, /\x1b\[c/);
  assert.equal(output, '\x1b[?2004h\x1b[?u\x1b[?2026hframe');
});

test('a cursor report reflects where the program actually left the cursor', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(
    () => undefined,
    async () => createFactory(spawned),
  );

  await manager.create(createOptions({ terminalId: 'terminal-cursor', sessionId: 'session-cursor' }));

  spawned[0].emitData('\x1b[5;9Hplaced\x1b[6n');
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Row 5, column 9 plus the six characters written there.
  assert.deepEqual(spawned[0].writes, ['\x1b[5;15R']);
});


test('closing Peek during a chat submission retains its preview-created runtime', async () => {
  const spawned: FakePty[] = [];
  const manager = new TerminalManager(() => {}, async () => createFactory(spawned), undefined, {
    semanticPromptSubmitDelayMs: 20,
  });
  await manager.startDetached({ ...createOptions(), previewOwnerToken: 'peek-owner' });
  manager.recordSessionState({
    type: 'session_state', sessionId: 'session-a', terminalId: 'terminal-a',
    status: 'completed', hookEvent: 'Stop', stateAt: 100,
  }, 'user-a');
  const submission = manager.submitSessionChatPrompt('session-a', 'user-a', 'continue work', 'peek-submit');
  const outcome = submission.then(() => true, () => false);
  await manager.releasePreview('terminal-a', 'user-a', 'session-a', 'peek-owner');
  assert.equal(await outcome, true);
  assert.equal(spawned[0].killCount, 0);
  await manager.close('terminal-a', 'user-a');
});

test('workspace video goes only to the attached phone that submitted input', async () => {
  const recipients: string[] = [];
  const manager = new TerminalManager((connection, message) => {
    if (message.type === 'terminal_video') recipients.push(connection);
  }, async () => createFactory([]));
  await manager.create(createOptions({}));
  await manager.create(createOptions({ connectionId: 'desktop', surfaceId: 'desktop-panel' }));
  manager.write('terminal-a', 'user-a', 'connection-a', 'surface-a', '\r');
  manager.write('terminal-a', 'user-a', 'desktop', 'desktop-panel', '\r');
  assert.equal(manager.showWorkspaceVideo('session-a', 'user-a', 'surface-a', 'a.mp4'), true);
  assert.deepEqual(recipients, ['connection-a']);
  manager.detach('terminal-a', 'user-a', 'connection-a', 'surface-a');
  assert.equal(manager.showWorkspaceVideo('session-a', 'user-a', 'surface-a', 'a.mp4'), false);
  await manager.close('terminal-a', 'user-a');
});
