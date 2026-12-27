// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
/**
 * Track upstream releases of OpenWA and signal-cli-rest-api — for the DEV CHANNEL ONLY.
 *
 * ── WHY THIS NEVER TOUCHES STABLE ──────────────────────────────────────────────
 *
 * This repo packages someone else's software. An unattended job that moved every
 * masjid onto a brand-new third-party image the moment it appeared would be exactly
 * the supply-chain path OpenMasjidAPPS' own rules warn about: `main/catalog.json` is
 * production with no deploy step in between, so whatever this script decided at 05:23
 * would be live to every masjid by 05:24, reviewed by nobody.
 *
 * So the split is deliberate and is the whole design:
 *
 *   this script  →  the `dev` branch  →  dev catalog (hourly)  →  opted-in testers
 *   a human      →  a release tag     →  stable catalog        →  every masjid
 *
 * Promotion to stable stays a decision someone makes, having looked. That is not
 * caution for its own sake — it is the only review step in the chain.
 *
 * ── WHAT IT GUARANTEES ─────────────────────────────────────────────────────────
 *
 *  1. It pins a DIGEST, never a tag. A tag can be moved to different content; the
 *     digest is the content. This also satisfies the catalog's dev-entry contract.
 *  2. It refuses an image that is not on both linux/amd64 and linux/arm64 — a masjid
 *     on a Raspberry Pi must not be handed an amd64-only build.
 *  3. It keeps the dev version strictly AHEAD of the newest stable tag, because the
 *     catalog's freshness floor silently falls a dev entry back to stable otherwise —
 *     which would look exactly like "the update pipeline works" while shipping nothing.
 *  4. It never moves backwards, and never accepts new content under a version it has
 *     already pinned. Both stop the job with an error, for a person to look at.
 *  5. It writes nothing unless both upstreams could be checked. An error in one holds
 *     back the other too, until somebody has looked.
 *
 * Usage: node scripts/sync-upstream.mjs [--dry-run]
 * Exits 0 with no changes when already current (the normal outcome).
 */
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const PACKAGES = [
  {
    name: 'OpenWA',
    upstream: 'rmyndharis/OpenWA',
    image: 'ghcr.io/rmyndharis/openwa', // as written in the compose file; lowercase on GHCR
    token: 'https://ghcr.io/token?service=ghcr.io&scope=repository:rmyndharis/openwa:pull',
    manifests: 'https://ghcr.io/v2/rmyndharis/openwa/manifests/',
    compose: 'docker-compose.yml',
    manifest: 'manifest.yaml',
    tagPrefix: 'v',
  },
  {
    name: 'signal-cli-rest-api',
    upstream: 'bbernhard/signal-cli-rest-api',
    image: 'bbernhard/signal-cli-rest-api', // Docker Hub
    token: 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:bbernhard/signal-cli-rest-api:pull',
    manifests: 'https://registry-1.docker.io/v2/bbernhard/signal-cli-rest-api/manifests/',
    compose: 'signal/docker-compose.yml',
    manifest: 'signal/manifest.yaml',
    tagPrefix: 'signal-v',
    // Our own image in the same file, whose tag is always the package's version.
    ownImage: 'ghcr.io/openmasjid-solutions/signal-gateway',
  },
];
const DRY_RUN = process.argv.includes('--dry-run');

const die = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

async function json(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) die(`${url} → HTTP ${res.status}`);
  return res.json();
}

