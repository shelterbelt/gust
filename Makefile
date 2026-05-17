VENV := .venv
PYTHON := $(VENV)/bin/python
PIP := $(VENV)/bin/pip
PYTEST := $(VENV)/bin/pytest
RUFF := $(VENV)/bin/ruff

.PHONY: help install verify test test-ts test-py lint lint-ts lint-py typecheck clean

help:
	@echo "Targets:"
	@echo "  install    install node + python dev dependencies"
	@echo "  verify     run all checks: typecheck, lint, test"
	@echo "  test       run all tests (ts + py)"
	@echo "  lint       run all linters"
	@echo "  typecheck  run typescript typechecker"
	@echo "  clean      remove build artifacts and caches"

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

clean:
	rm -rf dist node_modules .venv .pytest_cache .ruff_cache
	find . -type d -name __pycache__ -prune -exec rm -rf {} +
