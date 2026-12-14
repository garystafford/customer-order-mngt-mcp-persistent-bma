// Offline MCP Apps smoke test. Use Chrome or set CHROME_BIN to a Chromium executable.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { previewOrders } from './sidebar-fixtures';

const webOrigin = 'https://orders.example.test';
const markup = '<b data-injected>Desk lamp</b>';

function result(role: 'Managers' | 'Representatives') {
  const orders = previewOrders(role);
  if (role === 'Representatives') orders.find(row => row.id === 'ORD-1088')!.item = markup;
  return {
    content: [{ type: 'text', text: 'Customer Order Management' }],
    structuredContent: { role, orders, webOrigin, expiresAt: Math.floor(Date.now() / 1000) + 900 },
  };
}

async function mount(page: Page, html: string) {
  await page.setContent('<style>body{margin:0}iframe{display:block;border:0;width:100vw;height:100vh}</style>');
  return page.evaluateHandle(({ html, initial, refreshed }) => {
    const frame = document.createElement('iframe');
    frame.sandbox.add('allow-scripts');
    const requests: { method: string; params: unknown }[] = [];
    const replies = [refreshed, { isError: true, content: [{ type: 'text', text: 'Unable to load orders for this account.' }] }];
    window.addEventListener('message', ({ data, source }) => {
      if (source !== frame.contentWindow || data?.jsonrpc !== '2.0') return;
      const { id, method, params } = data;
      if (method === 'ui/notifications/initialized') {
        frame.contentWindow!.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: initial }, '*');
        return;
      }
      if (id === undefined) return;
      let result: unknown = {};
      if (method === 'ui/initialize') {
        result = {
          protocolVersion: params.protocolVersion, hostInfo: { name: 'Offline host', version: '1' },
          hostCapabilities: { openLinks: {}, serverTools: {} }, hostContext: { theme: 'light', displayMode: 'inline' },
        };
      } else {
        // The SDK adds a progress token to tool requests. Compare just the application payload.
        const { _meta, ...payload } = params ?? {};
        requests.push({ method, params: payload });
        if (method === 'tools/call') result = replies.shift();
      }
      frame.contentWindow!.postMessage({ jsonrpc: '2.0', id, result }, '*');
    });
    frame.srcdoc = html;
    document.body.append(frame);
    return requests;
  }, { html, initial: result('Managers'), refreshed: result('Representatives') });
}

async function verify(page: Page, html: string) {
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => errors.push('Unexpected request to ' + request.url()));
  const requests = await mount(page, html);
  const ui = page.frameLocator('iframe');
  const rows = ui.locator('#orders button[data-id]');
  const search = ui.getByRole('searchbox', { name: /search/i });
  const width = page.viewportSize()!.width;
  async function checkView(name: string) {
    assert(await ui.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth), name + ' overflows at ' + width);
    if (process.env.SIDEBAR_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.SIDEBAR_SCREENSHOTS, 'sidebar-' + width + '-' + name + '.png') });
    }
  }

  await rows.nth(6).waitFor();
  assert.equal(await rows.count(), 7);
  await ui.getByRole('button', { name: /refresh/i }).waitFor();
  await checkView('orders');
  await search.fill('alpine');
  assert.equal(await rows.count(), 2);
  await search.fill('absent');
  await ui.locator('#empty').waitFor();
  assert.equal(await rows.count(), 0);
  await search.clear();
  const pending = ui.getByRole('button', { name: /pending refunds/i });
  await pending.click();
  assert.equal(await pending.getAttribute('aria-pressed'), 'true');
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.first().getAttribute('data-id'), 'ORD-1067');
  await rows.first().press('Enter');
  const detail = ui.locator('#detail');
  await detail.waitFor();
  assert.match(await detail.innerText(), /ORD-1067/);
  await checkView('pending');
  await ui.locator('#open-web').click();
  if (width <= 760) await ui.locator('#back').click();
  await ui.getByRole('button', { name: /all orders/i }).click();

  await ui.locator('#refresh').click();
  await ui.locator('#orders').getByText(markup, { exact: false }).first().waitFor();
  assert.equal(await ui.locator('[data-injected]').count(), 0);
  assert.equal(await rows.count(), 6);
  assert.doesNotMatch(await ui.locator('body').innerText(), /ORD-1099/);
  await ui.locator('#refresh').click();
  await ui.locator('#status').waitFor();
  await rows.first().waitFor({ state: 'detached' });
  assert.doesNotMatch(await ui.locator('body').innerText(), /ORD-\d+/);
  assert(!await ui.locator('#open-web').isVisible());
  const refresh = { method: 'tools/call', params: { name: 'open_orders', arguments: {} } };
  assert.deepEqual(await requests.jsonValue(), [
    { method: 'ui/open-link', params: { url: webOrigin + '/?order=ORD-1067' } }, refresh, refresh,
  ]);
  assert.deepEqual(errors, []);
  console.log('Sidebar checks passed at', width);
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'orders-sidebar-'));
  try {
    execFileSync(process.execPath, ['sidebar/build.mjs', dir], { stdio: 'inherit' });
    const html = readFileSync(join(dir, 'orders.html'), 'utf8');
    const browser = await chromium.launch({ chromiumSandbox: true, ...(process.env.CHROME_BIN
      ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' }) });
    try {
      for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
        const page = await browser.newPage({ viewport, offline: true });
        await verify(page, html);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
