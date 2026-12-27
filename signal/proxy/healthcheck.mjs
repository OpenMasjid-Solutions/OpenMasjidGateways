// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 OpenMasjid-Solutions
// Asks signal-cli directly, from inside the container: the proxy has no route without a key.
const ok = await fetch(new URL('/v1/health', process.env.UPSTREAM), { signal: AbortSignal.timeout(5000) }).then(
  (res) => res.ok,
  () => false,
);
process.exit(ok ? 0 : 1);
