// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGateway, sweepAttachments } from '../server.mjs';

const SECRET = 'a-long-test-key';
const KEY = { authorization: `Bearer ${SECRET}` };
const NUMBER = '%2B15551234567';
const ACI = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';

/** What reached signal-cli, and how it should answer. */
let seen;
let reply;
let files;
let upSocket;
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
  if (files) {
    if (req.method === 'GET') return res.end(JSON.stringify([...files]));
    return res.writeHead(files.delete(decodeURIComponent(req.url.split('/').pop())) ? 204 : 500).end();
  }
  reply(res);
});
upstream.on('upgrade', (req, socket) => {
  seen.push({ method: req.method, url: req.url, headers: req.headers });
  socket.on('error', () => {});
  upSocket = socket;
  if (req.url.includes(ACI)) return socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
  // The first frame in the same packet as the answer, which is easy to lose.
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc=\r\n\r\nFIRST');
});

let gateway;
let port;
let upstreamUrl;
before(async () => {
  await once(upstream.listen(0, '127.0.0.1'), 'listening');
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  gateway = createGateway({ secret: SECRET, upstream: upstreamUrl });
  await once(gateway.listen(0, '127.0.0.1'), 'listening');
  port = gateway.address().port;
});
after(() => {
  for (const s of [gateway, upstream]) {
    s.close();
    s.closeAllConnections();
  }
});
beforeEach(() => {
  seen = [];
  files = null;
  reply = (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
});

/** node:http, because fetch would tidy up the very paths these tests need to send. */
function ask(method, path, { headers = KEY, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, async (res) => {
      const chunks = [];
      for await (const c of res) chunks.push(c);
      resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const ALLOWED = [
  ['GET', '/v1/about'],
  ['GET', '/v1/accounts'],
  ['POST', `/v1/register/${NUMBER}`],
  ['POST', '/v1/register/+15551234567'],
  ['POST', `/v1/register/${NUMBER}/verify/123456`],
  ['POST', `/v1/register/${NUMBER}/verify/123-456`],
  ['POST', `/v1/accounts/${NUMBER}/pin`],
  ['DELETE', `/v1/accounts/${NUMBER}/pin`],
  ['PUT', `/v1/profiles/${NUMBER}`],
  ['POST', `/v1/unregister/${NUMBER}`],
  ['DELETE', `/v1/devices/${NUMBER}/local-data`],
  ['DELETE', `/v1/devices/${ACI}/local-data`],
  ['GET', `/v1/identities/${NUMBER}`],
  ['GET', `/v1/identities/${ACI}`],
  ['PUT', `/v1/identities/${NUMBER}/trust/${ACI}`],
  ['PUT', `/v1/identities/${ACI}/trust/${NUMBER}`],
  ['POST', '/v2/send'],
  ['GET', '/v1/attachments/abc_-123.m4a'],
  ['DELETE', '/v1/attachments/abc_-123.m4a'],
];

test('it refuses to start without a key', () => {
  for (const secret of [undefined, '', '  \n']) {
    assert.throws(() => createGateway({ secret, upstream: upstreamUrl }), /refusing to start/);
  }
  const script = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script], {
    env: { ...process.env, OPENMASJID_APP_SECRET: ' ', UPSTREAM: upstreamUrl },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /refusing to start/);
});

test('without the right key every address says 401 and nothing else, and nothing goes upstream', async () => {
  const wrong = [
    {},
    { authorization: '' },
    { authorization: 'Bearer' },
    { authorization: 'Bearer ' },
    { authorization: SECRET },
    { authorization: `Basic ${SECRET}` },
    { authorization: `Bearer ${SECRET}x` },
    { authorization: `Bearer ${SECRET.slice(0, -1)}` },
    { 'x-api-key': SECRET },
  ];
  for (const headers of wrong) {
    for (const [method, path] of [...ALLOWED, ['GET', '/'], ['GET', '/v1/health'], ['GET', '/v1/qrcodelink'], ['GET', '/nowhere']]) {
      const r = await ask(method, path, { headers });
      assert.deepEqual([r.status, r.body], [401, ''], `${method} ${path} with ${JSON.stringify(headers)}`);
    }
  }
  assert.deepEqual(seen, []);
});

test('every route on the list is passed on as it was asked', async () => {
  for (const [method, path] of ALLOWED) {
    const r = await ask(method, path);
    assert.deepEqual([r.status, r.body], [200, '{"ok":true}'], `${method} ${path}`);
  }
  assert.deepEqual(seen.map((s) => [s.method, s.url]), ALLOWED);
});

test('everything else is 404, even with the key, and never reaches signal-cli', async () => {
  const refused = [
    ['GET', '/'], ['GET', '/v1/health'], ['GET', '/swagger/index.html'],
    ['GET', '/v1/qrcodelink'], ['GET', '/v1/qrcodelink/raw'], ['GET', '/v1/qrcodelink?device_name=x'],
    ['GET', '/v1/configuration'], ['POST', '/v1/configuration'], ['POST', `/v1/configuration/${NUMBER}/settings`],
    ['GET', `/v1/groups/${NUMBER}`], ['POST', `/v1/groups/${NUMBER}`],
    ['GET', '/fabric'], ['POST', '/fabric/signal/send'],
    // The right path, the wrong method.
    ['POST', '/v1/about'], ['HEAD', '/v1/about'], ['GET', '/v2/send'], ['GET', `/v1/register/${NUMBER}`], ['PUT', `/v1/accounts/${NUMBER}/pin`],
    // Neighbours of the listed routes.
    ['GET', '/v1/attachments'], ['GET', '/v1/attachments/'], ['GET', `/v1/devices/${NUMBER}`], ['POST', `/v1/devices/${NUMBER}`],
    ['DELETE', `/v1/devices/${NUMBER}/1`], ['POST', '/v1/send'], ['PUT', `/v1/accounts/${NUMBER}/settings`],
    // Tricks.
    ['GET', '/v1/about?x=1'], ['GET', '/v1/about/'], ['GET', '//v1/about'], ['GET', '/v1//about'], ['GET', '/V1/about'],
    ['GET', '/v1/about/../groups'], ['GET', '/v1/%61bout'], ['GET', '/v1/about#x'], ['GET', `http://127.0.0.1:${port}/v1/about`],
    ['GET', '/v1/attachments/..'], ['GET', '/v1/attachments/../accounts'], ['GET', '/v1/attachments/%2e%2e%2faccounts'],
    ['GET', '/v1/attachments/..%2f..%2fdata'], ['GET', '/v1/attachments/a%2fb'], ['GET', '/v1/attachments/.hidden'],
    ['GET', `/v1/attachments/${'a'.repeat(201)}`], ['DELETE', '/v1/attachments/a/b'], ['GET', '/v1/attachments/a?x=1'],
    ['POST', '/v1/register/15551234567'], ['POST', '/v1/register/%2B0551234567'], ['POST', '/v1/register/%252B15551234567'],
    ['POST', `/v1/register/${NUMBER}%2Fverify`], ['POST', `/v1/register/${ACI}`], ['POST', `/v1/register/${NUMBER}?captcha=x`],
    ['POST', `/v1/register/${NUMBER}/verify/`], ['POST', `/v1/register/${NUMBER}/verify/12345`], ['POST', `/v1/register/${NUMBER}/verify/12345a`],
    ['POST', '/v1/unregister/me'], ['POST', '/v1/unregister/%2B1'], ['POST', '/v1/unregister/%2B1234567890123456'],
    // Trusting somebody again: only these two methods, and only a whole number or account id.
    ['DELETE', `/v1/identities/${NUMBER}`], ['PUT', `/v1/identities/${NUMBER}`], ['GET', '/v1/identities'], ['GET', '/v1/identities/me'],
    ['GET', `/v1/identities/${NUMBER}/trust/${ACI}`], ['POST', `/v1/identities/${NUMBER}/trust/${ACI}`], ['DELETE', `/v1/identities/${NUMBER}/trust/${ACI}`],
    ['PUT', `/v1/identities/${NUMBER}/trust`], ['PUT', `/v1/identities/${NUMBER}/trust/`], ['PUT', `/v1/identities/${NUMBER}/trust/somebody`],
    ['PUT', `/v1/identities/${NUMBER}/trust/${ACI}x`], ['PUT', `/v1/identities/${NUMBER}/trust/${ACI}/`], ['PUT', `/v1/identities/${NUMBER}/trust/..`],
    ['PUT', `/v1/identities/${NUMBER}/trust/../../groups/${NUMBER}`], ['PUT', `/v1/identities/${NUMBER}/trust/%2e%2e%2f${ACI}`],
    ['PUT', `/v1/identities/${NUMBER}//trust/${ACI}`], ['PUT', `/v1/identities/${NUMBER}/trust/${ACI}?trust_all_known_keys=true`], ['GET', `/v1/identities/${NUMBER}?x=1`],
    // The WebSocket route, asked for without a WebSocket.
    ['GET', `/v1/receive/${NUMBER}`],
  ];
  for (const [method, path] of refused) {
    const r = await ask(method, path);
    assert.deepEqual([r.status, r.body], [404, ''], `${method} ${path}`);
  }
  assert.deepEqual(seen, []);
});

test('the key is not passed on, and the body and its length are', async () => {
  const body = '{"ignore_registered": true, "name": "مسجد"}';
  await ask('DELETE', `/v1/devices/${NUMBER}/local-data`, {
    // Sent in chunks, with no length given.
    headers: { ...KEY, 'content-type': 'application/json', 'transfer-encoding': 'chunked', 'proxy-authorization': KEY.authorization, cookie: 'a=b', 'x-other': '1' },
    body,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].body, body);
  assert.deepEqual(Object.keys(seen[0].headers).sort(), ['connection', 'content-length', 'content-type', 'host']);
  assert.equal(seen[0].headers['content-length'], String(Buffer.byteLength(body)));
});

test('the answer comes back as it was given, and a redirect is neither followed nor offered', async () => {
  const bytes = Buffer.from([0, 255, 13, 10, 128]);
  reply = (res) => res.writeHead(200, { 'content-type': 'audio/aac', 'content-length': bytes.length, 'set-cookie': 'a=b' }).end(bytes);
  const file = await fetch(`http://127.0.0.1:${port}/v1/attachments/a`, { headers: KEY });
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  assert.equal(file.headers.get('content-type'), 'audio/aac');
  assert.equal(file.headers.get('set-cookie'), null);

  reply = (res) => res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"no"}');
  assert.deepEqual(await ask('POST', '/v2/send').then((r) => [r.status, r.body]), [400, '{"error":"no"}']);
  reply = (res) => res.writeHead(204).end();
  assert.equal((await ask('DELETE', '/v1/attachments/a')).status, 204);

  seen = [];
  reply = (res) => res.writeHead(307, { location: 'http://127.0.0.1:1/' }).end();
  const moved = await ask('GET', '/v1/about');
  assert.deepEqual([moved.status, moved.headers.location, seen.length], [307, undefined, 1]);
});

test('a body too large is refused, and a signal-cli that is down or drops out is a 502', async () => {
  assert.equal((await ask('POST', '/v2/send', { body: Buffer.alloc(1024 * 1024 + 1) }).catch(() => ({ status: 413 }))).status, 413);
  assert.deepEqual(seen, []);
  reply = (res) => res.destroy();
  assert.equal((await ask('GET', '/v1/about')).status, 502);
});

test('when the caller hangs up, the request to signal-cli is dropped', async () => {
  const dropped = new Promise((resolve) => {
    reply = (res) => res.on('close', resolve);
  });
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v2/send', headers: KEY });
  req.on('error', () => {});
  req.end('{}');
  while (!seen.length) await new Promise((r) => setTimeout(r, 5));
  req.destroy();
  await dropped;
});

// ── the WebSocket ────────────────────────────────────────────────────────────────

/** Open one by hand, to see the very bytes that arrive. */
async function open(path, headers = KEY, upgrade = 'websocket') {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  let got = Buffer.alloc(0);
  socket.on('data', (d) => {
    got = Buffer.concat([got, d]);
    socket.emit('more');
  });
  const lines = Object.entries({ host: 'x', connection: 'Upgrade', upgrade, 'sec-websocket-key': 'a2V5', 'sec-websocket-version': '13', ...headers });
  socket.write(`GET ${path} HTTP/1.1\r\n${lines.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
  const until = async (ready) => {
    while (!ready(got)) await once(socket, 'more', { signal: AbortSignal.timeout(5000) });
    return got;
  };
  return { socket, until, status: Number(/^HTTP\/1\.1 (\d+)/.exec(await until((b) => b.includes('\r\n\r\n')))[1]) };
}
/** The other end has gone: 'end' for a close, 'close' for a reset. Under the gateway's own
 *  one-second fallback, so that is not what closed it. */
const closed = (socket) => {
  const signal = AbortSignal.timeout(900);
  return socket.destroyed ? undefined : Promise.race(['end', 'close'].map((event) => once(socket, event, { signal })));
};

test('the WebSocket asks for the key first, then for the right address', async () => {
  const path = `/v1/receive/${NUMBER}`;
  const cases = [
    [401, path, {}], [401, path, { authorization: 'Bearer no' }], [401, '/nowhere', {}],
    [404, '/v1/about', KEY], [404, `${path}?timeout=1`, KEY], [404, '/v1/receive/me', KEY], [404, `/v1/receive/../groups/${NUMBER}`, KEY],
    [404, path, KEY, 'h2c'],
  ];
  for (const [status, ...args] of cases) {
    const ws = await open(...args);
    assert.equal(ws.status, status, args[0]);
    await closed(ws.socket);
  }
  assert.deepEqual(seen, []);
  assert.equal((await open(`/v1/receive/${ACI}`)).status, 400, "signal-cli's own refusal comes back");
});

test('frames, pings and pongs pass through untouched, both ways, and the key does not', async () => {
  const ws = await open(`/v1/receive/${NUMBER}`);
  assert.equal(ws.status, 101);
  assert.match(String(await ws.until((b) => b.includes('FIRST'))), /sec-websocket-accept: abc=\r\n/i);
  assert.equal(seen[0].url, `/v1/receive/${NUMBER}`);
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers['sec-websocket-key'], 'a2V5');

  const ping = Buffer.from([0x89, 0x00]);
  const text = Buffer.concat([Buffer.from([0x81, 0x7e, 0x20, 0x00]), Buffer.alloc(0x2000, 0xff)]);
  upSocket.write(Buffer.concat([ping, text]));
  const got = await ws.until((b) => b.subarray(-text.length).equals(text));
  assert.ok(got.subarray(-text.length - 2, -text.length).equals(ping));

  const pong = Buffer.from([0x8a, 0x80, 1, 2, 3, 4]);
  ws.socket.write(pong);
  const [data] = await once(upSocket, 'data');
  assert.ok(data.equals(pong));
  ws.socket.destroy();
});

test('when either side closes or breaks, the other is closed at once', async () => {
  for (const [who, how] of [['client', 'end'], ['client', 'resetAndDestroy'], ['signal-cli', 'end'], ['signal-cli', 'resetAndDestroy']]) {
    const ws = await open(`/v1/receive/${NUMBER}`);
    await ws.until((b) => b.includes('FIRST'));
    const [closing, other] = who === 'client' ? [ws.socket, upSocket] : [upSocket, ws.socket];
    other.resume();
    const gone = closed(other);
    closing[how]();
    await gone;
  }
});

test('the last frame before a close still arrives', async () => {
  const ws = await open(`/v1/receive/${NUMBER}`);
  await ws.until((b) => b.includes('FIRST'));
  upSocket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
  await closed(ws.socket);
  assert.ok((await ws.until(() => true)).subarray(-4).equals(Buffer.from([0x88, 0x02, 0x03, 0xe8])));
});

// ── clearing files away ──────────────────────────────────────────────────────────

test('a file goes on the second hourly sweep that sees it, not the first', async () => {
  files = new Set(['old.jpg', 'a b/ü.m4a']);
  let left = await sweepAttachments(upstreamUrl, new Set());
  assert.deepEqual([...files], ['old.jpg', 'a b/ü.m4a']);
  files.add('new.jpg');
  left = await sweepAttachments(upstreamUrl, left);
  assert.deepEqual([...files], ['new.jpg']);
  assert.deepEqual([...left], ['new.jpg']);
  await sweepAttachments(upstreamUrl, left);
  assert.deepEqual([...files], []);
});

test('a file that could not be deleted is tried again', async () => {
  files = new Set(['stuck']);
  files.delete = () => false;
  assert.deepEqual([...(await sweepAttachments(upstreamUrl, new Set(['stuck'])))], ['stuck']);
});

// ── health, and what is written to the log ───────────────────────────────────────

const runHealthcheck = (url) =>
  new Promise((resolve) => {
    const script = fileURLToPath(new URL('../healthcheck.mjs', import.meta.url));
    spawn(process.execPath, [script], { env: { ...process.env, UPSTREAM: url } }).on('exit', resolve);
  });

test('the health check asks signal-cli itself', async () => {
  reply = (res) => res.writeHead(204).end();
  assert.equal(await runHealthcheck(upstreamUrl), 0);
  assert.equal(seen[0].url, '/v1/health');
  reply = (res) => res.writeHead(500).end();
  assert.equal(await runHealthcheck(upstreamUrl), 1);
  assert.equal(await runHealthcheck('http://127.0.0.1:1'), 1);
});

test('requests write nothing to the log', async (t) => {
  const calls = ['log', 'info', 'warn', 'error'].map((m) => t.mock.method(console, m, () => {}));
  await ask('POST', `/v1/register/${NUMBER}/verify/123456`, { body: '{"pin":"1234"}' });
  await ask('PUT', `/v1/identities/${NUMBER}/trust/${ACI}`, { body: '{"verified_safety_number":"12345"}' });
  await ask('GET', '/nowhere');
  await ask('GET', '/v1/about', { headers: {} });
  reply = (res) => res.destroy();
  await ask('POST', '/v2/send', { body: '{}' });
  assert.deepEqual(calls.map((c) => c.mock.callCount()), [0, 0, 0, 0]);
});
