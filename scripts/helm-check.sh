#!/usr/bin/env bash
# pnpm helm:check (REQ-270): lints the Helm chart with Helm itself, renders it under several
# value sets, validates every object against the Kubernetes and KEDA JSON schemas (the same
# schema sets kubeconform reads), and checks the chart's own rules. Renders that must fail
# are checked to fail. Needs Docker, python3 with PyYAML and jsonschema, and network access
# to raw.githubusercontent.com for the schemas. Not part of CI.
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
helm_image=mirror.gcr.io/alpine/helm:4.3.2@sha256:a3b9d617c0c30a6c488cebb429c4ba83995a26dc2184599af5fd408a361b2e67
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
helm() { docker run --rm -v "$repo/deploy/helm:/c:ro" "$helm_image" "$@"; }
digest=sha256:$(printf '%064d' 0)
base=(--set secrets.migrate=relay-migrate,secrets.api=relay-api,secrets.worker=relay-worker)
pinned=(--set "image.api.digest=$digest,image.worker.digest=$digest")
keda=(--set keda.enabled=true,keda.secret=relay-keda)

echo "==> helm lint --strict"
helm lint --strict /c/relay "${base[@]}"
helm lint --strict /c/relay "${base[@]}" "${pinned[@]}" "${keda[@]}"

render() { # name, kube version, args...
  local name=$1 kube=$2
  shift 2
  helm template relay /c/relay --kube-version "$kube" "${base[@]}" "$@" >"$out/$name.yaml"
}
echo "==> helm template"
render default 1.30.0
render pinned-keda 1.35.0 "${pinned[@]}" "${keda[@]}"
# REQ-643: the explicit PostgreSQL trigger renders identically to the default.
render explicit-postgresql-keda 1.35.0 "${pinned[@]}" "${keda[@]}" --set keda.trigger=postgresql
cmp "$out/pinned-keda.yaml" "$out/explicit-postgresql-keda.yaml"
render prometheus-keda 1.35.0 --set keda.enabled=true,keda.trigger=prometheus,keda.prometheus.serverAddress=http://prometheus:9090,keda.prometheusRule.enabled=true
grep -Fxq '    - type: prometheus' "$out/prometheus-keda.yaml"
grep -Fxq '        serverAddress: "http://prometheus:9090"' "$out/prometheus-keda.yaml"
grep -Fxq '          max(relay_jobs_due_or_leased{namespace="default",deployment="relay-worker"})' "$out/prometheus-keda.yaml"
grep -Fxq 'kind: PrometheusRule' "$out/prometheus-keda.yaml"
grep -Fq 'alert: RelayWorkersSaturated' "$out/prometheus-keda.yaml"
if grep -Fxq 'kind: TriggerAuthentication' "$out/prometheus-keda.yaml"; then
  echo 'Prometheus scaling must not render PostgreSQL trigger authentication' >&2
  exit 1
fi
if grep -Fxq 'kind: PrometheusRule' "$out/pinned-keda.yaml"; then
  echo 'the saturation PrometheusRule must be disabled by default' >&2
  exit 1
fi
# Optional NetworkPolicies, with and without a Postgres selector and metrics sources.
render netpol 1.30.0 --set networkPolicy.enabled=true,networkPolicy.postgres.podSelector.app=postgres,networkPolicy.postgres.extraFrom[0].namespaceSelector.matchLabels.name=keda
render netpol-no-metrics 1.30.0 --set networkPolicy.enabled=true,networkPolicy.metricsFrom=null
grep -Fxq '  name: relay-postgres' "$out/netpol.yaml"
grep -Fxq '  ingress: []' "$out/netpol-no-metrics.yaml"
if grep -q 'kind: NetworkPolicy' "$out/default.yaml"; then
  echo 'NetworkPolicies must be off by default' >&2
  exit 1
fi
if grep -Fxq '  name: relay-postgres' "$out/netpol-no-metrics.yaml"; then
  echo 'no Postgres policy without a selector' >&2
  exit 1
