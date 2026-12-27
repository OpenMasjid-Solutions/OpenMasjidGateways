// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PACKAGES, edit, newestStable, nextDevVersion, parseVersion, pinnedImage, shouldUpdate } from '../sync-upstream.mjs';
import { checkPackage, checkSignalPackage } from '../check-package.mjs';

const A = `sha256:${'a'.repeat(64)}`;
const B = `sha256:${'b'.repeat(64)}`;
const pinned = `ghcr.io/rmyndharis/openwa:0.41.5@${A}`;

test('a newer upstream version is an update', () => {
  assert.equal(shouldUpdate(pinned, '0.41.6', B), true);
  assert.equal(shouldUpdate(pinned, '0.100.0', B), true, 'compared as numbers, not text');
});

test('the same version and digest is already current', () => {
  assert.equal(shouldUpdate(pinned, '0.41.5', A), false);
});

test('an older upstream version is refused, never installed', () => {
  assert.throws(() => shouldUpdate(pinned, '0.41.4', B), /refusing to downgrade/);
  assert.throws(() => shouldUpdate(pinned, '0.9.9', B), /refusing to downgrade/);
});

test('changed content under the pinned version is refused', () => {
  assert.throws(() => shouldUpdate(pinned, '0.41.5', B), /changed after release/);
});

test('a pin that cannot be read is refused rather than guessed at', () => {
  assert.throws(() => shouldUpdate('ghcr.io/rmyndharis/openwa:latest', '0.41.6', B), /refusing to guess/);
});

test('prerelease tags do not hide the newest stable release', () => {
  // The order git prints them in: the prerelease sorts first.
  assert.deepEqual(newestStable(['v0.3.0-dev.1', 'v0.2.0', 'v0.1.2', ''], 'v'), [0, 2, 0]);
  assert.deepEqual(newestStable(['v0.9.0', 'v0.10.0'], 'v'), [0, 10, 0]);
  assert.equal(newestStable(['v0.3.0-dev.1', 'vnext', ''], 'v'), null);
});

test('the dev version counts up, and jumps ahead once stable catches it', () => {
  assert.equal(nextDevVersion('0.3.0-dev.37', [0, 2, 0]), '0.3.0-dev.38');
  assert.equal(nextDevVersion('0.3.0-dev.37', null), '0.3.0-dev.38');
  assert.equal(nextDevVersion('0.3.0-dev.37', [0, 3, 0]), '0.4.0-dev.1');
  assert.equal(nextDevVersion('0.3.0-dev.37', [1, 0, 0]), '1.1.0-dev.1');
  assert.throws(() => nextDevVersion('0.3.0', [0, 2, 0]), /refusing to guess/);
});

// ── signal-cli-rest-api ──────────────────────────────────────────────────────────

const signalPinned = `bbernhard/signal-cli-rest-api:0.102@${A}`;

test('versions have two or three parts, and nothing else is guessed at', () => {
  assert.deepEqual(parseVersion('0.102'), [0, 102, 0]);
  assert.deepEqual(parseVersion('1.2.3'), [1, 2, 3]);
  for (const v of ['0.102-pre', '0.93-1', '0.204-dev', '1798226255-ci', 'latest', '102', '1.2.3.4', '']) {
    assert.equal(parseVersion(v), null, v);
  }
});

test('Signal: newer is an update; older or changed content is refused', () => {
  assert.equal(shouldUpdate(signalPinned, '0.103', B), true);
  assert.equal(shouldUpdate(signalPinned, '1.0', B), true);
  assert.equal(shouldUpdate(signalPinned, '0.102', A), false);
  assert.throws(() => shouldUpdate(signalPinned, '0.99', B), /refusing to downgrade/, 'compared as numbers, not text');
  assert.throws(() => shouldUpdate(signalPinned, '0.102', B), /changed after release/);
  assert.throws(() => shouldUpdate(`bbernhard/signal-cli-rest-api:latest@${A}`, '0.103', B), /refusing to guess/);
});

test('Signal: the dev version stays ahead of the newest signal-v tag, and ignores OpenWA tags', () => {
  const tags = ['signal-v0.1.0', 'signal-v0.2.0-dev.1', 'v0.9.0', ''];
  assert.deepEqual(newestStable(tags, 'signal-v'), [0, 1, 0]);
  assert.deepEqual(newestStable(tags, 'v'), [0, 9, 0]);
  assert.equal(nextDevVersion('0.1.0-dev.1', null), '0.1.0-dev.2');
  assert.equal(nextDevVersion('0.1.0-dev.4', [0, 1, 0]), '0.2.0-dev.1');
});

test('an update changes the pin and the version, and leaves a package the checks accept', () => {
  const read = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
  const to = { version: '9.9.9', digest: B, nextVersion: '9.0.0-dev.1' };
  for (const [pkg, check, changed] of [[PACKAGES[0], checkPackage, 2], [PACKAGES[1], checkSignalPackage, 3]]) {
    const before = read(pkg.compose);
    const { compose, manifest } = edit(pkg, before, read(pkg.manifest), to);
    assert.equal(pinnedImage(pkg, compose), `${pkg.image}:9.9.9@${B}`);
    assert.deepEqual(check(compose, manifest).problems, [], pkg.name);
    assert.equal(check(compose, manifest).version, '9.0.0-dev.1');
    // The comment and the image, and for Signal its own image's tag. Nothing else.
    const was = before.split('\n');
    assert.equal(compose.split('\n').filter((line, i) => line !== was[i]).length, changed);
  }
});
