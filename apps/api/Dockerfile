# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f apps/api/Dockerfile .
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
    pnpm install --frozen-lockfile --filter @relay/api... --filter @relay/console...
RUN pnpm exec tsc -b apps/api
# The api serves the console's static build at /console/ (D-136).
RUN pnpm --filter @relay/console build
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm --filter @relay/api deploy --prod /out/apps/api

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
# The service runs node alone; npm and its bundled packages are the base image's main source of
# known vulnerabilities (REQ-271), so the runtime image drops them.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /relay/apps/api
# Root owns the files, so the node user can read but never change them.
COPY --from=build /out/apps/api ./
# Apache-2.0 4(a) and 4(d): the image carries Relay's licence, NOTICE and the dependencies' notices.
COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD_PARTY_NOTICES.md /relay/
# dist/main.js reads ../../../pack/data (the catalog), so the pack sits where it does in the repo.
COPY --from=build /src/pack/data /relay/pack/data
# The api reads ../../console/dist from its own dist, so the bundle sits beside it.
COPY --from=build /src/apps/console/dist /relay/apps/console/dist
# With RELAY_TEMPLATES on, dist/main.js reads ../../../templates, so the set sits where it does in the repo.
COPY --from=build /src/templates /relay/templates
# Inside a container the api must listen beyond loopback; compose publishes it on 127.0.0.1.
ENV RELAY_API_HOST=0.0.0.0
USER node
EXPOSE 8080
# Liveness only; compose waits on /ready instead (SAD 13.1.6).
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.RELAY_API_PORT ?? '8080') + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