fi
# REQ-782: multi mode on top of the defaults.
render multi 1.30.0 -f /c/relay/values-multi.yaml --set worker.env.RELAY_SSRF_DENY=203.0.113.9
grep -A1 'name: RELAY_TENANCY' "$out/multi.yaml" | grep -Fxq '              value: "multi"'
grep -A1 'name: RELAY_SSRF_ALLOWLIST' "$out/multi.yaml" | grep -Fxq '              value: ""'
# REQ-785: the noisy-neighbour PrometheusRule is opt-in and reads the release's workers only.
render multi-noisy-neighbour 1.30.0 -f /c/relay/values-multi.yaml --set worker.env.RELAY_SSRF_DENY=203.0.113.9,noisyNeighbourRule.enabled=true
grep -Fq 'alert: RelayNoisyNeighbour' "$out/multi-noisy-neighbour.yaml"
grep -Fq 'max_over_time(relay_org_jobs_due{namespace="default",deployment="relay-worker",org_id!="other"}[2m])) >= 10000' "$out/multi-noisy-neighbour.yaml"
render multi-noisy-neighbour-tuned 1.30.0 -f /c/relay/values-multi.yaml --set worker.env.RELAY_SSRF_DENY=203.0.113.9,noisyNeighbourRule.enabled=true,noisyNeighbourRule.dueShare=0.57,noisyNeighbourRule.for=1h30m
grep -Fq 'over 57% of all due work' "$out/multi-noisy-neighbour-tuned.yaml"
grep -Fxq '          for: 1h30m' "$out/multi-noisy-neighbour-tuned.yaml"
if grep -Fq 'RelayNoisyNeighbour' "$out/multi.yaml"; then
  echo 'the noisy-neighbour PrometheusRule must be disabled by default' >&2
  exit 1
fi
# REQ-410: the AI gateway is absent by default; enabled, it brings its Deployment, Service and
# migrate hook (after Relay's), and with NetworkPolicies only the workers reach its port.
gateway=(--set gateway.enabled=true,secrets.gateway=relay-gateway,secrets.gatewayMigrate=relay-gateway-migrate)
if grep -q 'relay-gateway' "$out/default.yaml"; then
  echo 'the AI gateway must be off by default' >&2
  exit 1
fi
render gateway 1.30.0 "${gateway[@]}"
render gateway-pinned 1.35.0 "${pinned[@]}" "${gateway[@]}" --set image.gateway.digest=$digest
render gateway-netpol 1.30.0 "${gateway[@]}" --set networkPolicy.enabled=true,networkPolicy.postgres.podSelector.app=postgres
render gateway-graded 1.30.0 "${gateway[@]}" --set profile=graded
for kind in Deployment Service; do
  grep -A3 "^kind: $kind" "$out/gateway.yaml" | grep -Fxq '  name: relay-gateway'
done
grep -A3 '^kind: Job' "$out/gateway.yaml" | grep -Fxq '  name: relay-gateway-migrate'
grep -Fxq '          command: ["node", "dist/migrate-main.js"]' "$out/gateway.yaml"
grep -Fxq '    helm.sh/hook-weight: "1"' "$out/gateway.yaml"
grep -Fq "image: \"relay-prism-lite@$digest\"" "$out/gateway-pinned.yaml"
grep -A1 'name: RELAY_PROFILE' "$out/gateway-graded.yaml" | grep -Fxq '              value: "graded"'
grep -A3 '^kind: NetworkPolicy' "$out/gateway-netpol.yaml" | grep -Fxq '  name: relay-gateway'
grep -Fxq '              app.kubernetes.io/component: gateway-migrate' "$out/gateway-netpol.yaml"
render single-api 1.30.0 --set api.replicas=1,api.preStopSeconds=0,worker.env.LOG_LEVEL=debug
# REQ-642: exactly 100 connections, with an unused KEDA ceiling that would exceed the budget.
render scaling-at-budget 1.30.0 --set worker.replicas=10,worker.poolMax=6,api.env.DATABASE_POOL_MAX=15,keda.maxReplicas=100
render scaling-without-postgres 1.30.0 --set postgres=null,worker.replicas=10,worker.poolMax=6,api.env.DATABASE_POOL_MAX=15
render scaling-with-null-env 1.30.0 --set api.env=null,worker.env=null
render scaling-with-null-replicas 1.30.0 --set api.replicas=null,worker.replicas=null,postgres.maxConnections=16
render scaling-with-zero-replicas 1.30.0 --set api.replicas=0,worker.replicas=0,postgres.maxConnections=1
render scaling-with-null-grace 1.30.0 --set worker.terminationGracePeriodSeconds=null,worker.env.WORKER_DRAIN_MS=20000
render scaling-with-digit-strings 1.30.0 --set-string api.replicas=02,worker.replicas=03,worker.poolMax=08
render scaling-with-null-keda-max 1.35.0 "${keda[@]}" --set keda.maxReplicas=null,postgres.maxConnections=26
grep -Fxq '  replicas: 2' "$out/scaling-with-digit-strings.yaml"
grep -Fxq '  replicas: 3' "$out/scaling-with-digit-strings.yaml"
grep -A1 'name: DATABASE_POOL_MAX' "$out/scaling-with-digit-strings.yaml" | grep -Fxq '              value: "8"'
grep -Fxq '  maxReplicaCount: 1' "$out/scaling-with-null-keda-max.yaml"

