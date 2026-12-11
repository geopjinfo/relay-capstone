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
{{- $value := .Values.worker.poolMax -}}
{{- if eq $value nil -}}
{{- $concurrency := include "relay.wholeNumber" (dict "setting" "worker.concurrency" "value" .Values.worker.concurrency) | atoi -}}
{{- $value = add1 $concurrency -}}
{{- end -}}
{{- include "relay.wholeNumber" (dict "setting" "worker.poolMax" "value" $value) -}}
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
{{- $setting := printf "%s.env.%s" .component .key -}}
{{- include "relay.wholeNumber" (dict "setting" $setting "value" (get $env .key)) -}}
{{- else -}}
{{- .fallback -}}
{{- end -}}
{{- end -}}

{{- define "relay.wholeNumber" -}}
{{- $value := toString .value -}}
{{- /* Helm can decode YAML integers as floats. Format integral values in decimal. */ -}}
{{- if and (kindIs "float64" .value) (eq .value (floor .value)) -}}
{{- $value = printf "%.0f" .value -}}
{{- end -}}
{{- if not (regexMatch "^[0-9]+$" $value) -}}
{{- fail (printf "%s must be a whole number" .setting) -}}
{{- end -}}
{{- if gt (len $value) 9 -}}
{{- fail (printf "%s is too large (at most 9 digits)" .setting) -}}
{{- end -}}
{{- atoi $value -}}
{{- end -}}

{{- define "relay.replicas" -}}
{{- if ne .value nil -}}
{{- include "relay.wholeNumber" . -}}
{{- end -}}
{{- end -}}

{{- define "relay.kedaMaxReplicas" -}}
{{- include "relay.replicas" (dict "setting" "keda.maxReplicas" "value" .Values.keda.maxReplicas) | default "1" -}}
{{- end -}}

{{- define "relay.connectionBudget" -}}
{{- $replicas := include "relay.replicas" (dict "setting" "worker.replicas" "value" .Values.worker.replicas) | default "1" | atoi -}}
{{- $kedaMaxReplicas := include "relay.kedaMaxReplicas" . | atoi -}}
{{- $replicaSetting := "worker.replicas" -}}
{{- if .Values.keda.enabled -}}
{{- $replicas = $kedaMaxReplicas -}}
{{- $replicaSetting = "keda.maxReplicas" -}}
{{- end -}}
{{- $workerPool := include "relay.workerPoolMax" . | atoi -}}
{{- $workerConnections := add1 $workerPool -}}
{{- $apiPool := include "relay.apiPoolMax" . | atoi -}}
{{- $apiReplicas := include "relay.replicas" (dict "setting" "api.replicas" "value" .Values.api.replicas) | default "1" | atoi -}}
{{- $connections := add (mul $replicas $workerConnections) (mul $apiReplicas $apiPool) -}}
{{- /* The gateway login's CONNECTION LIMIT holds every replica to 10 together (REQ-597). */ -}}
{{- $gatewayConnections := ternary 10 0 (dig "enabled" false (.Values.gateway | default dict)) -}}
{{- $connections = add $connections $gatewayConnections -}}
{{- $maxConnections := dig "maxConnections" 100 (.Values.postgres | default dict) | int64 -}}
{{- if gt $connections $maxConnections -}}
{{- fail (printf "Postgres connection budget exceeded: relay requires %d connections, but postgres.maxConnections is %d. Reduce %s, api.replicas or the pool sizes, or increase the server budget and update postgres.maxConnections" $connections $maxConnections $replicaSetting) -}}
{{- end -}}
{{- end -}}

{{- define "relay.drainBudget" -}}
{{- $graceSeconds := ternary 30 .Values.worker.terminationGracePeriodSeconds (eq .Values.worker.terminationGracePeriodSeconds nil) | int64 -}}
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