/** The newest upstream release tag, e.g. "v0.18.0" → "0.18.0". GitHub leaves prereleases out. */
async function latestUpstreamVersion({ upstream }) {
  const headers = { accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const rel = await json(`https://api.github.com/repos/${upstream}/releases/latest`, headers);
  const tag = String(rel.tag_name ?? '');
  const version = tag.replace(/^v/, '');
  if (!parseVersion(version)) die(`${upstream} tag ${JSON.stringify(tag)} is not a plain X.Y.Z or X.Y release`);
  return version;
}

/**
 * Resolve a tag to its immutable digest AND confirm the architectures, using the
 * anonymous OCI pull flow — the same one a masjid's Docker daemon uses, so if this
 * cannot see the image, neither can they.
 */
async function resolveImage({ image, token: tokenUrl, manifests }, version) {
  const { token } = await json(tokenUrl);
  const accept = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(', ');
  const res = await fetch(`${manifests}${version}`, {
    headers: { authorization: `Bearer ${token}`, accept },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) die(`image ${image}:${version} is not pullable (HTTP ${res.status})`);

  const digest = res.headers.get('docker-content-digest');
  if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? '')) die(`registry returned no usable digest for ${image}:${version}`);

  const body = await res.json();
  const arches = (body.manifests ?? [])
    .map((m) => `${m.platform?.os}/${m.platform?.architecture}`)
    .filter((a) => !a.includes('unknown'));
  for (const need of ['linux/amd64', 'linux/arm64']) {
    if (!arches.includes(need)) {
      die(`${image}:${version} is missing ${need} (has: ${arches.join(', ') || 'none'}) — a masjid on a Pi could not run it`);
    }
  }
  return { digest, arches };
}

/** "1.2.3" → [1, 2, 3] and "0.102" → [0, 102, 0] (signal-cli-rest-api has two parts), or null
 *  for anything else, a prerelease included. */
export const parseVersion = (v) => /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(v)?.slice(1).map((n) => Number(n ?? 0)) ?? null;

/** Negative when a < b, 0 when equal, positive when a > b. */
const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * The newest plain <prefix>X.Y.Z among these tags. Prerelease tags are skipped, not parsed: git
 * sorts v0.3.0-dev.1 above v0.2.0, so taking the first tag would hide the real stable one.
 */
export function newestStable(tags, prefix) {
  const stable = tags.filter((t) => t.startsWith(prefix)).map((t) => parseVersion(t.slice(prefix.length))).filter(Boolean);
  return stable.sort(compareVersions).at(-1) ?? null;
}

/** The newest stable release of this package, so the dev version can stay ahead of it. */
function newestStableTag(prefix) {
  try {
    return newestStable(execFileSync('git', ['tag', '--list', `${prefix}*`], { encoding: 'utf8' }).split(/\r?\n/), prefix);
  } catch {
    return null;
  }
}

/**
 * Whether to move from the pinned image to upstream's latest: false when already current,
 * true to update. Throws when the move needs a person: an older version (the gateway's
 * database may already be migrated past it), or a published tag whose content changed.
 */
export function shouldUpdate(currentImage, version, digest) {
  const [, tag, pinned] = /:([^:@/]+)@(sha256:[0-9a-f]{64})$/.exec(currentImage) ?? [];
  const current = parseVersion(tag ?? '');
  if (!current) throw new Error(`pinned image ${JSON.stringify(currentImage)} is not <repo>:<version>@sha256:… — refusing to guess`);
  const order = compareVersions(parseVersion(version), current);
  if (order < 0) throw new Error(`upstream's latest is ${version}, older than the pinned ${tag} — refusing to downgrade`);
  if (digest === pinned) return false;
  if (order === 0) {
    throw new Error(`upstream's ${version} image changed after release (pinned ${pinned}, now ${digest}) — refusing it until someone has looked at why`);
  }
  return true;
}

/**
 * Next dev version. Normally just bumps N in `X.Y.Z-dev.N`. But if a release has
 * happened since (so the base is no longer ahead of stable), it moves the minor —
 * otherwise the catalog's freshness floor would quietly serve stable instead, and the
 * dev channel would look updated while being a release behind.
 */
export function nextDevVersion(current, stable) {
  const m = /^(\d+)\.(\d+)\.(\d+)-dev\.(\d+)$/.exec(current);
  if (!m) throw new Error(`manifest version ${JSON.stringify(current)} is not X.Y.Z-dev.N — refusing to guess`);
  let [major, minor, patch, n] = m.slice(1).map(Number);
  n += 1;
  if (stable) {
    const [sMaj, sMin] = stable;
    if (compareVersions([major, minor, patch], stable) <= 0) {
      major = sMaj;
      minor = sMin + 1;
      patch = 0;
      n = 1;
      console.log(`  ↑ base moved to ${major}.${minor}.${patch} — stable is now ${stable.join('.')}`);
    }
  }
  return `${major}.${minor}.${patch}-dev.${n}`;
}

