#!/usr/bin/env bash
set -euo pipefail
DAAS_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PI_PACKAGE_DIR="$DAAS_SCRIPT_DIR/packages/coding-agent"
DAAS_ARGS=()
for arg in "$@"; do
  if [[ "$arg" == "--no-env" ]]; then
    unset DEEPSEEK_API_KEY OPENAI_API_KEY
  else
    DAAS_ARGS+=("$arg")
  fi
done
exec node --import "$DAAS_SCRIPT_DIR/packages/coding-agent/src/experimental/source-resolver.ts" "$DAAS_SCRIPT_DIR/packages/coding-agent/src/cli.ts" "${DAAS_ARGS[@]}"
