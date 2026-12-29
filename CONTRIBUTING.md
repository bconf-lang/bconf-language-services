# Contributing

This is a pnpm workspace. `pnpm install` in the root sets up every package.

## Checks

```sh
pnpm test
pnpm typecheck
pnpm lint
pnpm format
```

`pnpm bench` measures how fast the service is. Compare its numbers before and after a change on the same
machine.

## Editor extensions

`pnpm --filter bconf run package` makes `editors/vscode/bconf.vsix`, which VS Code can install with
**Extensions: Install from VSIX...**. To see a change of the server in VS Code, make the package again,
or run `pnpm --filter bconf-lsp build` and point the `bconf.server.path` setting at
`packages/bconf-lsp/dist/server/main.js`.

## Conventions

- `packages/` has what is published to npm, and `editors/` has the editor extensions.
- Packages are TypeScript. Node.js runs it as it is, so nothing has to be built in this repository. This
  only works for syntax that can be removed, so there are no enums or parameter properties.
- `pnpm pack` and `pnpm publish` build the JavaScript and types that npm gets, and `publishConfig` in
  `package.json` points to them. `npm publish` does not do this.
- What is published is not a bundle, so that a tool which also uses `bconfjs` has only one copy of it.
  Values such as `FloatValue` are compared with `instanceof`.
- Code in `packages/bconf-lsp/src/service` can only import `bconfjs`, because it also runs in browsers.
  The linter checks this.
- Keep runtime dependencies to a minimum.
