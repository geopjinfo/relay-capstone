# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f apps/chaos/Dockerfile .
# Demo deployment only (REQ-491); compose.demo.yaml runs it as chaos-gate and chaos.
# The same pinned base as the api and worker (D-172).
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
    pnpm install --frozen-lockfile --filter @relay/chaos...
RUN pnpm exec tsc -b apps/chaos
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm --filter @relay/chaos deploy --prod /out/apps/chaos

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /relay/apps/chaos
COPY --from=build /out/apps/chaos ./
# Apache-2.0 4(a) and 4(d): the image carries Relay's licence, NOTICE and the dependencies' notices.
COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD_PARTY_NOTICES.md /relay/
# The scripted demo model answers from the showcase templates' samples (REQ-509).
COPY --from=build /src/templates /relay/templates
USER node
EXPOSE 8096
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.CHAOS_GATE_PORT || process.env.CHAOS_PORT || '8096') + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
