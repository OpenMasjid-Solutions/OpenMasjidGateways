// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
/**
 * The invariants this package must hold, checked locally so a breakage is caught here
 * rather than in the catalog build (by which point the branch has already moved and
 * testers may have pulled it).
 *
 * These mirror OpenMasjidAPPS' own gates — CLAUDE.md §2, §3b and §4C. They are not a
 * substitute for the catalog build, which is authoritative; they are the fast copy.
 * validate-compose.mjs is that repo's file, copied unchanged: when it changes there, copy
 * it again rather than editing it here.
 *
 * Usage: npm ci --ignore-scripts && npm run check
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { validateCompose } from './validate-compose.mjs';

/** What holds for both packages: the catalog's own compose rules, and the platform contract. */
function start(id, composeText, manifestText) {
  const problems = [...validateCompose(composeText).errors];
  const check = (ok, msg) => {
    if (!ok) problems.push(msg);
  };

  const compose = YAML.parse(composeText);
  const manifest = YAML.parse(manifestText);

  check(manifest.id === id, `manifest id must be "${id}" (the platform hard-codes it), got ${JSON.stringify(manifest.id)}`);
  check(typeof manifest.name === 'string' && manifest.name.trim() !== '', 'manifest name is required');
  check(typeof manifest.version === 'string' && manifest.version.trim() !== '', 'manifest version is required');
  check(
    ['displays', 'donations', 'community', 'quran', 'admin', 'utilities'].includes(manifest.category),
    `manifest category ${JSON.stringify(manifest.category)} is not one of the six`,
  );
  return { problems, check, compose, manifest };
}

