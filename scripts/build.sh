#!/bin/bash
set -Eeuo pipefail
cd "${COZE_WORKSPACE_PATH:-$(pwd)}"
echo "Installing production dependencies..."
npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmjs.org
