import test from 'node:test';
import assert from 'node:assert/strict';
import { createRootEntry, createOAuthBridge, injectEntry } from '../src/server/root-entry.js';
import { oauthLocale } from '../src/server/oauth-locale.js';
import { fixture } from './oauth.test.js';
import { mountSettings } from '../src/server/settings.js';

// Shape of the official remote-connection sign-in page (token form + pairing element).
const official = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign in</title><style>.card{}</style></head><body><main class="page"><section class="card" aria-labelledby="title"><h1 id="title">Sign in</h1><p id="description" class="description">d</p><div class="methods"><form id="token-form" action="./" method="get"><input id="token" name="token"></form><dsh-device-pairing></dsh-device-pairing></div></section></main><script>boot()</script></body></html>';

class FakeResponse {
  constructor() { this.status = undefined; this.headers = undefined; this.body = Buffer.alloc(0); this.writableEnded = false; this.listeners = new Map(); }
  get socket() { return {}; }
  once(name, fn) { const queue = this.listeners.get(name); this.listeners.set(name, queue ? [...queue, fn] : [fn]); return this; }
  emit(name) { const queue = this.listeners.get(name) ?? []; this.listeners.delete(name); for (const fn of queue) fn(); }
  writeHead(status, headers) { if (this.headersSent) throw Error('headers already sent'); this.status = status; this.headers = headers; this.headersSent = true; return this; }
  // Like node: flushing without an explicit head sends an implicit 200.
  flushHeaders() { if (!this.headersSent) this.writeHead(200, {}); }
  write(chunk) { this.body = Buffer.concat([this.body, Buffer.from(chunk)]); return true; }
  end(chunk, callback) { if (chunk && typeof chunk !== 'function') this.write(chunk); this.writableEnded = true; if (typeof callback === 'function') callback(); return this; }
}

async function run(url, downstream, headers = {}) {
  const res = new FakeResponse();
  let called = false;
  await createRootEntry()({ method: 'GET', url, headers }, res, async () => { called = true; await downstream(res); });
  return { res, called, html: res.body.toString('utf8') };
}

test('the official sign-in page keeps every native method and gains the Feishu card', async () => {
  const { res, html } = await run('/', async r => {
    r.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(official.length) });
    r.flushHeaders();
    r.write(official.slice(0, 100)); r.write(Buffer.from(official.slice(100))); r.end();
  });
  assert.equal(res.status, 401);
  assert.equal(res.headers['content-length'], undefined, 'stale length is dropped');
  assert.match(html, /id="token-form"/);
  assert.match(html, /<dsh-device-pairing>/);
  assert.match(html, /<script>boot\(\)<\/script>/);
  assert.match(html, /<div class="methods"><section class="feishu-oauth-entry"[^>]*>.*href="\/auth\/feishu\/start"/s);
  assert.match(html, /Sign in with Feishu/);
  assert.equal(html.match(/data-feishu-oauth-entry/g).length, 1);
  assert.match(html, /class="fo-brands".*aria-label="DeepSeek Harness".*HARNESS.*class="feishu-mark".*Feishu/s);
  assert.match(html, /Connect with Feishu to access your workspace\./);
  assert.match(html, /class="fo-note">.*Only authorize people you trust\./);
  assert.doesNotMatch(html, /<script[^>]*>[^<]*feishu/i, 'no script injected');
  assert.ok(html.indexOf('<style>.feishu-oauth-entry') < html.indexOf('</head>'));
  assert.equal(['writeHead', 'flushHeaders', 'write', 'end'].some(name => Object.hasOwn(res, name)), false, 'methods restored');
});

test('Chinese browsers get the Chinese card', async () => {
  const { html } = await run('/', async r => { r.writeHead(401, { 'content-type': 'text/html' }); r.end(official); }, { 'accept-language': 'zh-CN,zh;q=0.9' });
  assert.match(html, /使用飞书授权登录/);
});

