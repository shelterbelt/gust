# gmail-smart-tagging container image.
#
# Single-image, dual-runtime: ships Node 22 + Python 3.11 so both the TS
# worker (`npm start`) and the Python training pipeline (`make train …`)
# run in the same image. The runtime stays up via docker compose; training
# is invoked on demand via `docker compose run --rm gst make train …`.
#
# Volumes (declared in docker-compose.yml, not VOLUME-d here to keep
# permissions predictable on Linux hosts):
#   /app/secrets   OAuth token, mounted read-write so Python can persist
#                  refreshed access tokens. Never copied into the image.
#   /app/data      data/raw/, data/prepared/, data/state/ — training cache
#                  + runtime cursor + deadletter log.
#   /app/models    model-v{N}.json artifacts; models/current.json is the
#                  symlink the runtime hot-reloads.
#   /app/config    config.yml lives here; the example is baked into the
#                  image so a fresh deploy can still read configuration
#                  via GST_CONFIG=/app/config/config.example.yml.

# No platform pin. This combined image is for local dev + `make docker-verify`
# / `docker-train` only — it is NOT the deployed artifact. The images pushed to
# the cluster (Dockerfile.worker / Dockerfile.trainer) pin linux/amd64 for the
# GKE target; here we build natively for the build host (arm64 Macs, arm64
# EC2/t4g, or amd64 servers) to avoid emulation and platform-mismatch friction.
FROM node:22-bookworm-slim

# Python 3.11 ships in Debian bookworm; matches requires-python in pyproject.toml.
# build-essential is needed only as a safety net — wheels exist for
# numpy/scipy/scikit-learn on linux/amd64 and linux/arm64.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 python3-venv python3-pip \
        make ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Node deps first — best cache layer, changes least often.
COPY package.json package-lock.json ./
RUN npm ci

# Python deps next. requirements-dev.txt pulls in the runtime requirements
# (numpy/scipy/scikit-learn/googleapis) plus pytest + ruff. We install the
# dev set so `make verify` runs the same inside the container as on the host.
COPY requirements.txt requirements-dev.txt pyproject.toml ruff.toml ./
RUN python3 -m venv .venv \
    && .venv/bin/pip install --upgrade pip \
    && .venv/bin/pip install --no-cache-dir -r requirements-dev.txt

# Tooling configs that the lint/test scripts read.
COPY Makefile tsconfig.json eslint.config.js vitest.config.ts ./

# Committed model fixture + schema doc — not gitignored, baked in so the
# tests that load models/example.json pass inside the container.
COPY models/README.md models/example.json ./models/

# Config example baked in (concrete config/config.yml is bind-mounted at run).
COPY config/ ./config/

# Source — copied last so code edits invalidate as few layers as possible.
COPY src/ ./src/
COPY training/ ./training/
COPY tests/ ./tests/

# Ops web UI: copy the SPA sources and build them so web/dist exists. Needed
# both for `make verify` inside the image (typecheck + the jsdom vitest project
# reference web/) and so the worker can serve the UI when GST_UI_ENABLED=true.
COPY web/ ./web/
RUN npm run build:web

EXPOSE 8080

# Default to the long-running worker. Override with `make train …`,
# `npm run gmail:watch`, `npm run reclassify -- <id>`, etc.
CMD ["npm", "start"]
