#!/usr/bin/env bash
# Checks the observability profile's config with each tool's own validator (REQ-273): promtool
# on the Prometheus config, rules and rule unit tests, Loki's -verify-config, and alloy validate.
# Needs Docker and the pinned images from compose.yaml.
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
o="$repo/ops/observability"
image() { docker compose -f "$repo/compose.yaml" --profile observability config --images 2>/dev/null | grep -m1 "$1"; }
prom=$(image prom/prometheus)
loki=$(image grafana/loki)
alloy=$(image grafana/alloy)
echo "==> promtool check config"
docker run --rm --entrypoint promtool -v "$o/prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
  -v "$o/prometheus/rules:/etc/prometheus/rules:ro" "$prom" check config /etc/prometheus/prometheus.yml
echo "==> promtool test rules"
docker run --rm --entrypoint promtool -v "$o/prometheus:/p:ro" "$prom" test rules /p/tests/relay-rules.test.yml
echo "==> loki -verify-config"
docker run --rm -v "$o/loki/loki.yml:/etc/loki/loki.yml:ro" "$loki" -config.file=/etc/loki/loki.yml -verify-config
echo "==> alloy validate"
docker run --rm -e COMPOSE_PROJECT_NAME=relay -v "$o/alloy/config.alloy:/c.alloy:ro" "$alloy" validate /c.alloy
echo "obs:check passed"