test('a bare 401 on "/" (no gateway page) becomes the Feishu login page', async () => {
  const { res, html } = await run('/', async r => { r.writeHead(401, { 'Cache-Control': 'no-store' }); r.flushHeaders(); r.end('unauthorized'); });
  assert.equal(res.status, 401);
  assert.match(res.headers['content-type'], /text\/html/);
  assert.match(res.headers['content-security-policy'], /style-src 'sha256-/);
  assert.match(html, /Sign in with Feishu/);
  assert.doesNotMatch(html, /unauthorized/);
});

test('authenticated app, other statuses and non-root paths pass through untouched', async () => {
  const app = await run('/', async r => { r.writeHead(200, { 'content-type': 'text/html' }); r.flushHeaders(); r.end('<html>app</html>'); });
  assert.equal(app.html, '<html>app</html>');
  assert.equal(app.res.status, 200);
  const forbidden = await run('/', async r => { r.writeHead(403, { 'content-type': 'text/html' }); r.end('authentication unavailable'); });
  assert.equal(forbidden.html, 'authentication unavailable');
  for (const url of ['/?token=x', '/?login=qr', '/index.html', '/api/x']) {
    const result = await run(url, async r => { r.writeHead(401, { 'content-type': 'text/html' }); r.end(official); });
    assert.ok(result.called);
    assert.equal(result.html, official, url);
  }
});

test('injection is idempotent and leaves unknown layouts unchanged', () => {
  const text = oauthLocale('en');
  const once = injectEntry(official, text);
  assert.equal(injectEntry(once, text), once);
  assert.equal(injectEntry('<p>no card here</p>', text), '<p>no card here</p>');
  const noMethods = injectEntry('<html><head></head><body><section class="card"><h1>x</h1></section></body></html>', text);
  assert.match(noMethods, /<div class="methods"><section class="feishu-oauth-entry"/);
});

test('provider hosts register the root entry and oauth bridge middlewares and dispose them with the routes', async () => {
  const listeners = [];
  const f = fixture({}, {}, undefined, [], ctx => { ctx.on = (name, listener) => { listeners.push(listener); return () => { const at = listeners.indexOf(listener); if (at !== -1) listeners.splice(at, 1); }; }; });
  assert.equal(listeners.filter(listener => listener.name === 'feishuRootEntry').length, 1);
  assert.equal(listeners.filter(listener => listener.name === 'feishuOAuthBridge').length, 1);
  assert.equal(f.routes.has('/'), false, '"/" stays with the host gateway');
  await f.close();
  assert.equal(listeners.length, 0);
});

test('the oauth bridge serves start and callback before admission; everything else passes through', async () => {
  const calls = [];
  const bridge = createOAuthBridge(new Map([
    ['/auth/feishu/start', async (req, res) => { calls.push(['start', req.url]); res.writeHead(303, { location: 'https://accounts.feishu.cn/' }); res.end(); }],
    ['/auth/feishu/callback', async (req, res) => { calls.push(['callback', req.url]); res.writeHead(200, { 'content-type': 'text/html' }); res.end('ok'); }],
  ]));
  const response = () => ({ status: undefined, headers: {}, body: '', writeHead(status, h = {}) { this.status = status; this.headers = h; }, end(body = '') { this.body = body; } });
  let dispatched = false;
  const next = async () => { dispatched = true; };
  const start = response();
  await bridge({ method: 'GET', url: '/auth/feishu/start', headers: { 'sec-fetch-site': 'cross-site' } }, start, next);
  assert.equal(start.status, 303);
  const callback = response();
  await bridge({ method: 'GET', url: '/auth/feishu/callback?state=x&code=y', headers: {} }, callback, next);
  assert.equal(callback.status, 200);
  for (const [method, url] of [['GET', '/auth/feishu/login'], ['GET', '/'], ['GET', '/auth/feishu/startx'], ['POST', '/auth/feishu/callback'],
    // The native login methods own every non-Feishu path: token recovery and the QR
    // exchange must still reach the waterfall and their handlers untouched.
    ['GET', '/?token=PRIVATE_LAUNCH_TOKEN'], ['GET', '/?login=qr'], ['POST', '/?login=qr'], ['GET', '/pairing/client.js'], ['POST', '/pairing/start']]) {
    await bridge({ method, url, headers: {} }, response(), next);
  }
  assert.equal(dispatched, true, 'unbridged requests reach the waterfall');
  assert.deepEqual(calls, [['start', '/auth/feishu/start'], ['callback', '/auth/feishu/callback?state=x&code=y']]);
});

test('a fresh cross-site login completes through the bridge; route admission never runs', async t => {
  const listeners = [];
  const f = fixture({}, {}, undefined, [], ctx => { ctx.on = (name, listener) => { listeners.push(listener); return () => { const at = listeners.indexOf(listener); if (at !== -1) listeners.splice(at, 1); }; }; });
  t.after(() => f.close());
  const bridge = listeners.find(listener => listener.name === 'feishuOAuthBridge');
  assert.equal(typeof bridge, 'function');
  const via = async (url, headers = {}) => {
    const res = { status: undefined, headers: {}, body: '', writeHead(status, h = {}) { this.status = status; this.headers = h; }, end(body = '') { this.body = body; } };
    await bridge({ method: 'GET', url, headers: { host: 'dsh.example', ...headers } }, res, async () => { throw Error('route admission must not run for bridged paths'); });
    return res;
  };
  const began = await via('/auth/feishu/start');
  assert.equal(began.status, 303);
  const state = new URL(began.headers.location).searchParams.get('state');
  const cookie = began.headers['set-cookie'].split(';')[0];
  assert.match(began.headers['set-cookie'], /HttpOnly; SameSite=Lax/);
  // Exactly the headers the webserver fence refuses: the Feishu redirect navigation.
  const done = await via(`/auth/feishu/callback?state=${state}&code=code`, { cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
  assert.equal(done.status, 200);
  assert.match(String(done.headers['set-cookie']), /-session=/);
  assert.ok(f.routes.has('/auth/feishu/callback'), 'the exact route stays registered as the non-fence fallback');
});

test('legacy hosts (no registry, no gateway) get the root wall automatically; rootPage: false opts out', async () => {
  const { legacyConnection } = await import('./oauth.test.js');
  const auto = fixture({}, {}, legacyConnection());
  assert.ok(auto.routes.has('/'));
  await auto.close();
  const off = fixture({ rootPage: false }, {}, legacyConnection());
  assert.equal(off.routes.has('/'), false);
  await off.close();
});

test('through mountSettings, provider hosts join the registry and leave "/" to the gateway', async () => {
  const providers = [], routes = new Map(), listeners = [], disposers = [];
  const registry = { register(provider) { providers.push(provider); } };
  const connection = { isTrustedRequest: () => true, createPeer: () => ({ peer: true }), browserPeer: {} };
  const ctx = {
    connection,
    webServer: { protocol: 'https:', register(route) { if (routes.has(route.path)) throw Error('duplicate'); routes.set(route.path, route); return () => routes.delete(route.path); } },
    reflect: { get(name) { return name === 'connection.authentication' ? registry : name === 'connection' ? connection : undefined; } },
    on(name, listener) { if (name === 'loader/volatile-update') return () => {}; listeners.push(listener); return () => { const at = listeners.indexOf(listener); if (at !== -1) listeners.splice(at, 1); }; },
    effect(setup) { disposers.push(setup()); },
    logger: { warn() { throw Error('activation must not fail'); } },
  };
  mountSettings(ctx, { enabled: true, appId: 'app', appSecret: 'secret', publicUrl: '' });
  assert.equal(providers.length, 1);
  assert.equal(routes.has('/'), false);
  assert.ok(routes.has('/auth/feishu/login'));
  assert.equal(listeners.filter(listener => listener.name === 'feishuRootEntry' || listener.name === 'feishuOAuthBridge').length, 2);
  for (const dispose of disposers.reverse()) await dispose?.();
});

test('a client abort while the response is held releases the hooks', async () => {
  const res = new FakeResponse();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pending = createRootEntry()({ method: 'GET', url: '/', headers: {} }, res, async () => {
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
    res.write('<!doctype html><html><head></head><body><section>partial');
    await gate;
    res.end();
  });
  assert.equal(Object.hasOwn(res, 'writeHead'), true, 'hooks are installed while held');
  res.emit('close');
  assert.equal(Object.hasOwn(res, 'writeHead'), false, 'hooks dropped when the client goes away');
  assert.equal(Object.hasOwn(res, 'end'), false);
  assert.equal(Object.hasOwn(res, 'flushHeaders'), false);
  release();
  await pending;
});
