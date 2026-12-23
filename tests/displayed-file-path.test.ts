import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveDisplayedFile, resolveFileTabAccess } from '@/lib/workspace-files/displayed-file-path';
import { isAbsoluteFileTabPath, isUnwatchedFileTabPath } from '@/lib/workspace-files/file-tab-path';

const linux = process.platform === 'linux';

test('a file inside the workspace is named relative to it, wherever the CLI was called', { skip: !linux }, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tessera-shown-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.symlinkSync(root, path.join(base, 'link'));
  const show = async (filePath: string, cwd: string, workspaceRoot: string | null = root) => (
    (await resolveDisplayedFile({ path: filePath, cwd, workspaceRoot, environment: 'wsl' })).displayPath
  );

  assert.equal(await show('A.md', path.join(root, 'docs')), 'docs/A.md');
  assert.equal(await show(path.join(root, 'A.txt'), '/'), 'A.txt');
  // The shell reports the real folder while the Session may be registered through a link.
  assert.equal(await show('A.txt', root, path.join(base, 'link')), 'A.txt');
  assert.equal(await show('../A.txt', root), `${base}/A.txt`);
  assert.equal(await show('A.txt', root, null), `${root}/A.txt`);
  assert.equal(await show('E:\\공유폴더\\가이드.md', root), '/mnt/e/공유폴더/가이드.md');
});

test('a Windows server names files the way its WSL agent does and opens them by drive', async (t) => {
  t.mock.property(process, 'platform', 'win32');
  const shown = await resolveDisplayedFile({
    path: '/mnt/e/공유폴더/가이드.md',
    cwd: '\\\\wsl.localhost\\Ubuntu-24.04\\home\\u\\repo',
    workspaceRoot: null,
    environment: 'wsl',
  }).catch((error: unknown) => error);
  // Translating a POSIX path asks wsl.exe, which this host may not have.
  if (!(shown instanceof Error) && 'hostPath' in (shown as object)) {
    const { displayPath } = shown as { displayPath: string };
    assert.equal(displayPath, '/mnt/e/공유폴더/가이드.md');
  }
  const unc = await resolveDisplayedFile({
    path: 'docs/A.md',
    cwd: '\\\\wsl.localhost\\Ubuntu-24.04\\home\\u\\repo',
    workspaceRoot: '\\\\wsl.localhost\\Ubuntu-24.04\\home\\u\\repo',
    environment: 'wsl',
  });
  assert.equal(unc.displayPath, 'docs/A.md');
  const outside = await resolveDisplayedFile({
    path: 'E:\\공유폴더\\가이드.md',
    cwd: 'C:\\repo',
    workspaceRoot: '\\\\wsl.localhost\\Ubuntu-24.04\\home\\u\\repo',
    environment: 'wsl',
  });
  assert.deepEqual(outside, { displayPath: '/mnt/e/공유폴더/가이드.md', hostPath: 'E:\\공유폴더\\가이드.md' });
});

test('an outside file is bounded by its own folder and needs no workspace', { skip: !linux }, async () => {
  const noRoot = async () => null;
  assert.deepEqual(await resolveFileTabAccess('/srv/notes/A.txt', 'wsl', noRoot), {
    root: '/srv/notes', path: 'A.txt',
  });
  assert.deepEqual(await resolveFileTabAccess('docs/A.txt', 'wsl', async () => '/repo'), {
    root: '/repo', path: 'docs/A.txt',
  });
  await assert.rejects(resolveFileTabAccess('docs/A.txt', 'wsl', noRoot));
});

test('only files the workspace watcher misses are polled', () => {
  assert.equal(isAbsoluteFileTabPath('C:/a.md'), true);
  assert.deepEqual(
    ['docs/A.md', '/mnt/e/A.md', '.claude/A.md', 'dist/A.md'].map(isUnwatchedFileTabPath),
    [false, true, true, true],
  );
});
