"""Validates a rendered Relay Helm chart (REQ-270), for scripts/helm-check.sh.

Usage: helm_validate.py <kube version> <rendered.yaml> [--pinned] [--keda]

Each object is checked against the strict Kubernetes JSON schema for that version
(yannh/kubernetes-json-schema) or, for KEDA and Prometheus Operator objects, the
datreeio/CRDs-catalog schema: the
schema sets kubeconform reads. Then the chart's own rules are checked. Exits 1 naming every
problem.
"""

import json
import os
import sys
import tempfile
import urllib.request

import jsonschema
import yaml

K8S = "https://raw.githubusercontent.com/yannh/kubernetes-json-schema/master/v{v}-standalone-strict/{f}"
CRDS = "https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{group}/{kind}_{version}.json"
CACHE = os.path.join(tempfile.gettempdir(), "relay-helm-schemas")
PROBLEMS = []


def problem(message):
    PROBLEMS.append(message)


def schema_url(kube, obj):
    group, _, version = obj["apiVersion"].rpartition("/")
    kind = obj["kind"].lower()
    if group.endswith("keda.sh") or group == "monitoring.coreos.com":
        return CRDS.format(group=group, kind=kind, version=version)
    prefix = f"{kind}-{group.split('.')[0]}-{version}" if group else f"{kind}-{version}"
    return K8S.format(v=kube, f=f"{prefix}.json")


def schema(url):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, url.replace("/", "_").replace(":", ""))
    if not os.path.exists(path):
        with urllib.request.urlopen(url, timeout=30) as res, open(path, "wb") as f:
            f.write(res.read())
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def by_kind(objs, kind, component=None):
    found = [
        o
        for o in objs
        if o["kind"] == kind
        and (
            component is None
            or o["metadata"].get("labels", {}).get("app.kubernetes.io/component") == component
        )
    ]
    return found


def one(objs, kind, component):
    found = by_kind(objs, kind, component)
    if len(found) != 1:
        problem(f"want one {kind} for {component}, got {len(found)}")
        return None
    return found[0]


def env_of(container):
    return {e["name"]: e.get("value") for e in container.get("env", [])}


def check_pod(name, pod, pinned):
    sec = pod.get("securityContext", {})
    if sec.get("runAsNonRoot") is not True:
        problem(f"{name}: pod must set runAsNonRoot")
    if pod.get("automountServiceAccountToken") is not False:
        problem(f"{name}: the service account token must not be mounted")
    for c in pod["containers"]:
        names = [e["name"] for e in c.get("env", [])]
        if len(names) != len(set(names)):
            problem(f"{name}/{c['name']}: a variable is set twice")
        cs = c.get("securityContext", {})
        if cs.get("readOnlyRootFilesystem") is not True:
            problem(f"{name}/{c['name']}: root filesystem must be read-only")
        if cs.get("allowPrivilegeEscalation") is not False:
            problem(f"{name}/{c['name']}: privilege escalation must be off")
        if cs.get("capabilities", {}).get("drop") != ["ALL"]:
            problem(f"{name}/{c['name']}: must drop ALL capabilities")
        if not any(m["mountPath"] == "/tmp" for m in c.get("volumeMounts", [])):
            problem(f"{name}/{c['name']}: needs a writable /tmp")
        if pinned and "@sha256:" not in c["image"]:
            problem(f"{name}/{c['name']}: image {c['image']} is not pinned by digest")
        if not c.get("envFrom"):
            problem(f"{name}/{c['name']}: takes no Secret")


