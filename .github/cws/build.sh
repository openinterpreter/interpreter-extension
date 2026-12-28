#!/usr/bin/env bash
# Run at the repository root on a clean workspace, without publishing permissions.
set -euo pipefail
unset TESTING PLAYWRITER_PORT PLAYWRITER_OPEN_WELCOME_PAGE
test ! -e extension/dist-release
test ! -e extension.zip
python3 -B .github/cws/test_stage.py
pnpm --filter root --filter mcp-extension --filter playwriter install --frozen-lockfile --ignore-scripts
pnpm --filter playwriter test:ci src/browser-access-policy.test.ts src/relay-state.test.ts
PRODUCTION=true PLAYWRITER_EXTENSION_DIST=dist-release pnpm --filter mcp-extension build
python3 -B .github/cws/package_zip.py
