import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {setImmediate as settle} from 'node:timers/promises';
import {runInNewContext} from 'node:vm';
import {fixtures} from '../services/fixtures';

const source = readFileSync('web/app.js', 'utf8');

// Just the DOM operations used by the order list. No browser or AWS account required.
class Element extends EventTarget {
  children: unknown[] = [];
  hidden = false;
  value = '';
  classes = new Set<string>();
  classList = {
    add: (k:string) => this.classes.add(k), remove: (k:string) => this.classes.delete(k),
    contains: (k:string) => this.classes.has(k),
  };
  append(...items: unknown[]) { this.children.push(...items); }
  replaceChildren(...items: unknown[]) { this.children = items; }
  setAttribute() {}
  removeAttribute() {}
  scrollIntoView() {}
}

function profile() {
  const channels = new Set<Channel>();
  class Channel extends EventTarget {
    constructor() { super(); channels.add(this); }
    postMessage(data: string) {
      assert.ok(data === 'check' || data === 'logout');
      for (const tab of channels) if (tab !== this)
        tab.dispatchEvent(Object.assign(new Event('message'), {data}));
    }
  }
  let account = {group:'Managers', csrf:'first-session'};
  const orders = fixtures('rep','manager');
  async function fetch(url:string, init:RequestInit) {
    if (url === '/api/me') return Response.json({...account, expiresAt:Date.now()/1000+600});
    if (new Headers(init.headers).get('X-CSRF-Token') !== account.csrf)
      return Response.json({error:'CSRF'}, {status:403});
    if (url === '/auth/logout') return Response.json({url:'https://example.test/'});
    assert.equal(url, '/api/tool');
    return Response.json({status:200, data:{orders:orders.filter(row=>account.group==='Managers' || row.repSub)}});
  }
  async function open(withChannel = true) {
    const nodes = new Map<string, Element>();
    const byId = (id:string) => {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id)!;
    };
    const document = Object.assign(new EventTarget(), {
      body: new Element(), hidden:false, createElement:()=>new Element(), querySelectorAll:()=>[],
      getElementById:(id:string)=>id==='arch' ? null : byId(id),
    });
    const window = new EventTarget();
    runInNewContext(source, {
      document, window, location:{search:'',hash:''}, fetch, URL, Event, AbortSignal,
      setTimeout:()=>0, clearTimeout:()=>{}, ...(withChannel ? {BroadcastChannel:Channel} : {}),
    });
    await settle();
    return {document, window, count:()=>byId('orders').children.length,
      click:(id:string)=>byId(id).dispatchEvent(new Event('click'))};
  }
  return {open, switchUser:()=>{account={group:'Representatives', csrf:'new-session'};}};
}

test('signing out clears the other tab without broadcasting credentials', async () => {
  const p=profile(), first=await p.open(), second=await p.open();
  assert.equal(first.count(),7);
  assert.equal(second.count(),7);
  first.click('logout');
  await settle();
  assert.equal(first.count(),0);
  assert.equal(second.count(),0);
  p.switchUser();
  assert.equal((await p.open()).count(),6);
  assert.equal(second.count(),0);
});

test('a suspended tab checks its sign-in before showing any records again', async () => {
  const p=profile(), tab=await p.open(false);
  assert.equal(tab.count(),7);
  tab.document.hidden=true;
  tab.document.dispatchEvent(new Event('visibilitychange'));
  assert.ok(tab.document.body.classes.has('checking-session'));
  p.switchUser();
  tab.document.hidden=false;
  tab.document.dispatchEvent(new Event('visibilitychange'));
  assert.ok(tab.document.body.classes.has('checking-session'));
  await settle();
  assert.equal(tab.count(),0);
  assert.ok(!tab.document.body.classes.has('checking-session'));
});

test('focus preserves a valid session and a stale CSRF response clears the previous view', async () => {
  const p=profile(), tab=await p.open(false);
  tab.window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(tab.count(),7);
  assert.ok(!tab.document.body.classes.has('checking-session'));
  p.switchUser();
  tab.click('reload');
  await settle();
  assert.equal(tab.count(),0);
});
