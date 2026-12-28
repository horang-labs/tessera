// What a phone gives up to chrome around a Session: tabs of Sessions that ended
// elsewhere must not pile up as "New Tab", the Session header must share the tab
// bar's row, and the terminal input bar must start folded.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { launchPhoneBrowser } from './helpers/phone-browser.mjs';
import { PHONE_VIEWPORT, createPhoneContext } from './helpers/phone-viewport.mjs';

const USER_ID = 'e2e-browser-user';
const shots = process.env.TESSERA_E2E_SCREENSHOT_DIR ?? null;
const tempRoot = path.join(os.homedir(), 'tmp');
await fs.mkdir(tempRoot, { recursive: true });
const dataDir = await fs.mkdtemp(path.join(tempRoot, 'tessera-phone-chrome-'));
const projectDir = path.join(dataDir, 'demo-project');
await fs.mkdir(projectDir);
if (shots) await fs.mkdir(shots, { recursive: true });
await fs.writeFile(path.join(dataDir, 'users.json'), JSON.stringify({
  users: [{ id: USER_ID, username: 'e2e', passwordHash: 'unused', createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() }],
}));

const port = await reservePort();
const origin = `http://127.0.0.1:${port}`;
let secret = '';
let output = '';
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(TESSERA_|CLAUDE_CODE_|CLAUDECODE|ELECTRON_)/.test(key)));
const server = spawn(process.execPath, ['./node_modules/.bin/tsx', 'server.ts'], {
  cwd: path.resolve(new URL('..', import.meta.url).pathname),
  detached: true,
  env: { ...env, HOST: '127.0.0.1', PORT: String(port), NODE_ENV: 'development', TESSERA_DATA_DIR: dataDir, TESSERA_ELECTRON_RUNTIME: '1', LOG_LEVEL: 'error' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
for (const stream of [server.stdout, server.stderr]) {
  stream.on('data', (chunk) => { output = `${output}${chunk}`.slice(-10_000); });
}

let browser;
try {
  await waitForServer();
  await api('PUT', '/api/settings', { agentEnvironment: 'wsl' });
  await api('POST', '/api/projects', { folderPath: projectDir });
  const open = await createSession('살아있는 세션 제목이 꽤 길다');
  const archived = await createSession('보관한 세션');
  await api('PATCH', `/api/sessions/${archived}/archive`, { archived: true });

  // Compile the lookup route now, so the wait below measures the app and not the dev server.
  await fetch(`${origin}/api/sessions/${open}`, { headers: { 'x-tessera-app-secret': secret } });

  browser = await launchPhoneBrowser();
  const context = await createPhoneContext(browser, { extraHTTPHeaders: { 'x-tessera-app-secret': secret } });
  const key = await fs.readFile(path.join(dataDir, 'auth', 'private.pem'), 'utf8');
  await context.addCookies([{
    name: 'jwt', domain: '127.0.0.1', path: '/', sameSite: 'Lax',
    value: jwt.sign({ sub: USER_ID, username: 'e2e', iss: 'tessera', aud: 'tessera-users' }, key, { algorithm: 'RS256', expiresIn: 3600 }),
  }]);
  // What this phone saved before the Sessions ended somewhere else.
  await context.addInitScript((store) => {
    if (!localStorage.getItem('tessera-tab-store')) localStorage.setItem('tessera-tab-store', store);
  }, JSON.stringify(tabStore([open, archived, 'deleted-1', 'deleted-2', 'deleted-3'])));
  const page = await context.newPage();
  await page.goto(`${origin}/chat`, { waitUntil: 'load', timeout: 90_000 });
  await page.addStyleTag({ content: '[data-agentation-root], nextjs-portal { display: none !important; }' });
  await page.getByTestId('chat-layout').waitFor({ timeout: 60_000 });
  await page.getByTestId('terminal-input-bar').waitFor({ timeout: 30_000 });
  await page.locator('.xterm-screen').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  await shot(page, '01-opened-folded');

  await page.getByTestId('tab-list-trigger').tap();
  await page.getByTestId('tab-list-popover').waitFor();
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="tab-list-item"]').length === 1,
    null, { timeout: 10_000 },
  ).catch(() => undefined);
  await shot(page, '02-tab-list');
  assert.equal(await page.getByTestId('tab-list-item').count(), 1, 'only the live Session keeps a tab');
  await page.getByTestId('tab-list-trigger').tap();
  await page.getByTestId('tab-list-popover').waitFor({ state: 'detached' });

  assert.equal(await page.getByTestId('panel-title-drag-handle').count(), 0, 'the header must not keep its own row');
  const bar = await page.getByTestId('tab-bar').boundingBox();
  assert.ok(bar.height <= 46, `the one row is ${bar.height}px tall`);
  for (const id of ['terminal-view-toggle', 'header-more-button', 'tab-list-trigger']) {
    const box = await page.getByTestId(id).boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44, `${id} is ${box.width}x${box.height}`);
    assert.ok(box.y >= bar.y && box.y + box.height <= bar.y + bar.height + 1, `${id} left the row`);
    assert.ok(box.x + box.width <= PHONE_VIEWPORT.width + 1, `${id} is off screen`);
  }
  assert.equal(await page.getByTestId('tab-bar-add').isVisible(), false);

  const terminalHeight = async () => (await page.locator('.xterm-screen').first().boundingBox()).height;
  const folded = await terminalHeight();
  await page.getByTestId('terminal-input-bar-toggle').tap();
  await page.waitForTimeout(700);
  await shot(page, '03-input-raised');
  assert.ok(await terminalHeight() < folded, 'raising the bar takes rows from the terminal');
  await page.getByTestId('terminal-input-bar-toggle').tap();
  await page.waitForTimeout(700);
  await shot(page, '04-input-lowered');
  assert.equal(await terminalHeight(), folded, 'lowering the bar gives them back');

  // A draft survives folding, and the field empties only once the PTY took the text.
  const input = page.getByTestId('terminal-input-bar-textarea');
  await page.getByTestId('terminal-input-bar-toggle').tap();
  await input.fill('hello from phone');
  await page.getByTestId('terminal-input-bar-toggle').tap();
  await page.getByTestId('terminal-input-bar-toggle').tap();
  assert.equal(await input.inputValue(), 'hello from phone');
  await page.getByTestId('terminal-input-bar-send').tap();
  await page.waitForTimeout(1_500);
  await shot(page, '04b-text-sent');
  assert.equal(await input.inputValue(), '', 'the text was delivered to the PTY');
  await page.getByTestId('terminal-input-bar-key-backspace').tap();
  assert.equal(await page.getByTestId('terminal-input-bar-error').count(), 0);
  await page.getByTestId('terminal-input-bar-toggle').tap();

  await page.getByTestId('header-more-button').tap();
  await page.getByTestId('task-context-menu').waitFor();
  await shot(page, '05-session-menu');
  await page.getByTestId('ctx-rename').tap();
  await page.locator('input:focus').waitFor();
  await shot(page, '06-rename-brings-row-back');
  await page.keyboard.press('Escape');

  await page.getByTestId('terminal-view-toggle').tap();
  await page.getByTestId('terminal-chat-overlay').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(500);
  await shot(page, '07-chat-view');
  await page.getByTestId('terminal-view-toggle').tap();
  await page.getByTestId('terminal-chat-overlay').waitFor({ state: 'detached' });

  await page.getByTestId('tab-list-trigger').tap();
  await page.getByTestId('tab-list-new-tab').tap();
  await page.getByTestId('tab-bar-add').waitFor({ state: 'visible' });
  await page.waitForTimeout(500);
  await shot(page, '08-new-tab-gets-plus-back');
  assert.equal(await page.getByTestId('header-more-button').count(), 0, 'an empty tab has no Session actions');
  await page.getByTestId('tab-list-trigger').tap();
  assert.equal(await page.getByTestId('tab-list-item').count(), 2);
  await shot(page, '09-tab-list-after-new-tab');
  console.log('phone-session-chrome passed');
} catch (error) {
  if (output) process.stderr.write(`\n--- server ---\n${output.slice(-3000)}\n`);
  throw error;
} finally {
  await browser?.close().catch(() => undefined);
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* already gone */ }
  await Promise.race([
    new Promise((resolve) => { if (server.exitCode !== null) resolve(); else server.once('exit', resolve); }),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function tabStore(sessionIds) {
  const tabs = sessionIds.map((sessionId, index) => ({
    id: `tab-${index}`,
    projectDir: null,
    title: null,
    isPreview: false,
    snapshot: {
      layout: { type: 'leaf', panelId: `panel-${index}` },
      panels: { [`panel-${index}`]: { id: `panel-${index}`, sessionId } },
      activePanelId: `panel-${index}`,
    },
  }));
  return {
    version: 3, currentProjectDir: projectDir, activeTabId: 'tab-0', projects: {},
    global: { tabs, activeTabId: 'tab-0', lruTabIds: ['tab-0'] },
  };
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

async function createSession(title) {
  const body = await api('POST', '/api/sessions', {
    workDir: projectDir, parentProjectId: projectDir, providerId: 'claude-code',
    executionMode: 'pty', title, hasCustomTitle: true,
  });
  return body.sessionId ?? body.session?.id ?? body.id;
}

async function api(method, pathname, body) {
  const response = await fetch(`${origin}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-tessera-app-secret': secret, origin },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${pathname}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const { port: free } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return free;
}

async function waitForServer() {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    assert.equal(server.exitCode, null, 'the server exited early');
    try {
      secret = (await fs.readFile(path.join(dataDir, 'auth', 'app-secret'), 'utf8')).trim();
      if ((await fetch(`${origin}/api/settings`, { headers: { 'x-tessera-app-secret': secret } })).ok) return;
    } catch { /* still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('the server did not start');
}
