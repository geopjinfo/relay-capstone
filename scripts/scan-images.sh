#!/usr/bin/env bash
# REQ-271: scans the api and worker images that `gate:graded` just built for known vulnerabilities
# with a pinned trivy image, failing on any HIGH or CRITICAL one that has a fixed version. An
# accepted finding goes in ops/security/trivy-ignore.txt with its reason and a date to look again. Needs Docker and
# the images (relay-api:local, relay-worker:local); the vulnerability database is cached in the
# `relay-trivy-cache` volume between runs.
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
cd "$repo"

TRIVY=aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
images=("$@")
(( ${#images[@]} )) || images=(relay-api:local relay-worker:local)

args=(--rm
  -v /var/run/docker.sock:/var/run/docker.sock
  -v relay-trivy-cache:/root/.cache/trivy
  -v "$repo/ops/security/trivy-ignore.txt:/relay/trivy-ignore.txt:ro")
# Behind a TLS-intercepting proxy the database download needs its CA, as the image builds do.
proxied=0
for v in HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy; do
  if [[ -n ${!v:-} ]]; then args+=(-e "$v"); proxied=1; fi
done
# A proxy on the host's loopback is only reachable from the host's network.
(( proxied )) && args+=(--network host)
if [[ -n ${RELAY_BUILD_CA_FILE:-} ]]; then
  args+=(-v "$RELAY_BUILD_CA_FILE:/relay/extra-ca.crt:ro" -e SSL_CERT_FILE=/relay/extra-ca.crt)
fi

status=0
for image in "${images[@]}"; do
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "scan:images: $image isn't built; run gate:graded or docker compose build first"
    exit 2
  fi
  echo "scan:images: $image"
  # mirror.gcr.io serves the same database as ghcr.io without its anonymous pull limit.
  docker run "${args[@]}" "$TRIVY" image --quiet --table-mode detailed --scanners vuln --severity HIGH,CRITICAL \
    --ignore-unfixed --ignorefile /relay/trivy-ignore.txt --exit-code 3 \
    --db-repository mirror.gcr.io/aquasec/trivy-db:2 \
    --java-db-repository mirror.gcr.io/aquasec/trivy-java-db:1 \
    "$image" || {
    # trivy exits 3 for findings (set above) and 1 for its own errors, such as a failed download.
    code=$?
    if (( code == 3 )); then echo "scan:images: $image has fixable HIGH or CRITICAL findings (above)"
    else echo "scan:images: trivy failed on $image (exit $code); the scan didn't complete"; fi
    status=1
  }
done
exit "$status"
