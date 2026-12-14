import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { chromium, type Browser } from 'playwright-core';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { config, credentials, identities } from './identity';

// Exercise the hosted redirect with synthetic users. The HTTP harness checks
// Cognito's Location header locally, then exchanges its own PKCE code. It
// never follows the redirect to ChatGPT or logs in a user's Work session.
const hosted = process.argv.includes('--chatgpt');
const useCodex = process.argv.includes('--codex') || hosted;
if (hosted && (process.argv.includes('--interactive') || process.argv.includes('--codex'))) {
  throw Error('Use --chatgpt with --http alone or with MCP tests.');
}
const codex = useCodex ? Object.values(JSON.parse(readFileSync('cdk-outputs-all.json','utf8'))).find((value:any)=>value.CodexClientId) as {CodexClientId:string;CodexCallbackUrl:string} : undefined;
if(useCodex && (!codex || !process.argv.includes('--http'))) throw Error('Codex client test requires deployed outputs and --http.');
const loopback = codex?.CodexCallbackUrl ?? 'http://localhost:3000/callback';
function loginRedirects(): string[] {
  if (!hosted) return [loopback];
  const callbacks: unknown = JSON.parse(readFileSync('cdk.json', 'utf8')).context?.chatGptOAuthCallbacks;
  if (!Array.isArray(callbacks) || !callbacks.length || callbacks.some(value =>
    typeof value !== 'string' || !/^https:\/\/chatgpt\.com\/(?:connector\/oauth\/[a-zA-Z0-9_-]+|connector_platform_oauth_redirect)$/.test(value))) {
    throw Error('Set valid hosted callbacks before testing.');
  }
  return [...new Set<string>(callbacks)];
}
const resource = config.McpResource;
const scope = resource + '/invoke';
const random = () => randomBytes(32).toString('base64url');
const clientId = codex?.CodexClientId ?? config.LocalClientId;
const userPoolId = config.UserPoolId;
const accessVerifier = CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: 'access', scope });
const idVerifier = CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: 'id' });
type Identity = typeof identities[number];
export type SignedIn = { sub: string; accessToken: string };
let step = 'initialization';

const dashboardUri = 'ui://orders/dashboard-v1.html';
const dashboardMime = 'text/html;profile=mcp-app';
const businessTools = ['list_orders', 'get_order', 'request_refund', 'approve_refund'];

function visibleOrderIds(rows: unknown, group: Identity['group']): string[] {
  if (!Array.isArray(rows) || rows.some(row => typeof row?.id !== 'string')) {
    throw Error('Invalid order list');
  }
  const ids = rows.map(row => row.id as string).sort();
  if (!ids.includes('ORD-1042') || ids.includes('ORD-1099') !== (group === 'Managers')) {
    throw Error('Order entitlement mismatch');
  }
  return ids;
}

function authorization(redirect = loopback) {
  const verifier = random(), state = random(), nonce = random();
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect, scope: 'openid ' + scope,
    state, nonce, resource, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), prompt: 'login',
  });
  return { verifier, state, nonce, redirect, url: new URL(config.LoginBaseUrl + '/oauth2/authorize?' + params) };
}

function callbackCode(callback: URL, auth: ReturnType<typeof authorization>) {
  const code = callback.searchParams.get('code');
  if (callback.origin + callback.pathname !== auth.redirect || callback.searchParams.get('state') !== auth.state ||
      callback.searchParams.has('error') || !code) throw new Error('Invalid OAuth callback');
  return code;
}

