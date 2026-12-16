import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { spawnCli } from '../src/lib/cli/spawn-cli';

// A write that races the child's death surfaces as an 'error' event on stdin.
// Unhandled, that is an uncaughtException, which shuts the whole server down.
test('a failed stdin write to a spawned CLI does not escape as an uncaught exception', async () => {
  const child = spawnCli(
    process.execPath,
    ['-e', "require('fs').closeSync(0); process.stdout.write('closed'); setTimeout(() => {}, 30_000)"],
    { stdio: ['pipe', 'pipe', 'pipe'] },
    'wsl',
  );
  try {
    await once(child.stdout!, 'data');
    const error = await new Promise<NodeJS.ErrnoException | null | undefined>((resolve) => {
      child.stdin!.write('late request\n', resolve);
    });
    assert.ok(error, 'the write must really fail for this test to mean anything');
    // 'error' is emitted after the write callback; give it a turn to escape.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(child.exitCode, null, 'the child lifecycle is left to its owner');
  } finally {
    child.kill('SIGKILL');
  }
});

test('a CLI spawned without a stdin pipe is returned unchanged', async () => {
  const child = spawnCli(process.execPath, ['-e', ''], { stdio: 'ignore' }, 'wsl');
  assert.equal(child.stdin, null);
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
});
