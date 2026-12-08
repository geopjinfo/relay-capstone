# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f apps/worker/Dockerfile .
# Base pinned by version and digest so every build starts from the same bytes (D-172).
ARG NODE_IMAGE=node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

FROM ${NODE_IMAGE} AS build
ENV CI=true
# Node 25 and later ship without Corepack, so a pinned copy comes from npm; it still runs the
# pnpm that packageManager names (D-1707).
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm install --global --ignore-scripts corepack@0.37.0 && corepack enable
WORKDIR /src
COPY . .
# extra_ca is optional: a build behind a TLS-intercepting proxy passes its CA as a build secret.
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile --filter @relay/worker...
RUN pnpm exec tsc -b apps/worker
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm --filter @relay/worker deploy --prod /out/apps/worker

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
# The service runs node alone; npm and its bundled packages are the base image's main source of
# known vulnerabilities (REQ-271), so the runtime image drops them.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /relay/apps/worker
COPY --from=build /out/apps/worker ./
# Apache-2.0 4(a) and 4(d): the image carries Relay's licence, NOTICE and the dependencies' notices.
COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD_PARTY_NOTICES.md /relay/
# dist/main.js reads ../../../pack/data, so the pack sits where it does in the repo.
COPY --from=build /src/pack/data /relay/pack/data
# The showcase templates migrate seeds with RELAY_SEED_DEMO=true (REQ-509).
COPY --from=build /src/templates /relay/templates
USER node
# Liveness on the metrics listener; it never queries Postgres.
# Liveness on the metrics listener. The probe assumes METRICS_HOST is reachable on loopback
# (127.0.0.1 or 0.0.0.0) and a fixed WORKER_METRICS_PORT; port 0 picks a random port it can't follow.
HEALTHCHECK --interval=5s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.WORKER_METRICS_PORT || '9464') + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
