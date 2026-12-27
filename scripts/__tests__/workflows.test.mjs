// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';

const read = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
const track = YAML.parse(read('.github/workflows/track-upstream.yml'));
const checks = YAML.parse(read('.github/workflows/checks.yml'));
const build = YAML.parse(read('.github/workflows/build-signal-proxy.yml'));
const steps = track.jobs.sync.steps;
const notify = track.jobs.catalog.steps;

test('only the catalog step can see the catalog token', () => {
  const holds = (part) => JSON.stringify(part).includes('CATALOG_DISPATCH_TOKEN');
  const { catalog: { steps: _, ...catalog }, ...others } = track.jobs;
  assert.equal(holds({ ...track, jobs: { ...others, catalog } }), false, 'not in another job, nor at workflow or job level');
  assert.equal(holds(build), false);
  assert.equal(notify.length, 1, 'nothing else runs beside it');
  assert.ok(holds(notify[0]));
});

test('packages are installed from the lockfile, without running their scripts', () => {
  for (const s of [...steps, ...notify, ...checks.jobs.check.steps, ...build.jobs.image.steps]) {
    for (const line of (s.run ?? '').split('\n').filter((l) => /\bnpm (ci|i|install|add)\b|\bnpx\b/.test(l))) {
      assert.equal(line.trim(), 'npm ci --ignore-scripts');
    }
  }
});

test('a refused catalog request fails the step', () => {
  assert.match(notify[0].run, /curl --fail /);
});

test('every push and pull request runs the package check and the tests', () => {
  assert.ok('push' in checks.on && 'pull_request' in checks.on);
  const runs = checks.jobs.check.steps.map((s) => s.run);
  assert.ok(runs.includes('npm run check') && runs.includes('npm test'));
  assert.deepEqual(checks.permissions, { contents: 'read' });
});

test('the README names no gateway version, because the updater never edits it', () => {
  assert.doesNotMatch(read('README.md'), /openwa:\d|@sha256:|\bv0\.\d+\.\d+/);
});

test('the tracker checks both packages before committing both, and only to dev', () => {
  const at = (text) => steps.findIndex((s) => s.run?.includes(text));
  assert.equal(steps[0].with.ref, 'dev');
  assert.ok(at('npm run check') !== -1 && at('npm run check') < at('git commit'));
  assert.match(steps[at('git commit')].run, /git add docker-compose\.yml manifest\.yaml signal\/docker-compose\.yml signal\/manifest\.yaml\n/);
  assert.match(steps[at('git commit')].run, /git push origin HEAD:refs\/heads\/dev\n?$/);
});

test('a new Signal version gets its image, before the catalog is told', () => {
  // A push made with the workflow token starts no workflow, so the tracker has to ask.
  assert.equal(track.jobs['signal-image'].uses, './.github/workflows/build-signal-proxy.yml');
  assert.equal(track.jobs['signal-image'].with.ref, 'dev');
  assert.ok(track.jobs.catalog.needs.includes('signal-image'));
  const push = build.jobs.image.steps.find((s) => s.uses?.startsWith('docker/build-push-action@'));
  assert.equal(push.with.platforms, 'linux/amd64,linux/arm64');
  assert.equal(push.with.context, 'signal/proxy');
});

test('every action is pinned to a commit', () => {
  for (const { jobs } of [track, checks, build]) {
    for (const { uses } of Object.values(jobs).flatMap((job) => job.steps ?? [])) {
      if (uses) assert.match(uses, /@[0-9a-f]{40}$/);
    }
  }
});