/** Every broken invariant in the WhatsApp package's two files, as readable sentences. */
export function checkPackage(composeText, manifestText) {
  const { problems, check, compose, manifest } = start('openwa', composeText, manifestText);

  // The gateway holds a live WhatsApp session. It must never be offered to the internet,
  // and it needs no Fabric capability of its own — the platform calls IN to it.
  for (const forbidden of ['tunnel', 'sso', 'notifications', 'stripe', 'domain', 'email', 'whatsapp', 'fabric', 'https']) {
    check(manifest[forbidden] == null, `manifest must not set "${forbidden}" — this app is LAN-only and the platform calls in to it`);
  }

  // ── the image ───────────────────────────────────────────────────────────────────
  const services = Object.keys(compose.services ?? {});
  check(services.length === 1 && services[0] === 'openwa', `expected exactly one service named "openwa", got [${services.join(', ')}]`);

  const svc = compose.services?.openwa ?? {};
  const image = String(svc.image ?? '');
  check(
    /^ghcr\.io\/rmyndharis\/openwa:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/.test(image),
    `image must be the upstream image pinned by tag AND digest, got ${JSON.stringify(image)}`,
  );

  // ── the port the platform finds the gateway on ──────────────────────────────────
  const ports = svc.ports ?? [];
  check(ports.length >= 1, 'the web/API port must stay published — the platform reads ports[0] to find the gateway');
  check(String(ports[0] ?? '').endsWith(':2785'), `ports[0] must map to container port 2785, got ${JSON.stringify(ports[0])}`);

  // ── the session survives a restart ──────────────────────────────────────────────
  const volumes = svc.volumes ?? [];
  check(
    volumes.some((v) => String(v).endsWith(':/app/data')),
    'a named volume must be mounted at /app/data, or every restart forces a re-link',
  );
  check(compose.volumes != null && Object.keys(compose.volumes).length > 0, 'the named volume must be declared');
  for (const [name, def] of Object.entries(compose.volumes ?? {})) {
    check(def == null || def.external !== true, `volume "${name}" must not be external — a listed app owns its storage`);
    check(def == null || def.name == null, `volume "${name}" must not pin an external name — the platform namespaces it`);
  }

  // ── least privilege (CLAUDE.md §4C) ─────────────────────────────────────────────
  check(svc.privileged == null, 'privileged is refused at install');
  check(svc.build == null, 'a listed app references a published image; it never builds on the masjid host');
  for (const key of ['cap_add', 'devices', 'device_cgroup_rules', 'group_add', 'network_mode', 'pid', 'ipc', 'userns_mode', 'cgroup', 'uts']) {
    check(svc[key] == null, `"${key}" is refused at install`);
  }
  check(!/\/var\/run\/docker\.sock/.test(composeText), 'the Docker socket must never appear — not even in a comment; the catalog scans the raw text');
  for (const v of volumes) {
    check(!String(v).startsWith('/') && !String(v).startsWith('.') && !String(v).includes('..'), `volume ${JSON.stringify(v)} bind-mounts a host path`);
  }

  // ── settings the compose actually consumes ──────────────────────────────────────
  const referenced = new Set([...composeText.matchAll(/\$\{([A-Z0-9_]+)(?::-[^}]*)?\}/g)].map((m) => m[1]));
  const declared = new Set((manifest.settings ?? []).map((s) => s.key));
  for (const key of referenced) {
    check(declared.has(key), `compose interpolates \${${key}} but the manifest declares no such setting — the install dialog would never ask for it`);
  }
  for (const key of declared) {
    check(referenced.has(key), `manifest declares setting "${key}" that the compose never uses — it would be collected and silently ignored`);
  }
  check(declared.has('OPENWA_API_KEY'), 'the gateway key setting is missing');
  check(
    (manifest.settings ?? []).find((s) => s.key === 'OPENWA_API_KEY')?.type === 'password',
    'the gateway key must be type: password',
  );
  check(
    !(manifest.settings ?? []).some((s) => s.key === 'OPENWA_API_KEY' && s.default != null),
    'the gateway key must NOT ship a default — a well-known key in a public catalog is the same key on every masjid',
  );

  // ── the decisions that are easy to undo by accident ─────────────────────────────
  const env = (svc.environment ?? []).map(String);
  const has = (line) => env.some((e) => e === line);
  check(has('SEND_PACING_ENABLED=false'), "upstream's send pacer must stay off — the platform owns the one queue, and gives up on a message a second governor keeps refusing");
  check(has('CSP_UPGRADE_INSECURE_REQUESTS=false'), 'without this the setup page renders blank white over plain HTTP (upstream #611/#731)');
  check(has('SIMULATE_TYPING=false'), 'the platform sends its own typing indicators; upstream\'s would stack a second delay');
  check(has('AUTO_START_SESSIONS=true'), 'without this a reboot costs the masjid a re-link');
  check(has('MAX_CONCURRENT_SESSIONS=1'), 'one masjid, one number — this is also the memory bound');
  check(has('ALLOW_DEV_API_KEY=false'), 'without this the gateway may accept the publicly known dev-admin-key');
  check(has('API_MASTER_KEY=${OPENWA_API_KEY}'), 'the gateway must take its key from the install setting, or the key the admin typed opens nothing');
  check(has('RESOLVE_LID_TO_PHONE=true'), 'without this a sender behind a WhatsApp privacy id cannot be matched to the admin command list');

  check(has('MEDIA_DOWNLOAD_ENABLED=false'), 'without this the gateway downloads and keeps every file anyone sends to the number, strangers included');

  // The API throttle must sit above the fastest the platform can send, or a long run of
  // messages is cut off part-way. Figures from OpenMasjidOS notify/whatsapp.ts.
  const REQUESTS_PER_MESSAGE = 5; // session check, number check, typing on, typing off, send
  const FASTEST_MESSAGE_MS = 1500; // the shortest typing indicator
  for (const tier of ['MEDIUM', 'LONG']) {
    const read = (name) => Number(env.find((e) => e.startsWith(`RATE_LIMIT_${tier}_${name}=`))?.split('=')[1]);
    const needed = (read('TTL') / FASTEST_MESSAGE_MS) * REQUESTS_PER_MESSAGE;
    check(read('LIMIT') >= needed, `RATE_LIMIT_${tier}_LIMIT must be at least ${needed} for its window, or a large send is throttled part-way`);
  }

  return { problems, image, version: manifest.version };
}

/** The Signal package's two services, whole: anything added, dropped or changed is a problem.
 *  Images and the health check's timings are looked at separately. */
const SIGNAL_SERVICES = {
  'signal-cli': {
    restart: 'unless-stopped',
    environment: {
      MODE: 'json-rpc',
      JSON_RPC_RECEIVE_MODE: 'manual',
      JSON_RPC_TRUST_NEW_IDENTITIES: 'on-first-use',
      JSON_RPC_IGNORE_STORIES: 'true',
      JSON_RPC_IGNORE_AVATARS: 'true',
      JSON_RPC_IGNORE_STICKERS: 'true',
    },
    volumes: ['signal-data:/home/.local/share/signal-cli'],
    // No security_opt: under no-new-privileges the image's setuid s6-overlay-suexec fails, and it crash-loops.
  },
  gateway: {
    restart: 'unless-stopped',
    depends_on: ['signal-cli'],
    environment: { OPENMASJID_APP_SECRET: '${OPENMASJID_APP_SECRET:-}', UPSTREAM: 'http://signal-cli:8080' },
    ports: ['8093:8080'],
    read_only: true,
    cap_drop: ['ALL'],
    security_opt: ['no-new-privileges:true'],
  },
};