echo "==> schemas and chart rules"
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/default.yaml"
python3 "$repo/scripts/helm_validate.py" 1.35.0 "$out/pinned-keda.yaml" --pinned --keda
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/single-api.yaml"
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/multi.yaml"
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/multi-noisy-neighbour.yaml"
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/netpol.yaml"
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/netpol-no-metrics.yaml"
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/gateway.yaml"
python3 "$repo/scripts/helm_validate.py" 1.35.0 "$out/gateway-pinned.yaml" --pinned
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/gateway-netpol.yaml"
# One api replica gets no disruption budget, which would block every node drain.
! grep -q 'name: relay-api$' <(grep -A3 '^kind: PodDisruptionBudget' "$out/single-api.yaml") ||
  { echo "a single api replica must not get a PodDisruptionBudget" >&2; exit 1; }

echo "==> renders that must fail"
refuse() { # message, args...
  local want=$1
  shift
  if got=$(helm template relay /c/relay "$@" 2>&1); then
    echo "rendered, but should have failed with: $want" >&2
    exit 1
  fi
  # Helm's own refusals start with "Error:"; anything else is Docker or the pull failing.
  grep -q '^Error:' <<<"$got" || { echo "helm did not run: $got" >&2; exit 1; }
  grep -qF "$want" <<<"$got" || { echo "want '$want', got: $got" >&2; exit 1; }
}
refuse 'secrets.migrate is required' --set secrets.api=a,secrets.worker=w
refuse 'secrets.worker is required' --set secrets.migrate=m,secrets.api=a
refuse 'secrets.api is required' --set secrets.migrate=m,secrets.worker=w
refuse 'api.port and api.metricsPort must differ' "${base[@]}" --set api.metricsPort=8080
refuse 'METRICS_HOST is set by the chart' "${base[@]}" --set worker.env.METRICS_HOST=127.0.0.1
refuse 'keda.maxReplicas must be at least keda.minReplicas' "${base[@]}" "${keda[@]}" --set keda.minReplicas=3,keda.maxReplicas=2
refuse 'is not sha256:<64 hex>' "${base[@]}" --set image.api.digest=latest
refuse 'keda.minReplicas must be at least 1' "${base[@]}" "${keda[@]}" --set keda.minReplicas=0
refuse 'keda.secret is required' "${base[@]}" --set keda.enabled=true
refuse 'keda.prometheus.serverAddress is required' "${base[@]}" --set keda.enabled=true,keda.trigger=prometheus
refuse 'keda.trigger must be postgresql or prometheus' "${base[@]}" --set keda.enabled=true,keda.trigger=invalid
refuse 'noisyNeighbourRule needs worker.env.RELAY_TENANCY=multi' "${base[@]}" --set noisyNeighbourRule.enabled=true
refuse 'noisyNeighbourRule.dueShare must be above 0 and below 1' "${base[@]}" -f /c/relay/values-multi.yaml --set noisyNeighbourRule.enabled=true,noisyNeighbourRule.dueShare=1
refuse 'noisyNeighbourRule.queueWaitP95Seconds must be above 0' "${base[@]}" -f /c/relay/values-multi.yaml --set noisyNeighbourRule.enabled=true,noisyNeighbourRule.queueWaitP95Seconds=0
refuse 'noisyNeighbourRule.for must be a Prometheus duration' "${base[@]}" -f /c/relay/values-multi.yaml --set noisyNeighbourRule.enabled=true,noisyNeighbourRule.for=10min
# REQ-642: KEDA uses its ceiling, and static Deployments use their configured replica count.
refuse 'requires 104 connections, but postgres.maxConnections is 100' "${base[@]}" "${keda[@]}" --set keda.maxReplicas=14
refuse 'requires 107 connections, but postgres.maxConnections is 100' "${base[@]}" --set worker.replicas=11,worker.poolMax=6,api.env.DATABASE_POOL_MAX=15
refuse 'requires 16 connections, but postgres.maxConnections is 15' "${base[@]}" --set api.replicas=null,worker.replicas=null,postgres.maxConnections=15
refuse 'requires 47 connections, but postgres.maxConnections is 46' "${base[@]}" --set-string api.replicas=02,worker.replicas=03,worker.poolMax=08 --set postgres.maxConnections=46
refuse 'worker.env.WORKER_DRAIN_MS must be a whole number' "${base[@]}" --set 'worker.env.WORKER_DRAIN_MS=$(X)'
refuse 'api.env.DATABASE_POOL_MAX must be a whole number' "${base[@]}" --set api.env.DATABASE_POOL_MAX=30.5
refuse 'worker.poolMax must be a whole number' "${base[@]}" --set-string worker.poolMax=6.5
refuse 'worker.poolMax must be a whole number' "${base[@]}" --set worker.poolMax=false
refuse 'api.replicas must be a whole number' "${base[@]}" --set-string api.replicas=1e1
refuse 'worker.replicas must be a whole number' "${base[@]}" --set-string worker.replicas=1.5
refuse 'keda.maxReplicas must be a whole number' "${base[@]}" "${keda[@]}" --set-string keda.maxReplicas=1.5
refuse 'worker.poolMax is too large' "${base[@]}" --set-string worker.poolMax=10000000000000000000
refuse 'api.env.DATABASE_POOL_MAX is too large' "${base[@]}" --set-string api.env.DATABASE_POOL_MAX=1000000000
refuse 'worker.env.WORKER_DRAIN_MS is too large' "${base[@]}" --set-string worker.env.WORKER_DRAIN_MS=1000000000
refuse 'api.replicas is too large' "${base[@]}" --set-string api.replicas=1000000000
refuse 'worker.replicas is too large' "${base[@]}" --set-string worker.replicas=1000000000
refuse 'keda.maxReplicas is too large' "${base[@]}" "${keda[@]}" --set-string keda.maxReplicas=1000000000
refuse 'secrets.gateway is required' "${base[@]}" --set gateway.enabled=true,secrets.gatewayMigrate=m
refuse 'secrets.gatewayMigrate is required' "${base[@]}" --set gateway.enabled=true,secrets.gateway=g
refuse 'gateway.replicas must be a whole number' "${base[@]}" "${gateway[@]}" --set-string gateway.replicas=1.5
# REQ-597: the gateway login's 10 connections tip a release that sits exactly at the budget.
refuse 'requires 110 connections, but postgres.maxConnections is 100' "${base[@]}" "${gateway[@]}" --set worker.replicas=10,worker.poolMax=6,api.env.DATABASE_POOL_MAX=15
# Equality and an override with a fractional second both leave too little time to drain.
refuse 'worker.terminationGracePeriodSeconds (35 s) must exceed WORKER_DRAIN_MS (30000 ms) plus 5 s' "${base[@]}" --set worker.terminationGracePeriodSeconds=35
refuse 'worker.terminationGracePeriodSeconds (35 s) must exceed WORKER_DRAIN_MS (30001 ms) plus 5 s' "${base[@]}" --set worker.terminationGracePeriodSeconds=35,worker.env.WORKER_DRAIN_MS=30001
refuse 'worker.terminationGracePeriodSeconds (30 s) must exceed WORKER_DRAIN_MS (26000 ms) plus 5 s' "${base[@]}" --set worker.terminationGracePeriodSeconds=null,worker.env.WORKER_DRAIN_MS=26000
refuse 'worker.terminationGracePeriodSeconds (0 s) must exceed' "${base[@]}" --set worker.terminationGracePeriodSeconds=0,worker.env.WORKER_DRAIN_MS=0
echo "helm:check passed"
