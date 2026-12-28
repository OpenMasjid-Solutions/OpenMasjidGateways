# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 OpenMasjid-Solutions
#
# No dependencies and no RUN step, so the arm64 image needs no emulation to build.
# node:22.23.5-alpine, pinned to its multi-arch digest.
FROM node:22.23.5-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694

LABEL org.opencontainers.image.title="Signal Gateway" \
      org.opencontainers.image.description="Key-checking proxy in front of signal-cli-rest-api, for OpenMasjidOS." \
      org.opencontainers.image.source="https://github.com/OpenMasjid-Solutions/OpenMasjidGateways" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

WORKDIR /app
COPY server.mjs healthcheck.mjs ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
