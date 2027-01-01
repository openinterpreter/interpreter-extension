# Interpreter Chrome extension

The extension connects Chrome tabs to the local Playwriter relay. The CLI
and MCP server use that relay to drive the browser.

## Where things live

- The Chrome Web Store build uses `extension/manifest.json` and
  `extension/src/controlWorker.ts`. Local development uses
  `extension/manifest.relay.json` and `extension/src/background.ts` for the relay.
- `playwriter/src/` holds the CLI, MCP server, CDP relay and shared protocol.
  Keep the wire format compatible with installed extensions. The store
  and the local client update independently.
- Keep MCP stdout for protocol messages. Send diagnostics to stderr.
  The browser access rules live in `playwriter/src/browser-access-policy.ts`.
- `playwright/` is a pinned submodule. Build its local runtime rather than
  substituting a registry copy.
- `playwriter/src/skill.md` supplies the CLI guide and generated website
  resources. See [website](website/AGENTS.md) for the docs site.

## Build and test

Use Node 22, pnpm 10 and Bun. From the root, `pnpm bootstrap` initializes
the Playwright submodule, installs the workspace and builds the runtime.
`pnpm build` builds Playwriter and the unpacked relay extension in
`extension/dist/`. Load that folder in Chrome for development.

For relay or access changes, run the relevant Vitest file, for example
`pnpm --filter playwriter test:ci src/browser-access-policy.test.ts`.
The root `pnpm test` updates snapshots. Use `pnpm test:ci` for comparison.
Browser tests use the pinned Chromium runtime and a display. See [CI](.github/workflows/ci.yml).

## Shipping

Raising the version in `extension/manifest.json` on `main` submits the
verified store ZIP for staged review. Update `extension/CHANGELOG.md` for
that release. After Google approves it, write the version into
`extension/PUBLISH` on `main` to make it public. See the
[store workflow](.github/cws/README.md).
