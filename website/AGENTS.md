# Extension website

This workspace builds the Playwriter landing page and hosts skill files.

- `src/main.tsx` defines the routes. `src/pages/index.tsx` renders
  `src/content/index.mdx` with the components in `src/components/markdown.tsx`.
- The page builds its contents list from the headings. Keep the heading IDs
  and links in sync with `src/components/toc-tree.ts`.
- `src/styles/globals.css` imports the editorial styles. Dark mode follows
  the OS color scheme. Images need intrinsic width and height to reserve space.
- The Playwriter build generates `public/resources/` and copies the guide
  from `../playwriter/src/skill.md` to `public/SKILL.md`. Regenerate those
  files with `pnpm --filter playwriter build` from the repository root.

## Run and test here

- `pnpm dev` serves the site locally. `pnpm typecheck` checks the source.
- `pnpm exec vitest run src/components/toc-tree.test.ts` tests the contents list.
- `pnpm build` produces the Vite site. It does not submit the extension.