async function exchange(identity: Identity, auth: ReturnType<typeof authorization>, code: string): Promise<SignedIn> {
  step = 'PKCE token exchange';
  const response = await fetch(config.LoginBaseUrl + '/oauth2/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId,
      code, redirect_uri: auth.redirect, code_verifier: auth.verifier }),
  });
  if (!response.ok) throw new Error('Token exchange');
  const tokens = await response.json() as { access_token: string; id_token: string };
  step = 'JWT verification';
  // Fetch the trusted pool's signing keys with the same network settings as the token request.
  const keys = await fetch(config.Issuer + '/.well-known/jwks.json', {
    redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!keys.ok) throw new Error('Signing keys unavailable');
  const jwks = await keys.json() as Parameters<typeof accessVerifier.cacheJwks>[0];
  accessVerifier.cacheJwks(jwks);
  idVerifier.cacheJwks(jwks);
  const access = accessVerifier.verifySync(tokens.access_token);
  const id = idVerifier.verifySync(tokens.id_token);
  step = 'identity, audience, nonce and group checks';
  const groups = access['cognito:groups'] ?? [];
  if (id.nonce !== auth.nonce || id.sub !== access.sub || access.aud !== resource ||
      groups.length !== 1 || groups[0] !== identity.group) throw new Error('Unexpected claims');
  console.log(identity.group, 'passed PKCE, JWT signatures, subject, nonce, group, scope and audience.');
  if (useCodex) {
    async function call(token:string|undefined,method:string,params:object) {
      const res=await fetch(resource,{method:'POST',redirect:'error',headers:{'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-11-25',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(20000)});
      return {status:res.status,body:await res.json()};
    }
    step = 'MCP authentication';
    const launch = { name: 'open_orders', arguments: {} };
    for (const invalid of [undefined, tokens.id_token]) {
      for (const [method, params] of [
        ['tools/list', {}], ['resources/read', { uri: dashboardUri }], ['tools/call', launch],
      ] as const) {
        if (![401, 403].includes((await call(invalid, method, params)).status)) throw Error('Invalid auth accepted');
      }
    }
    step = 'MCP tool discovery and sidebar metadata';
    const list = await call(tokens.access_token, 'tools/list', {});
    const tools = list.body.result?.tools;
    if (list.status !== 200 || !Array.isArray(tools) || tools.length !== businessTools.length + 1 ||
        !businessTools.every(name => tools.some(tool => tool.name === name))) throw Error('MCP discovery failed');
    const launcher = tools.find(tool => tool.name === launch.name);
    const ui = launcher?._meta?.ui;
    const entries = launcher?._meta?.['openai/ui']?.entrypoints;
    if (launcher?.annotations?.readOnlyHint !== true || ui?.resourceUri !== dashboardUri ||
        !Array.isArray(ui.visibility) || ui.visibility.length !== 1 || ui.visibility[0] !== 'app' ||
        !Array.isArray(entries) || entries.length !== 1 || entries[0]?.type !== 'global') {
      throw Error('Invalid sidebar entrypoint');
    }
    step = 'MCP dashboard resource';
    const page = await call(tokens.access_token, 'resources/read', { uri: dashboardUri });
    const content = page.body.result?.contents?.[0];
    if (page.status !== 200 || content?.uri !== dashboardUri || content.mimeType !== dashboardMime ||
        typeof content.text !== 'string' || !/<html\b/i.test(content.text)) throw Error('Invalid dashboard resource');

    step = 'list_orders entitlements';
    const orders = await call(tokens.access_token, 'tools/call', { name: 'list_orders', arguments: {} });
    const listing = JSON.parse(orders.body.result?.content?.[0]?.text ?? '{}');
    if (orders.status !== 200 || listing.status !== 200) throw Error('list_orders failed');
    const expected = visibleOrderIds(listing.data?.orders, identity.group);
    step = 'open_orders role and entitlements';
    const opened = await call(tokens.access_token, 'tools/call', launch);
    const dashboard = opened.body.result?.structuredContent;
    if (opened.status !== 200 || opened.body.result?.isError || dashboard?.role !== identity.group) {
      throw Error('Dashboard role mismatch');
    }
    const actual = visibleOrderIds(dashboard.orders, identity.group);
    if (actual.length !== expected.length || actual.some((id, index) => id !== expected[index])) {
      throw Error('Dashboard and list_orders disagree');
    }
    step = 'get_order entitlements';
    for(const orderId of ['ORD-1042','ORD-1099']){
      const r=await call(tokens.access_token,'tools/call',{name:'get_order',arguments:{orderId}});
      const expected=identity.group==='Representatives'&&orderId==='ORD-1099'?403:200;
      if(r.status!==200||JSON.parse(r.body.result?.content?.[0]?.text??'{}').status!==expected)throw Error('MCP entitlement mismatch');
    }
    console.log(identity.group, hosted ? 'Hosted callback' : 'Codex callback',
      'verified four business tools, the sidebar resource, launch and order entitlements.');
  }
  return { sub: access.sub, accessToken: tokens.access_token };
}

async function listenForCode(auth: ReturnType<typeof authorization>, submit: () => Promise<void>, timeout: number) {
  const result = Promise.withResolvers<string>();
  const listener = createServer((request, response) => {
    const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Type': 'text/plain' };
    if (request.headers.host !== 'localhost:3000' || request.method !== 'GET') {
      response.writeHead(400, headers).end('Invalid request');
      return;
    }
    try {
      const url = new URL(request.url ?? '/', auth.redirect);
      if (url.pathname === '/start' && url.origin === new URL(auth.redirect).origin) {
        response.writeHead(302, { ...headers, Location: auth.url.href }).end();
        return;
      }
      const code = callbackCode(url, auth);
      response.writeHead(200, headers).end('Sign-in received. Return to your terminal for verification.');
      result.resolve(code);
    } catch {
      response.writeHead(400, headers).end('Invalid request');
    }
  });
  const timer = setTimeout(() => result.resolve(''), timeout);
  try {
    listener.listen(3000, '127.0.0.1');
    await once(listener, 'listening');
    await submit();
    const code = await result.promise;
    if (!code) throw new Error('Timed out waiting for sign-in');
    return code;
  } finally {
    clearTimeout(timer);
    listener.close();
    listener.closeAllConnections();
  }
}

export async function login(browser: Browser, identity: Identity, password: string): Promise<SignedIn> {
  const context = await browser.newContext();
  try {
    const auth = authorization();
    const page = await context.newPage();
    page.setDefaultTimeout(25000);
    step = 'hosted login page';
    await page.goto(auth.url.href, { waitUntil: 'networkidle' });
    if (new URL(page.url()).origin !== config.LoginBaseUrl) throw new Error('Origin');
    step = 'username';
    const username = page.locator('input[name="username"]:visible, input[type="email"]:visible, input[autocomplete="username"]:visible').first();
    await username.fill(identity.email);
    await username.blur();
    const submit = () => page.locator('input[type="submit"]:visible,button[type="submit"]:visible').first().click();
    const passwordInput = page.locator('input[type="password"]:visible').first();
    if (!await passwordInput.isVisible()) await submit();
    step = 'password';
    if (new URL(page.url()).origin !== config.LoginBaseUrl) throw new Error('Origin');
    await passwordInput.fill(password);
    await passwordInput.blur();
    if (await passwordInput.inputValue() !== password) throw new Error('Password field reset');
    step = 'authorization callback';
    const code = await listenForCode(auth, submit, 30000);
    return await exchange(identity, auth, code);
  } finally {
    await context.close();
  }
}

// Exercise the actual Cognito hosted HTML form when a browser cannot be launched.
// Never forward login cookies, credentials or the authorization code to another origin.
export async function submitCognitoForm(authorizeUrl: URL, redirectUri: string, email: string, password: string): Promise<URL> {
  const origin = config.LoginBaseUrl;
  if (authorizeUrl.origin !== origin || authorizeUrl.pathname !== '/oauth2/authorize' ||
      authorizeUrl.searchParams.get('redirect_uri') !== redirectUri ||
      authorizeUrl.searchParams.get('code_challenge_method') !== 'S256') throw new Error('Unexpected OAuth request');
  const cookies = new Map<string, string>();
  const request = async (url: URL, body?: URLSearchParams) => {
    if (url.origin !== origin || url.username || url.password) throw new Error('Unexpected Cognito origin');
    const headers = new Headers();
    if (cookies.size) headers.set('Cookie', [...cookies].map(([k,v]) => k + '=' + v).join('; '));
    if (body) headers.set('Origin', origin);
    const response = await fetch(url, { method: body ? 'POST' : 'GET', body, headers,
      redirect: 'manual', signal: AbortSignal.timeout(20000) });
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';')[0], i = pair.indexOf('=');
      if (i > 0) cookies.set(pair.slice(0, i), pair.slice(i+1));
    }
    return response;
  };
  step = 'Cognito authorize';
  const start = await request(authorizeUrl);
  const loginUrl = new URL(start.headers.get('location') ?? '/', origin);
  if (start.status !== 302 || loginUrl.pathname !== '/login') throw new Error('Unexpected login redirect');
  step = 'Cognito login form';
  const page = await request(loginUrl);
  const html = await page.text();
  const form = html.match(/<form\b[^>]*action="([^"]+)"[^>]*id="primary-form"[^>]*>([\s\S]*?)<\/form>/i);
  if (!page.ok || !form || !form[2].includes('name="username"') || !form[2].includes('name="password"')) {
    throw new Error('Interactive browser required');
  }
  const action = new URL(form[1].replaceAll('&amp;', '&'), loginUrl);
  for (const key of ['state','client_id','code_challenge','redirect_uri','resource']) {
    if (action.searchParams.get(key) !== authorizeUrl.searchParams.get(key)) throw new Error('Unexpected form target');
  }
  const csrf = form[2].match(/name="csrf" value="([^"]+)"/)?.[1];
  if (action.pathname !== '/login' || !csrf) throw new Error('Unexpected login form');
  step = 'Cognito hosted sign-in';
  const signed = await request(action, new URLSearchParams({ csrf, username: email, password, cognitoAsfData: '' }));
  const callback = new URL(signed.headers.get('location') ?? '/', origin);
  if (![302,303].includes(signed.status) || callback.origin + callback.pathname !== redirectUri ||
      callback.searchParams.get('state') !== authorizeUrl.searchParams.get('state') ||
      !callback.searchParams.get('code') || callback.searchParams.get('error')) throw new Error('Interactive sign-in required');
  return callback;
}

