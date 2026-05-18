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
        pull-data prepare fit tune export train eval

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

# Composes the full retrain. Halts on any step's nonzero exit because
# each line is its own recipe.
train: pull-data prepare fit tune export

eval: $(PYTEST)
	$(PYTHON) -m training.eval --version $(VERSION)

clean:
	rm -rf dist node_modules .venv .pytest_cache .ruff_cache
	find . -type d -name __pycache__ -prune -exec rm -rf {} +