/** Every broken invariant in signal/'s two files, as readable sentences. */
export function checkSignalPackage(composeText, manifestText) {
  const { problems, check, compose, manifest } = start('signal-gateway', composeText, manifestText);

  check(manifest.category === 'utilities', 'manifest category must be "utilities"');
  check(
    isDeepStrictEqual(manifest.fabric, { provides: [{ capability: 'signal' }] }),
    'manifest must provide exactly the "signal" capability — without it OpenMasjidOS issues no key, and the gateway cannot start',
  );
  for (const forbidden of ['tunnel', 'sso', 'notifications', 'stripe', 'domain', 'email', 'whatsapp', 'https']) {
    check(manifest[forbidden] == null, `manifest must not set "${forbidden}" — this app is LAN-only and the platform calls in to it`);
  }
  check(manifest.settings == null, 'manifest must not ask for settings — OpenMasjidOS makes the key itself');
  check(
    /dedicated phone number/i.test(manifest.description) && /takes it off any phone/i.test(manifest.description),
    'the description must say to use a dedicated phone number, and that registering takes it off any phone using it',
  );
  check(
    !/\bqr\b|qrcode|linked devices?/i.test(composeText + manifestText),
    'this app is a primary Signal account: nothing may mention QR codes or linked devices',
  );

  const services = compose.services ?? {};
  for (const name of new Set([...Object.keys(SIGNAL_SERVICES), ...Object.keys(services)])) {
    const wanted = SIGNAL_SERVICES[name];
    if (!wanted || !services[name]) {
      check(false, `expected exactly the services "signal-cli" and "gateway"; "${name}" is ${wanted ? 'missing' : 'extra'}`);
      continue;
    }
    const { image: _image, healthcheck: _healthcheck, ...rest } = services[name];
    for (const key of new Set([...Object.keys(wanted), ...Object.keys(rest)])) {
      check(
        isDeepStrictEqual(rest[key], wanted[key]),
        `service "${name}": "${key}" must be ${JSON.stringify(wanted[key]) ?? 'left out'}, got ${JSON.stringify(rest[key]) ?? 'nothing'}`,
      );
    }
  }
  check(
    isDeepStrictEqual(compose.volumes, { 'signal-data': null }),
    'the only volume must be a plain "signal-data" — the platform names it and backs it up',
  );
  check(
    isDeepStrictEqual(services.gateway?.healthcheck?.test, ['CMD', 'node', 'healthcheck.mjs']),
    'the gateway health check must run healthcheck.mjs inside the container — the proxy has no route without a key',
  );

  const image = String(services['signal-cli']?.image ?? '');
  check(
    /^bbernhard\/signal-cli-rest-api:\d+\.\d+(\.\d+)?@sha256:[0-9a-f]{64}$/.test(image),
    `signal-cli must be the upstream image pinned by tag AND digest, got ${JSON.stringify(image)}`,
  );
  const [gatewayTag, gatewayDigest] = String(services.gateway?.image ?? '').split('@');
  check(
    gatewayTag === `ghcr.io/openmasjid-solutions/signal-gateway:${manifest.version}`,
    `the gateway image must be tagged with the manifest version ${manifest.version}, got ${JSON.stringify(gatewayTag)}`,
  );
  check(
    gatewayDigest ? /^sha256:[0-9a-f]{64}$/.test(gatewayDigest) : /-dev\.\d+$/.test(manifest.version),
    'a stable release must pin the gateway image by digest',
  );

  return { problems, image, version: manifest.version };
}

// ── report ──────────────────────────────────────────────────────────────────────
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [name, dir, check] of [['openwa', '', checkPackage], ['signal-gateway', 'signal/', checkSignalPackage]]) {
    const { problems, image, version } = check(
      readFileSync(`${dir}docker-compose.yml`, 'utf8'),
      readFileSync(`${dir}manifest.yaml`, 'utf8'),
    );
    if (problems.length) {
      console.error(`✗ ${name}: ${problems.length} problem(s):`);
      for (const p of problems) console.error(`   - ${p}`);
      process.exitCode = 1;
    } else {
      console.log(`✓ ${name} is consistent — ${image}, manifest ${version}`);
    }
  }
}
