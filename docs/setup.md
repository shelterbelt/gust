# Setup (stub)

> A full runbook lands in T21 (PLAN.md). This file currently documents only
> what's needed to load the config and OAuth token, since both are referenced
> by code today.

## `config/config.yml`

Copy [`config/config.example.yml`](../config/config.example.yml) to
`config/config.yml` and edit. The runtime loads `config/config.yml` by
default; override with the `GST_CONFIG` environment variable.

Fields:

| Field                   | Type    | Meaning                                                                          |
|-------------------------|---------|----------------------------------------------------------------------------------|
| `gmail.account`         | string  | The Gmail account being watched.                                                 |
| `pubsub.projectId`      | string  | GCP project that hosts the Pub/Sub topic.                                        |
| `pubsub.topic`          | string  | Pub/Sub topic Gmail publishes change notifications to.                           |
| `pubsub.subscription`   | string  | Pull subscription the runtime worker holds open.                                 |
| `paths.model`           | string  | Active model artifact path (typically a symlink to `models/model-v{N}.json`).    |
| `paths.data`            | string  | Training-data cache directory (populated by `make pull-data`).                   |
| `paths.state`           | string  | Runtime state directory (last processed Gmail historyId, etc.).                  |
| `paths.secrets`         | string  | Path to the shared OAuth token file. See below.                                  |
| `logging.level`         | enum    | One of `debug`, `info`, `warn`, `error`.                                         |
| `dryRun`                | boolean | If true, log would-be label applications instead of calling Gmail's modifyLabels.|

Validation: missing, mistyped, or out-of-enum fields raise a single readable
error that lists every problem found, prefixed by the dotted field path.

## `secrets/gmail-token.json`

Written one time by the Python OAuth flow (`python -m training.auth`, T4).
Shared read-only with the TypeScript runtime. The file is mode `0600` and
**must never be committed** — the `secrets/` directory is gitignored except
for `.gitkeep`.

The format is Google's installed-app OAuth credentials:

```jsonc
{
  "client_id":     "...apps.googleusercontent.com",
  "client_secret": "...",
  "refresh_token": "...",
  "token_uri":     "https://oauth2.googleapis.com/token",
  "scopes":        ["https://www.googleapis.com/auth/gmail.modify"]
}
```

Both Python (`google-auth`) and TypeScript (`google-auth-library` /
`googleapis`) accept this file shape directly.
