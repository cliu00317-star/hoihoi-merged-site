#!/bin/bash
set -Eeuo pipefail
cd "${COZE_WORKSPACE_PATH:-$(pwd)}"
PORT="${DEPLOY_RUN_PORT:-5000}"
echo "Starting HoiHoi merged site on ${PORT}"
DEPLOY_RUN_PORT="$PORT" node server.js
