VENV := .venv
PYTHON := $(VENV)/bin/python
PIP := $(VENV)/bin/pip
PYTEST := $(VENV)/bin/pytest
RUFF := $(VENV)/bin/ruff

# Training-pipeline targets use VERSION to suffix output files
# (sklearn-v{N}.pkl, thresholds-v{N}.json, model-v{N}.json, eval/v{N}.json).
# Bump on every retrain to keep history; the runtime loads models/current.json,
# which is expected to be a symlink to the model artifact you've promoted.
VERSION ?= 1

.PHONY: help install verify test test-ts test-py lint lint-ts lint-py typecheck clean \
        pull-data prepare fit tune export train eval trainer-serve trainer-dev

help:
	@echo "Targets:"
	@echo "  install    install node + python dev dependencies"
	@echo "  verify     run all checks: typecheck, lint, test"
	@echo "  test       run all tests (ts + py)"
	@echo "  lint       run all linters"
	@echo "  typecheck  run typescript typechecker"
	@echo "  clean      remove build artifacts and caches"
	@echo ""
	@echo "Training pipeline (set VERSION=N to bump the model version):"
	@echo "  pull-data  fetch labeled mail from Gmail into data/raw/"
	@echo "  prepare    featurize cached mail into data/prepared/"
	@echo "  fit        train OvR L1 LR on prepared features"
	@echo "  tune       pick per-label F1-optimal thresholds"
	@echo "  export     write models/model-v\$$(VERSION).json"
	@echo "  train      end-to-end: pull-data -> prepare -> fit -> tune -> export"
	@echo "  eval       print micro/macro F1 + top/bottom 10 labels"
	@echo "  trainer-serve  run the trainer service (HUD + API) locally"
	@echo "  trainer-dev    run the trainer HUD with auth bypass + live reload"
	@echo ""
	@echo "Docker:"
	@echo "  docker-build        build gmail-smart-tagging:latest (local dev)"
	@echo "  docker-push-worker  build worker for amd64 + push to GHCR (deploy)"
	@echo "  docker-up      start the long-running worker (detached)"
	@echo "  docker-down    stop + remove the worker container"
	@echo "  docker-logs    tail container logs"
	@echo "  docker-verify  run the full test suite inside the image"
	@echo "  docker-train   one-shot training run (VERSION=N)"
	@echo "  docker-shell   open a shell inside the image (debugging)"

$(PYTEST): requirements-dev.txt
	python3 -m venv $(VENV)
	$(PIP) install -U pip
	$(PIP) install -r requirements-dev.txt
	@touch $(PYTEST)

install: $(PYTEST)
	npm install

typecheck:
	npm run typecheck

lint-ts:
	npm run lint

lint-py: $(PYTEST)
	$(RUFF) check training/

lint: lint-ts lint-py

test-ts:
	npm test

test-py: $(PYTEST)
	$(PYTEST)

test: test-ts test-py

verify: typecheck lint test

# ---- Training pipeline --------------------------------------------------

pull-data: $(PYTEST)
	$(PYTHON) -m training.pull_data

prepare: $(PYTEST)
	$(PYTHON) -m training.prepare

fit: $(PYTEST)
	$(PYTHON) -m training.train --version $(VERSION)

tune: $(PYTEST)
	$(PYTHON) -m training.tune_thresholds --version $(VERSION)

export: $(PYTEST)
	$(PYTHON) -m training.export --version $(VERSION)

# Promote a trained artifact: upload model-v$(VERSION).json + overwrite
# current.json in $GST_ARTIFACTS_BUCKET. Kept separate from `train` so the
# operator can review `make eval` before promoting; the trainer CronJob
# chains `train` then `publish` for hands-off weekly retrains.
publish: $(PYTEST)
	$(PYTHON) -m training.publish --version $(VERSION)

# Composes the full retrain. Halts on any step's nonzero exit because
# each line is its own recipe.
train: pull-data prepare fit tune export

eval: $(PYTEST)
	$(PYTHON) -m training.eval --version $(VERSION)

# Run the trainer service (HUD + API) locally. Reads GST_TRAINER_* env (at least
# GST_TRAINER_UI_SESSION_SECRET). In deploy it's the container's default command.
trainer-serve: $(PYTEST)
	$(PYTHON) -m training.service

# Run the trainer HUD locally with auth bypassed and uvicorn --reload watching
# `training/service` — for iterating on the template, static CSS/JS, or routes
# without configuring the full prod env. Visit http://127.0.0.1:8080.
trainer-dev: $(PYTEST)
	$(PYTHON) -m training.service.dev

clean:
	rm -rf dist node_modules .venv .pytest_cache .ruff_cache
	find . -type d -name __pycache__ -prune -exec rm -rf {} +

# ---- Docker -------------------------------------------------------------

.PHONY: docker-build docker-build-worker docker-build-trainer docker-push-worker docker-push-trainer docker-up docker-down docker-logs docker-verify docker-train docker-shell

# GHCR coordinates for the deployed images. Override on the command line:
#   make docker-push-worker GHCR_OWNER=you TAG=v1
GHCR_OWNER ?= shelterbelt
TAG ?= latest
WORKER_IMAGE := ghcr.io/$(GHCR_OWNER)/gmail-smart-tagging-worker:$(TAG)
TRAINER_IMAGE := ghcr.io/$(GHCR_OWNER)/gmail-smart-tagging-trainer:$(TAG)

# Combined all-in-one image — local dev + `make docker-verify`/`docker-train`.
docker-build:
	docker build -t gmail-smart-tagging:latest .

# Split images for cloud deploy. Both pin linux/amd64 (see the Dockerfiles), so
# they build amd64 even on an arm64 host (via emulation). Tag + push to GHCR at
# deploy time; see docs/deploy-suga-aws.md.
#   worker  — the labeling service (+ ops HUD).
#   trainer — the training service (+ trainer HUD); deployed as a second container.
docker-build-worker:
	docker build -f Dockerfile.worker -t gmail-smart-tagging-worker:latest .

docker-build-trainer:
	docker build -f Dockerfile.trainer -t gmail-smart-tagging-trainer:latest .

# Build the worker image for linux/amd64 and push it to GHCR in one step.
# buildx guarantees the registry receives an amd64 image even from an arm64
# build host (Apple Silicon) — a plain `docker build` + `docker push` can
# otherwise upload the host's native arch, which Suga rejects. Requires a prior
# `docker login ghcr.io`. Override GHCR_OWNER / TAG as needed.
docker-push-worker:
	docker buildx build --platform linux/amd64 -f Dockerfile.worker \
		-t $(WORKER_IMAGE) --push .
	@echo "Pushed $(WORKER_IMAGE) — verify: docker buildx imagetools inspect $(WORKER_IMAGE)"

# Same one-step amd64 buildx push for the trainer service image.
docker-push-trainer:
	docker buildx build --platform linux/amd64 -f Dockerfile.trainer \
		-t $(TRAINER_IMAGE) --push .
	@echo "Pushed $(TRAINER_IMAGE) — verify: docker buildx imagetools inspect $(TRAINER_IMAGE)"

docker-up:
	docker compose up -d

docker-down:
	docker compose down

docker-logs:
	docker compose logs -f

# Run the full TS + Python verify suite inside the image. Useful as a
# smoke test after `make docker-build`.
docker-verify:
	docker compose run --rm --no-deps -T gst make verify

# One-shot training pipeline inside the container. Pass VERSION=N to bump.
docker-train:
	docker compose run --rm gst make train VERSION=$(VERSION)

docker-shell:
	docker compose run --rm gst bash