export async function loginHttp(identity: Identity, password: string, redirect = loopback): Promise<SignedIn> {
  const auth = authorization(redirect);
  const callback = await submitCognitoForm(auth.url, redirect, identity.email, password);
  return exchange(identity, auth, callbackCode(callback, auth));
}

export async function loginInteractive(identity: Identity): Promise<SignedIn> {
  const auth = authorization();
  step = 'manual loopback callback';
  const code = await listenForCode(auth, async () => {
    console.log('Open http://localhost:3000/start and sign in as', identity.email, 'within five minutes.');
  }, 300000);
  return exchange(identity, auth, code);
}

async function main() {
  const redirects = loginRedirects();
  const interactive = process.argv.includes('--interactive');
  const http = process.argv.includes('--http');
  const secrets = interactive ? undefined : credentials();
  step = 'isolated Chromium startup';
  const browser = interactive || http ? undefined : await chromium.launch({
    executablePath: process.env.CHROME_BIN, headless: true, chromiumSandbox: true, timeout: 20000,
  });
  try {
    for (const [index, redirect] of redirects.entries()) {
      if (hosted) console.log('Testing hosted callback', index + 1, 'of', redirects.length);
      const subjects = new Set<string>();
      for (const identity of identities) {
        const result = interactive ? await loginInteractive(identity)
          : browser ? await login(browser, identity, secrets![identity.key]!)
          : await loginHttp(identity, secrets![identity.key]!, redirect);
        subjects.add(result.sub);
      }
      step = 'distinct identities';
      if (subjects.size !== identities.length) throw new Error('Duplicate subject');
      console.log('Verified distinct users. Audience:', resource);
    }
  } finally {
    await browser?.close();
  }
}
if (require.main === module) main().catch(error => {
  // Browser and network exceptions can carry credentials or redirect URLs.
  console.error('Failed at', step, error.name, error.cause?.code ?? error.message?.match(/net::ERR_[A-Z_]+/)?.[0] ?? '');
  process.exitCode = 1;
});