def check_rules(objs, pinned, keda):
    api = one(objs, "Deployment", "api")
    worker = one(objs, "Deployment", "worker")
    migrate = one(objs, "Job", "migrate")
    if api:
        pod = api["spec"]["template"]["spec"]
        check_pod("api", pod, pinned)
        c = pod["containers"][0]
        if c["readinessProbe"]["httpGet"]["path"] != "/ready":
            problem("api: readiness must be /ready (REQ-069)")
        if c["livenessProbe"]["httpGet"]["path"] != "/health":
            problem("api: liveness must be /health (REQ-046)")
        if env_of(c).get("RELAY_API_HOST") != "0.0.0.0":
            problem("api: must listen beyond loopback")
        pause = c.get("lifecycle", {}).get("preStop", {}).get("sleep", {}).get("seconds", 0)
        if pod["terminationGracePeriodSeconds"] <= 8 + pause:
            problem("api: grace period must exceed API_DRAIN_MS plus the preStop pause")
    if worker:
        pod = worker["spec"]["template"]["spec"]
        check_pod("worker", pod, pinned)
        c = pod["containers"][0]
        if "readinessProbe" in c:
            problem("worker: serves no traffic, so it takes no readiness probe")
        live = c["livenessProbe"]["httpGet"]
        if live["path"] != "/health" or live["port"] != "metrics":
            problem("worker: liveness must be /health on the metrics port")
        if env_of(c).get("METRICS_HOST") != "0.0.0.0":
            problem("worker: METRICS_HOST must be off loopback for the kubelet's probe")
        if "WORKER_ID" in env_of(c):
            problem("worker: WORKER_ID must stay unset so each pod gets its own (D-414)")
        concurrency = int(env_of(c)["WORKER_CONCURRENCY"])
        if int(env_of(c)["DATABASE_POOL_MAX"]) < concurrency + 1:
            problem("worker: DATABASE_POOL_MAX must be at least WORKER_CONCURRENCY + 1")
        if pod["terminationGracePeriodSeconds"] <= 30:
            problem("worker: grace period must exceed WORKER_DRAIN_MS (30 s)")
        if keda and "replicas" in worker["spec"]:
            problem("worker: KEDA owns the replica count, so the Deployment must not set it")
    if migrate:
        hooks = migrate["metadata"]["annotations"]["helm.sh/hook"].split(",")
        if sorted(hooks) != ["pre-install", "pre-upgrade"]:
            problem("migrate: must run before install and before every upgrade")
        pod = migrate["spec"]["template"]["spec"]
        # A pre-install hook runs before the release's ordinary objects exist.
        account = pod.get("serviceAccountName")
        hook_accounts = {
            o["metadata"]["name"]
            for o in by_kind(objs, "ServiceAccount")
            if "helm.sh/hook" in o["metadata"].get("annotations", {})
        }
        if account not in (None, "default") and account not in hook_accounts:
            problem(f"migrate: ServiceAccount {account} doesn't exist yet when the hook runs")
        check_pod("migrate", pod, pinned)
        if pod["containers"][0]["command"] != ["node", "dist/migrate.js"]:
            problem("migrate: must run dist/migrate.js")
    scaled = by_kind(objs, "ScaledObject")
    if keda:
        if len(scaled) != 1:
            problem(f"want one ScaledObject, got {len(scaled)}")
        else:
            so = scaled[0]["spec"]
            if worker and so["scaleTargetRef"]["name"] != worker["metadata"]["name"]:
                problem("ScaledObject must target the worker Deployment")
            if so["minReplicaCount"] < 1:
                problem("ScaledObject must keep a worker for the audit sealer")
            trigger = so["triggers"][0]
            # Trigger metadata is a free-form map in the CRD, so a misspelled key would pass it.
            keys = set(trigger["metadata"])
            known = {"query", "targetQueryValue", "activationTargetQueryValue"}
            if trigger["type"] != "postgresql" or not keys <= known or "query" not in keys:
                problem(f"ScaledObject trigger: want postgresql with {sorted(known)}, got {sorted(keys)}")
            query = trigger["metadata"].get("query", "")
            for part in ("state = 'leased'", "state = 'ready'", "run_at <= now()", "priority_ms"):
                if part not in query:
                    problem(f"ScaledObject query must count {part}")
            window = (
                so.get("advanced", {})
                .get("horizontalPodAutoscalerConfig", {})
                .get("behavior", {})
                .get("scaleDown", {})
                .get("stabilizationWindowSeconds")
            )
            if window is None:
                problem("ScaledObject must set the HPA's scale-down window: cooldownPeriod can't")
    elif scaled:
        problem("KEDA is off, but a ScaledObject was rendered")
    if by_kind(objs, "Secret"):
        problem("the chart must never create a Secret")


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = {a for a in sys.argv[1:] if a.startswith("--")}
    kube, path = args
    with open(path, encoding="utf-8") as f:
        objs = [o for o in yaml.safe_load_all(f) if o]
    for obj in objs:
        name = f"{obj['kind']}/{obj['metadata']['name']}"
        errors = sorted(
            jsonschema.Draft7Validator(schema(schema_url(kube, obj))).iter_errors(obj),
            key=lambda e: list(e.path),
        )
        for err in errors:
            problem(f"{name}: {'/'.join(map(str, err.path))}: {err.message}")
    # The rules assume well-formed objects, so they run only once the schemas pass.
    if not PROBLEMS:
        check_rules(objs, "--pinned" in flags, "--keda" in flags)
    if PROBLEMS:
        print("\n".join(PROBLEMS), file=sys.stderr)
        sys.exit(1)
    print(f"{path}: {len(objs)} objects valid on Kubernetes {kube}")


if __name__ == "__main__":
    main()
