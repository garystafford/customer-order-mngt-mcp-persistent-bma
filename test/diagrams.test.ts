import { runInNewContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

test('all ten diagrams and request steps match their source SVGs', () => {
  execFileSync(process.execPath, ['scripts/embed-diagrams.mjs', '--check']);
});

test('one plugin view offers both clients with the same plugin identity', () => {
  const html = readFileSync('web/index.html', 'utf8');
  assert.deepEqual([...html.matchAll(/data-view="([^"]+)"/g)].map(m => m[1]), ['web','plugin','security','telemetry']);
  assert.deepEqual([...html.matchAll(/data-client="([^"]+)"/g)].map(m => m[1]), ['work','codex']);
  const readme = readFileSync('README.md', 'utf8');
  assert.doesNotMatch(html + readme, /(?:ChatGPT(?: Work)?|Codex) plugin(?: architecture|<|\*\*)/i);
  const names = ['work','codex'].map(client => {
    const source = readFileSync('docs/diagrams/' + client + '-architecture.svg', 'utf8');
    assert.match(source, />Shared plugin<\/text>/);
    const flow = readFileSync('docs/diagrams/' + client + '-oauth.svg', 'utf8');
    assert.match(source, /App ID in \.app\.json.*>Registered app<.*>POST \/mcp/s);
    assert.match(flow, /registered HTTPS callback/);
    for (const diagram of [source, flow]) {
      assert.ok(diagram.includes('>Customer Operations</text>'));
      assert.match(diagram, /PKCE/);
      assert.doesNotMatch(diagram, /localhost:|\.mcp\.json|local Codex callback|MCP config/);
    }
    return source.match(/<title[^>]*>(.+?) · Plugin architecture · /)?.[1];
  });
  assert.ok(names[0]);
  assert.equal(names[0], names[1]);
});

test('the ChatGPT Work tab animates the sidebar and separate web handoff', () => {
  const viewer = readFileSync('web/app.js', 'utf8');
  assert.match(viewer, /work: \['work-architecture', 'work-oauth', 'work-sidebar'\]/);
  assert.match(viewer, /codex: \['codex-architecture', 'codex-oauth'\]/);
  assert.match(viewer, /'Chat request'/);
  assert.match(viewer, /'ChatGPT sidebar'/);
  const html = readFileSync('web/index.html', 'utf8');
  const sidebar = html.split('<template id="av-work-sidebar">')[1].split('</template>')[0];
  assert.deepEqual([...sidebar.matchAll(/data-flow-step="(\d+)"/g)].map(m => Number(m[1])),
    Array.from({length:12}, (_,i) => i+1));
  assert.match(sidebar, /resources\/read.*HTML, CSS and JS.*open_orders\(\{\}\).*GET \/orders · SigV4.*structuredContent/s);
  assert.match(sidebar, /Order ID only.*own session.*Cognito.*Only an assigned manager can confirm/s);
  assert.doesNotMatch(sidebar, /approve_refund|request_refund|Bedrock|Codex/);
  assert.match(readFileSync('docs/diagrams/authorization.svg','utf8'), /ChatGPT sidebar.*open_orders/s);
});

test('telemetry shows separate direct and sidebar writes and an account-scoped query', () => {
  const html = readFileSync('web/index.html', 'utf8');
  const diagram = html.split('<template id="av-telemetry">')[1].split('</template>')[0];
  assert.equal((diagram.match(/data-flow-step=/g) ?? []).length,11);
  assert.match(diagram,/Direct REST · get_order · 403.*Sidebar · open_orders · 200.*GET \/api\/telemetry.*hashed user ID.*50 events/s);
  for (const name of ['web-architecture','work-architecture','codex-architecture','authorization'])
    assert.match(readFileSync('docs/diagrams/'+name+'.svg','utf8'),/>TELEMETRY</);
});

test('web diagrams distinguish direct REST actions from assistant MCP requests', () => {
  const html = readFileSync('web/index.html', 'utf8');
  assert.match(html, /<button>Direct request<\/button><button>Assistant request<\/button>/);
  const template = (id:string) => html.split('<template id="av-' + id + '">')[1].split('</template>')[0];
  const direct = template('web-direct');
  assert.equal((direct.match(/data-flow-step=/g) ?? []).length, 6);
  assert.match(direct, /POST \/api\/tool/);
  assert.match(direct, /SigV4/);
  assert.doesNotMatch(direct, /POST \/mcp|>MCP server<|>Bedrock</);
  assert.match(template('web-request'), />MCP server</);
  const architecture = template('web-architecture');
  assert.match(architecture, />Starts session by agent_id<.*>Validates tool requests</s);
  assert.match(architecture, />Saved agent · three skills<.*>Model, schema and IAM role</s);
  assert.match(template('web-request'), /agent_id.*>Saved agent</s);
  assert.doesNotMatch(architecture, /Loads .* skills/);
  assert.match(template('web-request'), /Only MCP receives the user’s token/);
  assert.match(template('authorization'), /Assistant and plugin.*API Gateway \+ MCP/);
  for (const id of ['web-architecture','web-direct','web-request','work-architecture','work-oauth','work-sidebar','codex-architecture','codex-oauth','authorization']) {
    assert.match(template(id), /REST API/);
  }
});

test('web diagrams show the conversation lifecycle and animate follow-ups', () => {
  const readme = readFileSync('README.md', 'utf8');
  const html = readFileSync('web/index.html', 'utf8');
  const template = (id:string) => html.split('<template id="av-' + id + '">')[1].split('</template>')[0];
  const architecture = template('web-architecture');
  const request = template('web-request');
  assert.match(architecture, />First message<.*>Follow-up<.*>New chat</s);
  assert.match(architecture, /Amazon SQS/);
  assert.match(request, /Create session · SigV4.*data-flow-step="11".*Start follow-up job.*data-flow-step="12".*Reuse session · SigV4/s);
  assert.match(readme, /POST \/api\/chat\/new/);
  assert.match(readme, /npm run demo:test -- --conversation/);
  assert.doesNotMatch(readme, /(?:fresh|new) (?:Bedrock )?session (?:per|for each) (?:job|message)/i);
});

test('saved agent panel follows this web chat and clears on other views and close', () => {
  const html = readFileSync('web/index.html', 'utf8');
  const viewer = readFileSync('web/app.js', 'utf8').split('/* Architecture presentation */')[1];
  assert.match(html, /id="av-agent"[^>]*hidden>/);
  assert.doesNotMatch(viewer, /sessionId|lastReply|accessToken|innerHTML/);
  assert.match(viewer, /const source = get\(name\)\.content\.firstElementChild/);

  // Exercise the real viewer and its click and chat-state handlers without a browser or AWS.
  class Control extends EventTarget {
    open = false;
    hidden = false;
    textContent = '';
    style = {};
    children: Control[] = [];
    constructor(readonly dataset: Record<string, string> = {}) { super(); }
    onclick() {}
    onclose() {}
    showModal() { this.open = true; }
    close() { this.open = false; this.onclose(); }
    querySelectorAll() { return this.children; }
    querySelector() { return {}; }
    closest() { return null; }
    replaceChildren() {}
    setAttribute() {}
  }
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], new Control()]));
  const tabs = nodes.arch.children = ['web', 'plugin', 'security', 'telemetry'].map(view => new Control({view}));
  nodes['av-client'].children = ['work', 'codex'].map(client => new Control({client}));
  nodes['av-mode'].children = [new Control(), new Control(), new Control()];
  for (const [, id] of html.matchAll(/<template id="([^"]+)"/g)) {
    const cloneNode = () => Object.assign(new Control(), {viewBox: {baseVal: {width: 960, height: 872}}});
    Object.assign(nodes[id], {content: {firstElementChild: {cloneNode}}});
  }
  const session = {
    bedrockAgent: {name: 'Order assistant', id: 'agent_demo123', model: 'us.openai.example'},
    chatId: '953d4337-bef2-40aa-abbf-efe521e22af0', hasConversation: false, chatInterrupted: false,
  };
  const window = Object.assign(new EventTarget(), {customerOrders: {getSession: () => session}});
  class Observer { observe() {} }
  runInNewContext(viewer, {
    window,
    document: {getElementById: (id: string) => nodes[id]},
    ResizeObserver: Observer, MutationObserver: Observer, matchMedia: () => ({matches: true}),
    cancelAnimationFrame() {},
  });

  const values = () => ['agent-name', 'agent-id', 'agent-model', 'chat-state', 'chat-id']
    .map(field => nodes['av-' + field].textContent);
  function check(state: string) {
    const {name, id, model} = session.bedrockAgent;
    assert.equal(nodes['av-agent'].hidden, false);
    assert.deepEqual(values(), [name, id, model, state, session.chatId]);
  }
  function cleared() {
    assert.equal(nodes['av-agent'].hidden, true);
    assert.deepEqual(values(), ['', '', '', '', '']);
  }
  nodes['arch-open'].onclick();
  check('Awaiting first message');
  Object.assign(session, {replyPending: true});
  window.dispatchEvent(new Event('chat-state'));
  check('Waiting for reply');
  Object.assign(session, {replyPending: false, hasConversation: true});
  window.dispatchEvent(new Event('chat-state'));
  check('Active');
  for (const view of [nodes['av-mode'].children[1], tabs[1], tabs[2]]) {
    view.onclick();
    cleared();
    tabs[0].onclick();
    nodes['av-mode'].children[0].onclick();
    check('Active');
  }
  session.chatInterrupted = true;
  window.dispatchEvent(new Event('chat-state'));
  check('Interrupted');
  Object.assign(session, {chatId: 'cf65d557-10ca-48af-9016-a115db6872c9', hasConversation: false, chatInterrupted: false});
  window.dispatchEvent(new Event('chat-state'));
  check('Awaiting first message');
  nodes['av-close'].onclick();
  cleared();
  window.dispatchEvent(new Event('chat-state'));
  cleared();
});
