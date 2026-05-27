"""Trainer service — a long-running HTTP front door over the training pipeline.

Packages a control HUD + API that shells out to the existing `make` targets
(see training/), deployable as a standalone Suga container independent of the
worker. The two share only the S3 artifact bucket. See docs/trainer-service/SPEC.md.
"""
