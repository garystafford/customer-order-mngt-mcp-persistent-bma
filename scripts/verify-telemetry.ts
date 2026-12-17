// Exercise the protected HTML, JS and CSS locally. No AWS credentials or live calls.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixtures } from '../services/fixtures';
import { chromium } from 'playwright-core';

async function main() {
  const browser = await chromium.launch({ executablePath:process.env.CHROME_BIN, chromiumSandbox:true });
  try {
    const page = await browser.newPage({ reducedMotion:'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    const call = (source: string, tool: string, status = 200) =>
      ({ source, tool, status, durationMs:73, timestamp:Date.now(), traceId:randomUUID() });
    const denied = call('direct','approve_refund',403);
    const events = [call('sidebar','open_orders'),call('assistant','list_orders'),denied,call('plugin','request_refund',409)];
    let count = 0, response = 200, orderCalls = 0;
    const orders = fixtures('rep','manager').filter(row=>row.repSub);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://orders.test') return route.abort();
      const path = url.pathname;
      if (path === '/api/me') return route.fulfill({ json:{
        group:'Representatives', csrf:'fixture', expiresAt:Math.floor(Date.now()/1000)+600, chatId:randomUUID(),
      } });
      if (path === '/api/tool') {
        orderCalls++;
        return route.fulfill({json:{status:200, data:{orders},route:'GET /orders',traceId:randomUUID()}});
      }
      if (path === '/api/telemetry') {
        assert.equal(route.request().headers()['x-csrf-token'],'fixture');
        count++;
        return route.fulfill({ status:response, json:response === 200 ? {events} : {} });
      }
      if (['/','/app.js','/styles.css','/assistant.js','/favicon.svg'].includes(path))
        return route.fulfill({path:'web'+(path === '/' ? '/index.html' : path)});
      return route.abort();
    });
    await page.clock.install();
    await page.goto('https://orders.test/#telemetry');
    const rows = page.locator('#feed-list button');
    const detail = page.locator('#call-detail');
    await rows.first().waitFor();
    assert.equal(orderCalls,0);
    assert.match(await detail.innerText(),/GET \/orders/);
    await page.click('.back-link');
    await page.waitForSelector('#orders button');
    assert.equal(orderCalls,1);
    const idle = count;
    await page.clock.fastForward(5100);
    assert.equal(count,idle);
    await page.click('#activity');
    assert.equal(await page.getAttribute('#events .watch-link','target'),'_blank');
    await page.click('#events [data-close]');
    await page.click('#activity-link');
    await rows.first().waitFor();
    events.unshift(call('plugin','get_order'));
    await page.clock.fastForward(5100);
    await detail.getByText('get_order').waitFor();
    await page.click('#pause-feed');
    const paused = count;
    await page.clock.fastForward(5100);
    assert.equal(count,paused);
    await page.selectOption('#source-filter','assistant');
    assert.equal(await rows.count(),1);
    assert.match(await detail.innerText(),/Worker Lambda/);
    await page.selectOption('#source-filter','');
    await page.selectOption('#decision-filter','Error');
    assert.equal(await rows.count(),1);
    assert.ok((await detail.innerText()).includes('POST /orders/{id}/refund'));
    await page.selectOption('#decision-filter','Denied');
    assert.equal(await rows.count(),1);
    assert.match(await detail.innerText(),/HTTP 403/);
    assert.ok((await detail.innerText()).includes('POST /orders/{id}/approve'));
    await page.selectOption('#decision-filter','');
    await page.fill('#trace-filter',denied.traceId);
    assert.equal(await rows.count(),1);
    await page.fill('#trace-filter','no-such-tool');
    assert.equal(await rows.count(),0);
    assert.doesNotMatch(await detail.innerText(),/403/);
    await page.fill('#trace-filter','');
    for (const width of [1440,1024,390,320]) {
      await page.setViewportSize({width,height:840});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),width);
    }
    await page.setViewportSize({width:1280,height:850});
    await page.click('#arch-open');
    await page.waitForSelector('#av-frame svg');
    await page.click('[data-view=telemetry]');
    assert.equal(await page.locator('#av-frame [data-flow-step]').count(),11);
    await page.click('#av-next');
    assert.equal(await page.inputValue('#av-progress'),'1');
    await page.click('#av-close');
    response = 503;
    await page.click('#refresh-feed');
    await page.getByText(/Refresh failed/).waitFor();
    response = 401;
    await page.click('#pause-feed');
    await page.waitForSelector('#welcome');
    assert.equal(await rows.count(),0);
    assert.equal(await page.locator('.call-id').count(),0);
    assert.deepEqual(errors,[]);
    console.log('Orders telemetry passed offline browser checks.');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
