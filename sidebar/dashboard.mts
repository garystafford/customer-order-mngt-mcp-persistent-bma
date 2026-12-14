import { App } from '@modelcontextprotocol/ext-apps';
import type { z } from 'zod';
import { dashboard } from '../services/sidebar-schema.js';
import type { Order } from '../services/fixtures.js';

const app = new App({ name: 'Customer Order Management', version: '1.0.0' }, {}, { autoResize: false });
type Dashboard = z.infer<typeof dashboard>;
const byId = (name: string) => document.getElementById(name)!;
const search = byId('search') as HTMLInputElement;
const refresh = byId('refresh') as HTMLButtonElement;
const filters = document.querySelectorAll<HTMLButtonElement>('#filters button');
const workspace = byId('workspace');
const rows = byId('orders');
const details = byId('detail');
const narrow = matchMedia('(max-width:760px)');
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const dates = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const date = (s: string) => dates.format(new Date(s));
let data: Dashboard | undefined;
let current: Order | undefined;
let filter = 'all';
let expiry: number;
let revision = 0;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children); // API text is never HTML.
  return node;
}

function icon(name: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#' + name);
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

function badge(order: Order) {
  const state = order.refundStatus === 'none' ? (order.eligible ? 'eligible' : 'ineligible') : order.refundStatus;
  return el('span', 'pill ' + state, state[0].toUpperCase() + state.slice(1));
}

function select(order?: Order) {
  current = order;
  byId('facts').replaceChildren();
  byId('link-error').hidden = true;
  details.hidden = !order;
  if (!order) {
    workspace.classList.remove('show-detail');
    return;
  }
  for (const row of rows.children) row.setAttribute('aria-pressed', String(row.getAttribute('data-id') === order.id));
  const pair = (label: string, value: string, type = '') =>
    el('div', 'pair ' + type, el('dt', '', label), el('dd', '', value));
  const facts = el('dl', '', pair('Order date', date(order.date)), pair('Delivery', order.status),
    pair('Order total', usd.format(order.amountCents / 100), 'total'));
  if (order.requestedAt) facts.append(pair('Refund requested', date(order.requestedAt)));
  if (order.approvedAt) facts.append(pair('Refund approved', date(order.approvedAt)));
  const pending = order.refundStatus === 'pending';
  const summary = pending ? 'Awaiting manager approval' : order.refundStatus === 'approved' ?
    'Refund approved' : order.eligible ? 'Eligible for a refund' : 'Not eligible for a refund';
  const refund = el('div', 'refund', el('strong', '', summary));
  if (order.refundReason) refund.append(el('p', 'reason', el('span', 'sub', 'Reason · '), order.refundReason));
  if (pending && data?.role === 'Representatives') {
    refund.append(el('p', 'sub', 'A manager can review this request in the web application.'));
  }
  byId('facts').append(el('div', 'between', el('span', 'order-id', order.id), badge(order)),
    el('h2', '', order.item), el('p', 'customer', order.customer), facts, refund);
  byId('open-web').querySelector('span')!.textContent = pending && data?.role === 'Managers'
    ? 'Review refund in web app' : 'Open order in web app';
}

function rowFor(order: Order) {
  const item = order.item.toLowerCase();
  const product = item.includes('video') ? 'camera' :
    ['speaker', 'lamp', 'monitor', 'keyboard', 'dock'].find(name => item.includes(name)) ?? 'box';
  const row = el('button', 'row', el('span', 'thumb', icon(product)),
    el('span', 'desc', el('strong', '', order.item), el('small', '', order.customer + ' · ' + order.id)),
    badge(order), el('strong', 'amount', usd.format(order.amountCents / 100)), icon('arrow'));
  row.dataset.id = order.id;
  row.onclick = () => {
    select(order);
    if (narrow.matches) {
      workspace.classList.add('show-detail');
      details.focus();
      window.scrollTo(0, 0);
    }
  };
  return row;
}

function render() {
  if (!data) return;
  const term = search.value.trim().toLowerCase();
  const visible = data.orders.filter(o => (filter === 'all' || o.refundStatus === filter) &&
    [o.customer, o.item, o.id].some(field => field.toLowerCase().includes(term)));
  for (const tab of filters) tab.setAttribute('aria-pressed', String(tab.dataset.filter === filter));
  rows.replaceChildren(...visible.map(rowFor));
  byId('empty').hidden = visible.length > 0;
  byId('empty').querySelector('p')!.textContent = data.orders.length ? 'No matching orders' : 'No orders assigned to this account.';
  byId('clear').hidden = !data.orders.length;
  byId('count').textContent = String(data.orders.length);
  byId('pending').textContent = String(data.orders.filter(o => o.refundStatus === 'pending').length);
  const count = visible.length + (visible.length === 1 ? ' order' : ' orders');
  byId('summary').replaceChildren(el('span', '', count + ' · Total value'),
    el('strong', '', usd.format(visible.reduce((sum, o) => sum + o.amountCents, 0) / 100)));
  select(visible.find(o => o.id === current?.id) ?? visible[0]);
}

function back() {
  workspace.classList.remove('show-detail');
  rows.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus();
}
byId('back').onclick = back;
narrow.onchange = () => workspace.classList.remove('show-detail');
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && workspace.classList.contains('show-detail')) back();
});
search.oninput = render;
for (const tab of filters) tab.onclick = () => { filter = tab.dataset.filter!; render(); };
byId('clear').onclick = () => {
  search.value = '';
  filter = 'all';
  render();
  search.focus();
};
byId('open-web').onclick = async () => {
  if (!data || !current || expired()) return;
  const url = new URL('/', data.webOrigin);
  url.searchParams.set('order', current.id);
  try {
    const result = await app.openLink({ url: url.href });
    byId('link-error').hidden = !result.isError;
  } catch { byId('link-error').hidden = false; }
};

