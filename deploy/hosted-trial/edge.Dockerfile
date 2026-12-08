# syntax=docker/dockerfile:1
# The hosted showcase trial's edge (REQ-486 part five): Caddy with the trial's routes. Build from
# the repo root. Same base, version and digest as the demo overlay's edge.
FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
COPY deploy/hosted-trial/edge.Caddyfile /etc/caddy/Caddyfile
# Caddy keeps its small state in /tmp, so it runs as nobody on any filesystem.
ENV XDG_DATA_HOME=/tmp/caddy-data XDG_CONFIG_HOME=/tmp/caddy-config
USER nobody
EXPOSE 10000
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
