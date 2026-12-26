// The active Session's row is brought into view, and a tab mixing Projects stays out of the others.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { addBrowserAuthCookie, seedBrowserUser, startDevServer } from './helpers/dev-server.mjs';

const run = promisify(execFile);
const root = await fs.mkdtemp(path.join(os.homedir(), 'tmp', 'tessera-sidebar-reveal-'));
const shots = process.env.QA_SCREENSHOT_DIR;
const dirs = Object.fromEntries(['alpha', 'beta', 'gamma'].map((name) => [name, path.join(root, name)]));
const sessions = { alpha: [], beta: [], gamma: [] };
let server;
let browser;
let page;
let step = 0;

async function api(pathname, method, body) {
  const response = await fetch(`${server.origin}${pathname}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-tessera-app-secret': server.appSecret,
      origin: server.origin,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(response.ok, `${pathname}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function shot(name) {
  step += 1;
  if (shots) await page.screenshot({ path: path.join(shots, `${String(step).padStart(2, '0')}-${name}.png`) });
}

const strip = (name) => page.locator(`[data-testid="project-strip-${dirs[name]}"]`).click();
const row = (id) => page.locator(`[data-testid="sidebar-scroll-area"] [data-session-range-id="${id}"]`);
const tabFor = (title) => page.getByTestId('tab-item').filter({ hasText: title });

async function isOnScreen(id) {
  return row(id).evaluateAll((rows) => rows.some((element) => {
    const area = element.closest('[data-testid="sidebar-scroll-area"]').getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    return rect.top >= area.top && rect.bottom <= area.bottom;
  }));
}
async function expectOnScreen(id, message) {
  for (let i = 0; i < 150; i += 1) {
    if (await isOnScreen(id)) return;
    await page.waitForTimeout(100);
  }
  await shot(`FAILED-${message.replaceAll(' ', '-')}`);
  assert.fail(message);
}
const scrollTop = () => page.getByTestId('sidebar-scroll-area').evaluate((area) => area.scrollTop);
const scrollToTop = () => page.getByTestId('sidebar-scroll-area').evaluate((area) => { area.scrollTop = 0; });

try {
  for (const dir of Object.values(dirs)) {
    await fs.mkdir(dir, { recursive: true });
    await run('git', ['init', '-b', 'main'], { cwd: dir });
    await run('git', ['-c', 'user.email=e2e@tessera.test', '-c', 'user.name=E2E', 'commit', '--allow-empty', '-m', 'initial'], { cwd: dir });
  }
  server = await startDevServer({ seed: seedBrowserUser });
  await api('/api/settings', 'PUT', { agentEnvironment: 'wsl', agentExecutionMode: 'gui', showRecentWork: false });
  for (const [name, dir] of Object.entries(dirs)) {
    await api('/api/projects', 'POST', { folderPath: dir });
    for (let i = 0; i < (name === 'beta' ? 1 : 45); i += 1) {
      const created = await api('/api/sessions', 'POST', {
        workDir: dir, parentProjectId: dir, providerId: 'claude-code', title: `${name}-${i}`,
      });
      sessions[name].push(created.sessionId ?? created.session?.id ?? created.id);
    }
  }

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1500, height: 800 } });
  await addBrowserAuthCookie(context, server);
  page = await context.newPage();
  await page.goto(`${server.origin}/chat`, { waitUntil: 'domcontentloaded', timeout: 150_000 });
  // The first load compiles every route it touches.
  await page.locator(`[data-testid="project-strip-${dirs.alpha}"]`).waitFor({ timeout: 90_000 });
  await strip('alpha');
  await row(sessions.alpha[0]).waitFor({ timeout: 30_000 });
  await shot('alpha-list-start');

  // Two Sessions far apart in one list, each in its own tab.
  const order = await page.locator('[data-testid="sidebar-scroll-area"] [data-session-range-id]')
    .evaluateAll((rows) => rows.map((element) => element.dataset.sessionRangeId));
  const top = order[0];
  const bottom = order.at(-1);
  await row(top).dblclick();
  await row(bottom).dblclick();
  await shot('both-sessions-open');
  const before = await scrollTop();
  await row(order.at(-3)).click();
  assert.equal(await scrollTop(), before, 'clicking a visible row must not move the list');

  const title = (id) => row(id).first().innerText().then((text) => text.split('\n')[0].trim());
  const topTitle = await title(top);
  const bottomTitle = await title(bottom);
  await tabFor(topTitle).first().click();
  await expectOnScreen(top, 'top row revealed on tab switch');
  await shot('tab-switch-reveals-top');
  await tabFor(bottomTitle).first().click();
  await expectOnScreen(bottom, 'bottom row revealed on tab switch');
  await shot('tab-switch-reveals-bottom');

  // A manual scroll afterwards is the user's.
  await scrollToTop();
  await page.waitForTimeout(1500);
  assert.equal(await scrollTop(), 0, 'a revealed row must not pull the list back');

  // Coming back to the Project, and All Projects with its section collapsed.
  await strip('gamma');
  await row(sessions.gamma[0]).waitFor();
  await shot('gamma-without-alpha-tabs');
  assert.equal(await tabFor(bottomTitle).count(), 0);
  await strip('alpha');
  await expectOnScreen(bottom, 'row revealed on returning to the Project');
  await shot('return-reveals-bottom');
  await page.getByTestId('project-strip-all').click();
  await expectOnScreen(bottom, 'row revealed in All Projects');
  await shot('all-projects-expands-and-reveals');

  // A split tab mixing alpha and beta, as made from All Projects.
  if (await row(sessions.beta[0]).count() === 0) {
    await page.getByTestId(`all-project-section-${dirs.beta}`).locator(':scope > div').first().click({ position: { x: 5, y: 12 } });
  }
  await row(sessions.beta[0]).first().click({ modifiers: ['Control'] });
  await shot('mixed-selection');
  await page.getByTestId('bulk-open-split-view').click();
  await page.waitForTimeout(500);
  await shot('mixed-tab-in-all-projects');
  const panelCount = () => page.locator('[data-testid="panel-wrapper"]:visible').count();
  assert.ok(await panelCount() >= 2, 'the split tab has both Sessions');
  await strip('gamma');
  await page.waitForTimeout(500);
  await shot('gamma-hides-mixed-tab');
  assert.equal(await tabFor(bottomTitle).count(), 0, 'mixed tab must stay out of gamma');
  await strip('beta');
  await page.waitForTimeout(500);
  await shot('beta-shows-mixed-tab');
  assert.ok(await panelCount() >= 2, 'mixed tab is still there in beta');
  console.log('PASS');
} catch (error) {
  if (page) await shot('ERROR').catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await server?.stop();
  if (server) await fs.rm(server.dataDir, { recursive: true, force: true });
  await fs.rm(root, { recursive: true, force: true });
}