function clear(message: string) {
  revision++;
  clearTimeout(expiry);
  data = undefined;
  filter = 'all';
  search.value = '';
  select();
  workspace.hidden = byId('role').hidden = true;
  for (const id of ['role', 'count', 'orders', 'pending', 'summary']) byId(id).replaceChildren();
  byId('status').textContent = message;
  byId('status').hidden = false;
  refresh.disabled = false;
}

function scheduleExpiry() {
  if (!data || expired()) return;
  expiry = window.setTimeout(scheduleExpiry, Math.min(2_147_483_647, data.expiresAt * 1000 - Date.now()));
}

function expired() {
  if (!data || data.expiresAt * 1000 > Date.now()) return false;
  clear('Your session expired. Refresh to reconnect to Customer Operations.');
  return true;
}

const failed = 'Couldn’t load orders. Check your Customer Operations connection and refresh.';
function receive(result: { isError?: boolean; structuredContent?: unknown }) {
  revision++;
  clearTimeout(expiry);
  const parsed = dashboard.safeParse(result.structuredContent);
  if (result.isError || !parsed.success) return clear(failed);
  data = parsed.data;
  if (expired()) return;
  scheduleExpiry();
  byId('role').textContent = data.role === 'Managers' ? 'Manager' : 'Representative';
  workspace.hidden = byId('role').hidden = refresh.disabled = false;
  byId('status').hidden = true;
  render();
}

// The host authenticates each call. Never store order data or credentials in browser storage.
refresh.onclick = async () => {
  const pending = ++revision;
  refresh.disabled = true;
  try {
    const result = await app.callServerTool({ name: 'open_orders', arguments: {} }, { timeout: 20000 });
    if (pending === revision) receive(result);
  } catch { if (pending === revision) clear(failed); }
};
document.addEventListener('visibilitychange', () => { if (!document.hidden) expired(); });
function syncHost() {
  const ctx = app.getHostContext();
  document.documentElement.dataset.theme = ctx?.theme ?? (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light');
  for (const [side, value] of Object.entries(ctx?.safeAreaInsets ?? {})) {
    document.body.style.setProperty('--' + side, value + 'px');
  }
}
app.onhostcontextchanged = syncHost;
app.ontoolresult = receive;
app.onteardown = async () => { clear(''); return {}; };
expiry = window.setTimeout(() => clear(failed), 20000);
syncHost();
app.connect().then(syncHost).catch(() => clear('Open Customer Order Management from the ChatGPT sidebar.'));
