// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { checkPackage, checkSignalPackage } from '../check-package.mjs';

const read = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const compose = read('docker-compose.yml');
const manifest = read('manifest.yaml');

/** Break one thing in the real files, and expect exactly the one complaint about it. */
function broken(text, from, to, complaint) {
  assert.ok(text.includes(from), `the real file no longer contains ${from}`);
  const changed = text.replace(from, () => to);
  const { problems } = text === compose ? checkPackage(changed, manifest) : checkPackage(compose, changed);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], complaint);
}

test('the package as committed is consistent', () => {
  assert.deepEqual(checkPackage(compose, manifest).problems, []);
});

test('the well-known dev key can never be allowed', () => {
  broken(compose, 'ALLOW_DEV_API_KEY=false', 'ALLOW_DEV_API_KEY=true', /dev-admin-key/);
  broken(compose, '- ALLOW_DEV_API_KEY=false', '- UNRELATED=1', /dev-admin-key/);
});

test('the gateway key must come from the install setting', () => {
  broken(compose, 'API_MASTER_KEY=${OPENWA_API_KEY}', 'OTHER_KEY=${OPENWA_API_KEY}', /key from the install setting/);
});

test('privacy ids must be resolved to phone numbers', () => {
  broken(compose, 'RESOLVE_LID_TO_PHONE=true', 'RESOLVE_LID_TO_PHONE=false', /privacy id/);
});

test('files sent in by anyone are never downloaded', () => {
  broken(compose, 'MEDIA_DOWNLOAD_ENABLED=false', 'MEDIA_DOWNLOAD_ENABLED=true', /every file anyone sends/);
  // Left out, upstream's own default is to download.
  broken(compose, '- MEDIA_DOWNLOAD_ENABLED=false', '- UNRELATED=1', /every file anyone sends/);
});

test('the key has the name OpenMasjidOS gives it in Settings', () => {
  const key = YAML.parse(manifest).settings.find((s) => s.key === 'OPENWA_API_KEY');
  assert.match(key.label, /^OpenWA key\b/);
  for (const text of [manifest, read('README.md')]) assert.doesNotMatch(text, /gateway key/i);
});

test('rate limits that would cut a large send short are refused', () => {
  broken(compose, 'RATE_LIMIT_LONG_LIMIT=18000', 'RATE_LIMIT_LONG_LIMIT=600', /RATE_LIMIT_LONG_LIMIT must be at least 12000/);
  broken(compose, 'RATE_LIMIT_MEDIUM_LIMIT=300', 'RATE_LIMIT_MEDIUM_LIMIT=60', /RATE_LIMIT_MEDIUM_LIMIT must be at least 200/);
  broken(compose, '- RATE_LIMIT_LONG_LIMIT=18000', '- UNRELATED=1', /RATE_LIMIT_LONG_LIMIT/);
});

test('the image must be pinned by digest', () => {
  broken(compose, /image: (\S+)@sha256:\S+/.exec(compose)[0], 'image: ghcr.io/rmyndharis/openwa:0.41.5', /tag AND digest/);
});

test('the gateway is never offered to the internet, and ships no default key', () => {
  broken(manifest, 'id: openwa', 'id: openwa\ntunnel: true', /must not set "tunnel"/);
  broken(manifest, 'key: OPENWA_API_KEY', 'key: OPENWA_API_KEY\n    default: masjid', /must NOT ship a default/);
});

// ── signal/ ──────────────────────────────────────────────────────────────────────

const signalCompose = read('signal/docker-compose.yml');
const signalManifest = read('signal/manifest.yaml');

/** Break one thing in signal/'s real files, and expect a complaint about it. */
function brokenSignal(text, from, to, complaint) {
  assert.ok(text.includes(from), `the real file no longer contains ${from}`);
  const changed = text.replace(from, () => to);
  const { problems } = text === signalCompose ? checkSignalPackage(changed, signalManifest) : checkSignalPackage(signalCompose, changed);
  assert.ok(problems.some((p) => complaint.test(p)), `${to}\n${problems.join('\n') || 'no complaint'}`);
}

test('signal/ as committed is consistent', () => {
  assert.deepEqual(checkSignalPackage(signalCompose, signalManifest).problems, []);
});