const escape = (text) => text.replace(/[.]/g, '\\.');

/** The image this compose file pins for the package's upstream, or undefined. */
export const pinnedImage = (pkg, composeText) =>
  new RegExp(`^\\s*image:\\s*(${escape(pkg.image)}:\\S+)\\s*$`, 'm').exec(composeText)?.[1];

/** Both files, moved to a new upstream image and a new version of this package. */
export function edit(pkg, composeText, manifestText, { version, digest, nextVersion }) {
  const image = escape(pkg.image);
  let compose = composeText
    .replace(new RegExp(`^([ \\t]*#[ \\t]*)${image}:\\S+`, 'm'), `$1${pkg.image}:${version}`)
    .replace(new RegExp(`^([ \\t]*image:[ \\t]*)${image}:\\S+`, 'm'), `$1${pkg.image}:${version}@${digest}`);
  if (pkg.ownImage) {
    compose = compose.replace(new RegExp(`^([ \\t]*image:[ \\t]*)${escape(pkg.ownImage)}:\\S+`, 'm'), `$1${pkg.ownImage}:${nextVersion}`);
  }
  return { compose, manifest: manifestText.replace(/^version:[ \t]*\S+/m, `version: ${nextVersion}`) };
}

// ── run ─────────────────────────────────────────────────────────────────────────

/** What to write for one package, or null when it is already current. */
async function plan(pkg) {
  const composeText = readFileSync(pkg.compose, 'utf8');
  const manifestText = readFileSync(pkg.manifest, 'utf8');

  const currentImage = pinnedImage(pkg, composeText);
  if (!currentImage) die(`no image: line for ${pkg.image} found in ${pkg.compose}`);

  const version = await latestUpstreamVersion(pkg);
  const { digest, arches } = await resolveImage(pkg, version);

  console.log(`\n${pkg.name}`);
  console.log(`upstream latest : ${version}`);
  console.log(`resolved digest : ${digest}  (${arches.join(', ')})`);
  console.log(`currently pinned: ${currentImage}`);

  if (!shouldUpdate(currentImage, version, digest)) {
    console.log('✓ already current — nothing to do.');
    return null;
  }

  const currentVersion = /^version:\s*(\S+)\s*$/m.exec(manifestText)?.[1];
  if (!currentVersion) die(`no version: line found in ${pkg.manifest}`);
  const nextVersion = nextDevVersion(currentVersion, newestStableTag(pkg.tagPrefix));
  console.log(`package ${currentVersion} → ${nextVersion}`);
  return { pkg, version, digest, nextVersion, ...edit(pkg, composeText, manifestText, { version, digest, nextVersion }) };
}

async function main() {
  const updates = [];
  for (const pkg of PACKAGES) {
    const update = await plan(pkg);
    if (update) updates.push(update);
  }

  if (DRY_RUN) {
    console.log('\n(dry run — nothing written)');
    return;
  }

  for (const { pkg, compose, manifest } of updates) {
    writeFileSync(pkg.compose, compose);
    writeFileSync(pkg.manifest, manifest);
  }
  if (updates.length) console.log('\n✓ written.');

  if (process.env.GITHUB_OUTPUT) {
    // One line each: these become a commit message.
    const list = (line) => updates.map(line).join(', ');
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `changed=${updates.length > 0}`,
        `signal=${updates.some((u) => u.pkg.ownImage)}`,
        `summary=${list((u) => `${u.pkg.name} ${u.version} (${u.nextVersion})`)}`,
        `digests=${list((u) => `${u.pkg.name} ${u.digest}`)}`,
        '',
      ].join('\n'),
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((err) => die(err.message));
}
