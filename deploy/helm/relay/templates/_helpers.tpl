{{/* The release-scoped name every object starts with. */}}
{{- define "relay.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "relay.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{/* Selector labels for one component: api, worker or migrate. */}}
{{- define "relay.selector" -}}
app.kubernetes.io/name: {{ .root.Chart.Name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/* repository@digest when a digest is set (REQ-270 pins by digest), else repository:tag. */}}
{{- define "relay.image" -}}
{{- if .digest -}}
{{- if not (regexMatch "^sha256:[0-9a-f]{64}$" .digest) -}}
{{- fail (printf "image digest %q is not sha256:<64 hex>" .digest) -}}
{{- end -}}
{{- printf "%s@%s" .repository .digest -}}
{{- else -}}
{{- printf "%s:%s" .repository .tag -}}
{{- end -}}
{{- end -}}

{{- define "relay.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "relay.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Plain env from a map, sorted so a render is stable. A key the chart sets itself is refused, so
a pod never carries one variable twice. Call with (dict "env" <map> "owned" <list>).
*/}}
{{- define "relay.env" -}}
{{- $env := .env -}}
{{- $owned := .owned -}}
{{- range $k := keys $env | sortAlpha }}
{{- if has $k $owned }}
{{- fail (printf "%s is set by the chart; use its value instead of env" $k) }}
{{- end }}
- name: {{ $k }}
  value: {{ index $env $k | toString | quote }}
{{- end -}}
{{- end -}}

{{- define "relay.workerPoolMax" -}}
{{- .Values.worker.poolMax | default (add1 (int .Values.worker.concurrency)) -}}
{{- end -}}

{{/* Keep these defaults in sync with the API and worker env schemas. */}}
{{- define "relay.apiPoolMax" -}}
{{- include "relay.envInteger" (dict "component" "api" "env" .Values.api.env "key" "DATABASE_POOL_MAX" "fallback" 10) -}}
{{- end -}}

{{- define "relay.workerDrainMs" -}}
{{- include "relay.envInteger" (dict "component" "worker" "env" .Values.worker.env "key" "WORKER_DRAIN_MS" "fallback" 30000) -}}
{{- end -}}

{{- define "relay.envInteger" -}}
{{- $env := .env | default dict -}}
{{- if hasKey $env .key -}}
{{- $value := get $env .key | toString -}}
{{- if not (regexMatch "^[0-9]+$" $value) -}}
{{- fail (printf "%s.env.%s must be a whole number (0 or greater)" .component .key) -}}
{{- end -}}
{{- $value -}}
{{- else -}}
{{- .fallback -}}
{{- end -}}
{{- end -}}

{{- define "relay.connectionBudget" -}}
{{- $replicas := ternary 1 .Values.worker.replicas (eq .Values.worker.replicas nil) -}}
{{- $replicaSetting := "worker.replicas" -}}
{{- if .Values.keda.enabled -}}
{{- $replicas = .Values.keda.maxReplicas -}}
{{- $replicaSetting = "keda.maxReplicas" -}}
{{- end -}}
{{- $workerPool := include "relay.workerPoolMax" . | trim -}}
{{- $workerConnections := add1 (int64 (coalesce (float64 $workerPool) (int64 $workerPool))) -}}
{{- $apiPool := include "relay.apiPoolMax" . | atoi -}}
{{- $apiReplicas := ternary 1 .Values.api.replicas (eq .Values.api.replicas nil) -}}
{{- $connections := add (mul (int64 $replicas) $workerConnections) (mul (int64 $apiReplicas) $apiPool) -}}
{{- $maxConnections := dig "maxConnections" 100 (.Values.postgres | default dict) | int64 -}}
{{- if gt $connections $maxConnections -}}
{{- fail (printf "Postgres connection budget exceeded: relay requires %d connections, but postgres.maxConnections is %d. Reduce %s, api.replicas or the pool sizes, or increase the server budget and update postgres.maxConnections" $connections $maxConnections $replicaSetting) -}}
{{- end -}}
{{- end -}}

{{- define "relay.drainBudget" -}}
{{- $graceSeconds := int64 .Values.worker.terminationGracePeriodSeconds -}}
{{- $drainMs := include "relay.workerDrainMs" . | atoi -}}
{{- if le (mul $graceSeconds 1000) (add $drainMs 5000) -}}
{{- fail (printf "worker.terminationGracePeriodSeconds (%d s) must exceed WORKER_DRAIN_MS (%d ms) plus 5 s. Increase worker.terminationGracePeriodSeconds or reduce worker.env.WORKER_DRAIN_MS" $graceSeconds $drainMs) -}}
{{- end -}}
{{- end -}}

{{/* The read-only root filesystem needs a writable /tmp, as compose's tmpfs gives it. */}}
{{- define "relay.tmpVolume" -}}
- name: tmp
  emptyDir:
    medium: Memory
    sizeLimit: 64Mi
{{- end -}}
