# syntax=docker/dockerfile:1
# The hosted trial's stand-ins (REQ-486): the pack's mock world and mock model in one small
# service, since a trial runs on sample data and the simulated AI only. Build from the repo root.
# Same base, version and digest as the compose mock services.
FROM python:3.12.16-slim@sha256:191083cdf6c7bda8c76158983163ead5d5cf7b77cf3033e805bb0f5296f51b4b
WORKDIR /pack/scripts
# Only the two servers; the pack's data and tests stay out of the image.
COPY pack/scripts/mock_world.py pack/scripts/mock_provider.py ./
USER nobody
EXPOSE 9210 9001
# One process per port; if either exits, the container exits and the platform restarts it.
CMD ["bash", "-c", "python3 mock_provider.py --port 9001 --name alpha & python3 mock_world.py --port 9210 & wait -n; exit 1"]
