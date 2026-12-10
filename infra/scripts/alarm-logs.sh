#!/usr/bin/env bash
#
# Gather the API logs around a CloudWatch alarm into one text file, ready to
# check for PII and paste into an agent for diagnosis.
#
# Usage (from anywhere in the repo):
#   infra/scripts/alarm-logs.sh [-e prod|dev3] [-t TIME] [-b MIN] [-a MIN] [-o FILE]
#
#   -e  environment (default: prod)
#   -t  alarm time, anything JavaScript's Date understands; a time with no zone
#       is read as local time. Paste the UTC time from the alarm email as e.g.
#       "2026-12-10T19:42Z". Default: now.
#   -b  minutes of logs before TIME (default: 15)
#   -a  minutes of logs after TIME (default: 5)
#   -o  output file (default: ./alarm-logs-<env>-<time>.txt)
#
# The file holds:
#   1. API requests that returned 5xx, grouped by route
#   2. Errors the API logged (one JSON line each, `"type": "error"`)
#   3. Other log lines mentioning an error or exception (libraries, crashes)
#   4. ECS tasks that stopped recently (crashes, failed health checks)
#
# Needs the AWS CLI and Node. Logs in through AWS SSO if needed.

set -euo pipefail

INFRA_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

ENV_NAME=prod
TIME=""
BEFORE=15
AFTER=5
OUT=""

usage() {
  sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-1}"
}

while getopts "e:t:b:a:o:h" opt; do
  case $opt in
    e) ENV_NAME=$OPTARG ;;
    t) TIME=$OPTARG ;;
    b) BEFORE=$OPTARG ;;
    a) AFTER=$OPTARG ;;
    o) OUT=$OPTARG ;;
    h) usage 0 ;;
    *) usage ;;
  esac
done

ENV_FILE="$INFRA_DIR/$ENV_NAME.aws"
[ -f "$ENV_FILE" ] || { echo "Unknown environment '$ENV_NAME' (no $ENV_FILE)" >&2; exit 1; }
command -v aws >/dev/null || { echo "The AWS CLI is not installed." >&2; exit 1; }
command -v node >/dev/null || { echo "Node is not installed." >&2; exit 1; }

# Read the few settings we need rather than sourcing the file, which uses
# Bash 4 features that macOS's Bash 3 lacks.
setting() { sed -n "s/^$1=//p" "$ENV_FILE" | head -1; }
export AWS_CONFIG_FILE="$INFRA_DIR/.aws/config"
export AWS_PROFILE; AWS_PROFILE="$(setting SSO_ACCOUNT_NAME)"
export AWS_REGION; AWS_REGION="$(setting AWS_REGION)"
export AWS_DEFAULT_REGION=$AWS_REGION
CLUSTER="$(setting FARGATE_CLUSTER)"
# The API's log group is named after the environment (service.yml, awslogs-group).
LOG_GROUP=$ENV_NAME

# Window as epoch seconds, plus labels. Node parses dates the same way on
# macOS and Linux, unlike `date`.
read -r START END STAMP WINDOW_LABEL < <(
  node -e '
    const [time, before, after] = process.argv.slice(1);
    const at = time ? new Date(time) : new Date();
    if (isNaN(at)) { console.error(`Cannot read the time "${time}".`); process.exit(1); }
    const now = Date.now();
    const start = at.getTime() - Number(before) * 60e3;
    const end = Math.min(at.getTime() + Number(after) * 60e3, now);
    const iso = (ms) => new Date(ms).toISOString().slice(0, 16) + "Z";
    const stamp = new Date(at).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
    console.log(Math.floor(start / 1e3), Math.floor(end / 1e3), stamp, `${iso(start)}..${iso(end)}`);
  ' "$TIME" "$BEFORE" "$AFTER"
)

[ -n "${START:-}" ] || exit 1
OUT=${OUT:-"alarm-logs-$ENV_NAME-$STAMP.txt"}

if ! aws sts get-caller-identity >/dev/null 2>&1; then
  echo "Logging in to AWS SSO ($AWS_PROFILE)..." >&2
  aws sso login >&2
fi

# Run a Logs Insights query over the window and print its rows, tab-separated.
insights() {
  local id status rows
  id=$(aws logs start-query --log-group-name "$LOG_GROUP" \
    --start-time "$START" --end-time "$END" \
    --query-string "$1" --query queryId --output text)
  for _ in $(seq 1 60); do
    status=$(aws logs get-query-results --query-id "$id" --query status --output text)
    case $status in
      Complete) break ;;
      Failed | Cancelled | Timeout) echo "(query $status)"; return ;;
    esac
    sleep 1
  done
  rows=$(aws logs get-query-results --query-id "$id" \
    --query 'results[*][?field!=`@ptr`].value' --output text)
  echo "${rows:-(none)}"
}

section() { printf '\n## %s\n\n' "$1"; }

echo "Querying $LOG_GROUP logs for $WINDOW_LABEL..." >&2
{
  echo "# Doenet API logs, $ENV_NAME, $WINDOW_LABEL (UTC)"
  echo
  echo "From the API in apps/api of the Doenet/DoenetApps repo. Error lines are"
  echo "JSON written by apps/api/src/errors/logError.ts: context is where the error"
  echo "was caught, route the matched Express route, sha the deployed commit."

  section "5xx responses from the API, by route"
  echo "If this is empty while the alarm reports 5xx errors, the load balancer"
  echo "produced them (a task crashed, was replaced, or timed out); see the last section."
  echo
  insights "filter type = 'perf.request' and status >= 500
    | stats count(*) as count, min(@timestamp) as first, max(@timestamp) as last by method, route, status
    | sort count desc"

  section "Errors logged by the API"
  insights "filter type = 'error'
    | fields @timestamp, @message
    | sort @timestamp asc
    | limit 200"

  section "Other lines mentioning an error or exception"
  insights "filter @message like /(?i)error|exception|fatal/
      and @message not like /\"type\":\"(error|perf\\.request)\"/
    | fields @timestamp, @message
    | sort @timestamp asc
    | limit 200"

  section "ECS tasks stopped in the last hour or so (ECS keeps them briefly)"
  tasks=$(aws ecs list-tasks --cluster "$CLUSTER" --desired-status STOPPED \
    --max-items 100 --query 'taskArns' --output text 2>/dev/null || true)
  if [ -n "$tasks" ] && [ "$tasks" != "None" ]; then
    # shellcheck disable=SC2086 # one argument per task ARN
    aws ecs describe-tasks --cluster "$CLUSTER" --tasks $tasks \
      --query 'tasks[].[stoppedAt, group, stopCode, stoppedReason, join(`,`, containers[].to_string(exitCode))]' \
      --output text
  else
    echo "(none)"
  fi
} >"$OUT"

echo "Wrote $OUT. Check it for personal information before sharing it." >&2
