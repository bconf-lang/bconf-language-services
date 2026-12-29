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
- Packages are TypeScript. Node.js runs it as it is, so nothing has to be built in this repository. This
  only works for syntax that can be removed, so there are no enums or parameter properties.
- Code in `packages/bconf-lsp/src/service` can only import `bconfjs`, because it also runs in browsers.
  The linter checks this.
- Keep runtime dependencies to a minimum.
