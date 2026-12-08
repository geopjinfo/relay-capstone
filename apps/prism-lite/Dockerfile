# syntax=docker/dockerfile:1
# Build from the repo root: docker build -f apps/prism-lite/Dockerfile .
# The same pinned base as the api and worker (D-172).
ARG NODE_IMAGE=node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
# REQ-525: the embedding model rides in the image only when asked for, with
# --build-arg PRISM_MODEL=minilm-1 and the vocab's hash. The default build fetches nothing.
ARG PRISM_MODEL=no-model

FROM scratch AS no-model
WORKDIR /models

# Fetched by content hash from this repo's release, so a changed file fails the build (D-1722).
FROM scratch AS minilm-1
ARG MINILM_RELEASE=https://github.com/geopjinfo/relay-capstone/releases/download/models-minilm-1
ARG MINILM_MODEL_SHA256=6fd5d72fe4589f189f8ebc006442dbb529bb7ce38f8082112682524616046452
ARG MINILM_VOCAB_SHA256=07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3
ADD --checksum=sha256:${MINILM_MODEL_SHA256} ${MINILM_RELEASE}/model.onnx /models/minilm-1/model.onnx
ADD --checksum=sha256:${MINILM_VOCAB_SHA256} ${MINILM_RELEASE}/vocab.txt /models/minilm-1/vocab.txt

FROM ${PRISM_MODEL} AS model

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
    pnpm install --frozen-lockfile --filter @relay/prism-lite...
RUN pnpm exec tsc -b apps/prism-lite
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm --filter @relay/prism-lite deploy --prod /out/apps/prism-lite
# The ONNX runtime ships macOS and Windows binaries too (224 MB); the image is Linux only.
RUN find /out/apps/prism-lite/node_modules -type d -path '*/onnxruntime-node/bin/napi-v6/*' \
      \( -name darwin -o -name win32 \) -prune -exec rm -rf {} +

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
# The service runs node alone; npm and its bundled packages are the base image's main source of
# known vulnerabilities (REQ-271), so the runtime image drops them.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /relay/apps/prism-lite
# dist, migrations, the pack data and the ops console only (package.json "files"); root owns them, node only reads them.
COPY --from=build /out/apps/prism-lite ./
# Empty unless the image was built with a model; root owns the files, node only reads them.
COPY --from=model /models /relay/models
ENV PRISM_HOST=0.0.0.0
# The ONNX runtime's usage telemetry stays off (D-1722); the embedder sets this too.
ENV ORT_DISABLE_TELEMETRY=1
USER node
EXPOSE 8090
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PRISM_PORT || '8090') + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/main.js"]
