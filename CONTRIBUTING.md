# Contributing

This is a pnpm workspace. `pnpm install` in the root sets up every package.

## Checks

```sh
pnpm test
pnpm typecheck
pnpm lint
pnpm format
```

## Conventions

- `packages/` has what is published to npm, and `editors/` has the editor extensions.
- Packages are JavaScript with JSDoc types and no build step, like `bconfjs`. Tests are TypeScript.
- Code in `packages/bconf-lsp/src/service` can only import `bconfjs`, because it also runs in browsers.
  The linter checks this.
- Keep runtime dependencies to a minimum.
