# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f apps/site/Dockerfile .
# Bases pinned by version and digest so every build starts from the same bytes (D-172).
ARG NODE_IMAGE=node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
ARG CADDY_IMAGE=caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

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
    pnpm install --frozen-lockfile --filter @relay/site... --filter @relay/console...
# The public origin for canonical, Open Graph and sitemap URLs; the default suits compose.
ARG RELAY_SITE_URL=http://127.0.0.1:8085
# Empty leaves "Try it" out of the hero; set it to a hosted trial's #/try page (REQ-486).
ARG RELAY_SITE_TRY_URL=
# Page analytics (REQ-403): off unless built with on. One value sets the links and Caddy's log.
ARG RELAY_SITE_ANALYTICS=off
RUN RELAY_SITE_URL="$RELAY_SITE_URL" RELAY_SITE_ANALYTICS="$RELAY_SITE_ANALYTICS" \
    RELAY_SITE_TRY_URL="$RELAY_SITE_TRY_URL" pnpm --filter @relay/site build

FROM ${CADDY_IMAGE}
ARG RELAY_SITE_ANALYTICS=off
ENV RELAY_SITE_ANALYTICS=${RELAY_SITE_ANALYTICS}
COPY apps/site/Caddyfile /etc/caddy/Caddyfile
COPY apps/site/analytics/on.caddy apps/site/analytics/off.caddy /etc/caddy/analytics/
COPY --from=build /src/apps/site/dist /srv
COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD_PARTY_NOTICES.md /relay/
# Compose runs the root filesystem read-only; Caddy keeps its small state in the /tmp tmpfs.
ENV XDG_DATA_HOME=/tmp/caddy-data XDG_CONFIG_HOME=/tmp/caddy-config
USER nobody
EXPOSE 8080