test('signal-cli, which asks for no key, can never be reached directly', () => {
  brokenSignal(signalCompose, '    environment:\n      MODE', '    ports: ["8080:8080"]\n    environment:\n      MODE', /"signal-cli": "ports" must be left out/);
  brokenSignal(signalCompose, '\nvolumes:', '\n  other:\n    image: x\n\nvolumes:', /"other" is extra/);
  brokenSignal(signalCompose, '"8093:8080"', '"8094:8080"', /"ports" must be/);
  brokenSignal(signalManifest, 'id: signal-gateway', 'id: signal-gateway\ntunnel: true', /must not set "tunnel"/);
});

test('the gateway always has its key', () => {
  brokenSignal(signalCompose, 'OPENMASJID_APP_SECRET: ${OPENMASJID_APP_SECRET:-}', 'OPENMASJID_APP_SECRET: masjid', /"environment" must be/);
  brokenSignal(signalManifest, 'capability: signal', 'capability: other', /"signal" capability/);
  brokenSignal(signalManifest, 'fabric:', 'settings: [{key: A, label: A, type: text}]\nfabric:', /must not ask for settings/);
});

test('neither container can be given more than it needs', () => {
  brokenSignal(signalCompose, '    read_only: true\n', '', /"read_only" must be true/);
  brokenSignal(signalCompose, '      - ALL', '      - NET_RAW', /"cap_drop" must be/);
  brokenSignal(signalCompose, '    read_only: true', '    read_only: true\n    privileged: true', /"privileged" is not a setting/);
  brokenSignal(signalCompose, '- no-new-privileges:true', '- seccomp:unconfined', /only "no-new-privileges:true"/);
  brokenSignal(signalCompose, '# The Signal gateway', '# /var/run/docker.sock', /Docker socket/);
  brokenSignal(signalCompose, '- signal-data:/home', '- /srv:/home', /sensitive host path/);
});

test('signal-cli can start: its /init needs setuid, which no-new-privileges blocks', () => {
  const locked = '    security_opt:\n      - no-new-privileges:true\n';
  brokenSignal(signalCompose, '\n  gateway:', `${locked}\n  gateway:`, /"signal-cli": "security_opt" must be left out/);
  brokenSignal(signalCompose, locked, '', /"gateway": "security_opt" must be/);
});

test('the account is kept where the platform backs it up', () => {
  brokenSignal(signalCompose, '\n  signal-data:', '\n  signal-data:\n    name: mine', /pre-existing Docker volume/);
  brokenSignal(signalCompose, '\n  signal-data:', '\n  signal-data:\n    external: true', /pre-existing Docker volume/);
});

test('voice notes are still downloaded, and messages wait for a listener', () => {
  brokenSignal(signalCompose, 'JSON_RPC_IGNORE_STORIES', 'JSON_RPC_IGNORE_ATTACHMENTS', /"environment" must be/);
  brokenSignal(signalCompose, 'JSON_RPC_RECEIVE_MODE: manual', 'JSON_RPC_RECEIVE_MODE: on-start', /"environment" must be/);
});

test('both Signal images are pinned, the gateway to the version of the package', () => {
  brokenSignal(signalCompose, /image: (bbernhard\S+)/.exec(signalCompose)[0], 'image: bbernhard/signal-cli-rest-api:0.102', /tag AND digest/);
  brokenSignal(signalManifest, /^version: .*$/m.exec(signalManifest)[0], 'version: 0.1.0-dev.999', /tagged with the manifest version/);
  const release = [signalCompose.replace(/signal-gateway:\S+/, 'signal-gateway:0.1.0'), signalManifest.replace(/^version: .*$/m, 'version: 0.1.0')];
  assert.match(checkSignalPackage(...release).problems.join(), /stable release must pin the gateway image/);
  release[0] = release[0].replace('signal-gateway:0.1.0', `signal-gateway:0.1.0@sha256:${'a'.repeat(64)}`);
  assert.deepEqual(checkSignalPackage(...release).problems, []);
});

test('a primary account only, and the warning about the number stays', () => {
  brokenSignal(signalManifest, '## Setting it up', '## Scan the QR code', /QR codes or linked devices/);
  brokenSignal(signalManifest, 'takes it off any phone', 'is fine on any phone', /dedicated phone number/);
});

test('the proxy image is pinned and does not run as root', () => {
  const dockerfile = read('signal/proxy/Dockerfile');
  for (const from of dockerfile.match(/^FROM .*$/gm)) assert.match(from, /@sha256:[0-9a-f]{64}$/);
  assert.match(dockerfile, /^USER node$/m);
});
