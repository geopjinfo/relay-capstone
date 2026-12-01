#!/usr/bin/env bash
# Checks the observability profile's config with each tool's own validator (REQ-273): promtool
# on the Prometheus config, rules and rule unit tests, amtool on the Alertmanager config and its
# routes, Loki's -verify-config, and alloy validate.
# Needs Docker and the pinned images from compose.yaml.
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
o="$repo/ops/observability"
image() { docker compose -f "$repo/compose.yaml" --profile observability config --images 2>/dev/null | grep -m1 "$1"; }
prom=$(image prom/prometheus)
loki=$(image grafana/loki)
alloy=$(image grafana/alloy)
am=$(image prom/alertmanager)
echo "==> promtool check config"
docker run --rm --entrypoint promtool -v "$o/prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
  -v "$o/prometheus/rules:/etc/prometheus/rules:ro" "$prom" check config /etc/prometheus/prometheus.yml
echo "==> promtool test rules"
docker run --rm --entrypoint promtool -v "$o/prometheus:/p:ro" "$prom" test rules /p/tests/relay-rules.test.yml
echo "==> amtool check-config and routes"
amtool() { docker run --rm --entrypoint amtool -v "$o/alertmanager:/a:ro" "$am" "$@"; }
amtool check-config /a/alertmanager.yml
route() {
  got=$(amtool config routes test --config.file=/a/alertmanager.yml "${@:2}")
  [ "$got" = "$1" ] || { echo "route for ${*:2}: want $1, got $got" >&2; exit 1; }
}
route page severity=page alertname=RelayApiDown
route page severity=page slo=availability alertname=RelayAvailabilityBudgetBurn
route ticket severity=ticket alertname=RelayQueueBackingUp
route ticket alertname=Unlabelled
echo "==> loki -verify-config"
docker run --rm -v "$o/loki/loki.yml:/etc/loki/loki.yml:ro" "$loki" -config.file=/etc/loki/loki.yml -verify-config
echo "==> alloy validate"
docker run --rm -e COMPOSE_PROJECT_NAME=relay -v "$o/alloy/config.alloy:/c.alloy:ro" "$alloy" validate /c.alloy
echo "obs:check passed"
