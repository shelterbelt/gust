#!/usr/bin/env bash
# Starts one built image with invented settings and asks it for /healthz.
#
# Usage: smoke-image.sh DOCKERFILE IMAGE
#
# DOCKERFILE says which settings the image needs and IMAGE is its local name.
# The container has no network, so it can reach no mailbox, bucket or other
# service, and every value it is given is invented. Nothing is published.
#
# Exit status: 0 /healthz answered 200 within the time limit, 1 anything else,
# 2 bad arguments or an image this script does not know.
set -euo pipefail

LIMIT=60

if [ "$#" -ne 2 ]; then
  echo "Usage: smoke-image.sh DOCKERFILE IMAGE" >&2
  exit 2
fi
dockerfile="$1"
image="$2"
root="$(cd "$(dirname "$0")/../.." && pwd -P)"

# A new image gets its own entry here, so that it cannot go unstarted unnoticed.
case "$dockerfile" in
  # Dockerfile runs the worker's code, so it takes the worker's settings.
  Dockerfile | Dockerfile.worker) kind=worker ;;
  Dockerfile.trainer) kind=trainer ;;
  *)
    echo "::error::smoke-image: no start check for ${dockerfile}; add one to .github/scripts/smoke-image.sh"
    exit 2
    ;;
esac

temp="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
work="$(mktemp -d "${temp%/}/smoke-image.XXXXXX")"
work="$(cd "$work" && pwd -P)"
name="smoke-image-$$-${RANDOM}"

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# The log is output of the code under test: stop the runner reading it as
# commands.
show_log() {
  local token="smoke-image-$$-${RANDOM}${RANDOM}"
  echo "--- container log"
  echo "::stop-commands::${token}"
  docker logs --tail 200 "$name" 2>&1 || true
  echo "::${token}::"
}

fail() {
  echo "::error::smoke-image: ${dockerfile}: $1"
  show_log
  exit 1
}

case "$kind" in
  worker)
    mkdir "$work/config" "$work/models" "$work/state"
    cat >"$work/config/config.yml" <<'YAML'
gmail:
  account: smoke@example.invalid
notification:
  kind: poll
  intervalSeconds: 86400
paths:
  model: models/current.json
  data: data
  state: state
logging:
  level: info
dryRun: true
YAML
    # The image holds no model.
    cp "$root/models/example.json" "$work/models/current.json"
    # With a cursor already there, the worker makes no Gmail call at start.
    echo '{"accountEmail":"smoke@example.invalid","lastHistoryId":"1","lastProcessedAt":"2026-01-01T00:00:00Z"}' >"$work/state/history.json"
    options=(
      -e 'GST_GMAIL_TOKEN={"client_id":"invented","client_secret":"invented","refresh_token":"invented"}'
      -v "$work/config:/app/config:ro"
      -v "$work/models:/app/models:ro"
      -v "$work/state:/app/state"
    )
    # Prints the status, or fails when nothing answers.
    probe=(node -e 'fetch("http://127.0.0.1:8080/healthz", { redirect: "manual", signal: AbortSignal.timeout(5000) }).then((r) => { console.log(r.status); process.exit(0); }, () => process.exit(1));')
    ;;
  trainer)
    # No sign-in, so that no OAuth client or session secret is needed.
    options=(-e GST_TRAINER_UI_AUTH=none)
    # The same question in the image's own language. A redirect is not followed.
    probe=(python3 -c '
import urllib.error, urllib.request


class Stay(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


try:
    opener = urllib.request.build_opener(Stay)
    print(opener.open("http://127.0.0.1:8080/healthz", timeout=5).status)
except urllib.error.HTTPError as error:
    print(error.code)
')
    ;;
esac

docker run -d --name "$name" --network none "${options[@]}" "$image" >/dev/null ||
  fail "the container could not be started"

deadline=$((SECONDS + LIMIT))
while :; do
  status="$(docker exec "$name" "${probe[@]}" 2>/dev/null)" || status=''
  [ -z "$status" ] || break
  [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] ||
    fail "the container stopped before /healthz answered"
  [ "$SECONDS" -lt "$deadline" ] ||
    fail "/healthz did not answer within ${LIMIT} seconds"
  sleep 1
done

[ "$status" = 200 ] || fail "/healthz answered ${status}, wanted 200"
echo "smoke-image: ${dockerfile}: /healthz answered 200"
