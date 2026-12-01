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

echo "==> schemas and chart rules"
python3 "$repo/scripts/helm_validate.py" 1.30.0 "$out/default.yaml"
python3 "$repo/scripts/helm_validate.py" 1.35.0 "$out/pinned-keda.yaml" --pinned --keda

echo "==> renders that must fail"
refuse() { # message, args...
  local want=$1
  shift
  if got=$(helm template relay /c/relay "$@" 2>&1); then
    echo "rendered, but should have failed with: $want" >&2
    exit 1
  fi
  grep -qF "$want" <<<"$got" || { echo "want '$want', got: $got" >&2; exit 1; }
}
refuse 'secrets.migrate is required' --set secrets.api=a,secrets.worker=w
refuse 'secrets.worker is required' --set secrets.migrate=m,secrets.api=a
refuse 'is not sha256:<64 hex>' "${base[@]}" --set image.api.digest=latest
refuse 'keda.minReplicas must be at least 1' "${base[@]}" "${keda[@]}" --set keda.minReplicas=0
refuse 'keda.secret is required' "${base[@]}" --set keda.enabled=true
echo "helm:check passed"
