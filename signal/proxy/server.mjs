// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
/**
 * The key in front of signal-cli-rest-api, which has none of its own: whoever can reach
 * that can read the masjid's Signal messages and send as it.
 *
 * Every request needs `Authorization: Bearer <OPENMASJID_APP_SECRET>`, checked before the
 * path is looked at, and only the routes below are passed on. Nothing here may log a key,
 * a number, a path or a body: paths carry phone numbers and verification codes.
 */
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const PORT = 8080;
const HOUR_MS = 60 * 60_000;
/** Requests are small JSON. Nothing on the list below uploads a file. */
const MAX_BODY_BYTES = 1024 * 1024;

// Matched against the raw request target, never a decoded one, so a query, a `//`, a `..`
// or any other escape simply is not on the list. Upstream decodes the number twice.
const PHONE = '(?:\\+|%2[Bb])[1-9]\\d{5,14}';
/** A number, or the account id: how somebody who hides their number is known. */
const ACCOUNT = `(?:${PHONE}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})`;
const FILE = '[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}';
const ROUTES = [
  ['GET', '/v1/about'],
  ['GET', '/v1/accounts'],
  ['POST', `/v1/register/${PHONE}`],
  ['POST', `/v1/register/${PHONE}/verify/\\d{3}-?\\d{3}`],
  ['POST', `/v1/accounts/${ACCOUNT}/pin`],
  ['DELETE', `/v1/accounts/${ACCOUNT}/pin`],
  ['PUT', `/v1/profiles/${ACCOUNT}`],
  ['POST', `/v1/unregister/${ACCOUNT}`],
  ['DELETE', `/v1/devices/${ACCOUNT}/local-data`],
  ['GET', `/v1/identities/${ACCOUNT}`],
  ['PUT', `/v1/identities/${ACCOUNT}/trust/${ACCOUNT}`],
  ['POST', '/v2/send'],
  ['GET', `/v1/attachments/${FILE}`],
  ['DELETE', `/v1/attachments/${FILE}`],
].map(([method, path]) => [method, new RegExp(`^${path}$`)]);
const WEBSOCKET_ROUTE = new RegExp(`^/v1/receive/${ACCOUNT}$`);

const digest = (text) => createHash('sha256').update(text).digest();
const pick = (headers, names) => Object.fromEntries(names.filter((n) => headers[n]).map((n) => [n, headers[n]]));

function answer(res, status) {
  // Closing also drops whatever body an unwanted request was still sending.
  res.writeHead(status, { 'content-length': 0, connection: 'close' }).end();
}

/** The whole body, or null when it is too large. Read first, so it is always passed on with
 *  a true length: Node sends a DELETE body of unknown length with no framing at all. */
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Close a socket once what was already written has gone out, and soon even if it cannot. */
function finish(socket) {
  socket.destroySoon();
  setTimeout(() => socket.destroy(), 1000).unref();
}

/** Copy bytes one way, and close `to` as soon as `from` ends, closes or fails. */
function link(from, to) {
  from.pipe(to);
  from.on('end', () => finish(to));
  from.on('close', () => finish(to));
}

export function createGateway({ secret, upstream }) {
  if (!secret?.trim()) throw new Error('OPENMASJID_APP_SECRET is empty: refusing to start without a key');
  const expected = digest(`Bearer ${secret.trim()}`);
  // Hashed, so that both sides have one length and the time taken says nothing about either.
  const authorised = (req) => timingSafeEqual(digest(req.headers.authorization ?? ''), expected);

  const { hostname, port } = new URL(upstream);
  // A connection per request: a reused one can die under a send, and nobody would know
  // whether the message went out.
  const ask = (req, headers) =>
    http.request({ hostname, port, method: req.method, path: req.url, headers, agent: false });

  const server = http.createServer(async (req, res) => {
    if (!authorised(req)) return answer(res, 401);
    if (!ROUTES.some(([method, path]) => method === req.method && path.test(req.url))) return answer(res, 404);

    let body;
    try {
      body = await readBody(req);
    } catch {
      return; // the caller went away
    }
    if (!body) return answer(res, 413);

    // Headers are chosen, not copied, so the key can never go upstream.
    const up = ask(req, { ...pick(req.headers, ['content-type', 'accept']), 'content-length': body.length });
    up.on('response', (reply) => {
      // No `location`: a redirect is not followed here, and must not send the caller's key anywhere.
      res.writeHead(reply.statusCode, pick(reply.headers, ['content-type', 'content-length']));
      pipeline(reply, res, () => {});
    });
    up.on('error', () => (res.headersSent ? res.destroy() : answer(res, 502)));
    res.on('close', () => up.destroy());
    up.end(body);
  });

  // After the opening request the two sockets are joined byte for byte, so frames, pings and
  // pongs arrive exactly as sent.
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {}); // 'close' follows, and does the work
    const refuse = (status) => {
      socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      finish(socket);
    };
    if (!authorised(req)) return refuse(401);
    const isWebSocket = req.method === 'GET' && req.headers.upgrade?.toLowerCase() === 'websocket';
    if (!isWebSocket || !WEBSOCKET_ROUTE.test(req.url)) return refuse(404);

    const up = ask(req, {
      connection: 'Upgrade',
      upgrade: 'websocket',
      ...pick(req.headers, ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']),
    });
    up.on('error', () => refuse(502));
    up.on('response', (reply) => {
      reply.destroy();
      refuse(reply.statusCode);
    });
    up.on('upgrade', (reply, upSocket, upHead) => {
      upSocket.on('error', () => {});
      const accepted = pick(reply.headers, ['sec-websocket-accept', 'sec-websocket-extensions', 'sec-websocket-protocol']);
      socket.write(
        ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket',
          ...Object.entries(accepted).map(([name, value]) => `${name}: ${value}`), '', ''].join('\r\n'),
      );
      socket.write(upHead);
      upSocket.write(head);
      link(socket, upSocket);
      link(upSocket, socket);
      if (socket.destroyed) upSocket.destroy();
    });
    socket.on('close', () => up.destroy());
    up.end();
  });

  return server;
}

/**
 * Delete every attachment that was already there last time (`seen`), and return what is there
 * now. signal-cli keeps every file anybody sends it, and OpenMasjidOS can only delete what
 * arrives while it is listening.
 */
export async function sweepAttachments(upstream, seen) {
  const list = new URL('/v1/attachments', upstream).href;
  const ask = (url, method) => fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  const res = await ask(list, 'GET');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const left = new Set();
  for (const name of await res.json()) {
    const gone = seen.has(name) && (await ask(`${list}/${encodeURIComponent(name)}`, 'DELETE')).ok;
    if (!gone) left.add(name);
  }
  return left;
}

async function sweepForever(upstream) {
  let seen = new Set();
  for (;;) {
    try {
      seen = await sweepAttachments(upstream, seen);
    } catch {
      // Normal at start, while signal-cli is still loading. No detail: it could name a file.
      console.warn('Could not clear old attachments. Trying again in an hour.');
    }
    await sleep(HOUR_MS);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { OPENMASJID_APP_SECRET, UPSTREAM } = process.env;
  try {
    createGateway({ secret: OPENMASJID_APP_SECRET, upstream: UPSTREAM }).listen(PORT, () => {
      console.log(`Signal gateway listening on port ${PORT}.`);
      void sweepForever(UPSTREAM);
    });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  // As process 1 in the container, Node ignores a stop request unless it is handled.
  process.on('SIGTERM', () => process.exit(0));
}
