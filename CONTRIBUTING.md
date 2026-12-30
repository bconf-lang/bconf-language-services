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

`pnpm --filter bconf-vscode run package` makes `editors/vscode/bconf.vsix`, which VS Code can install with
**Extensions: Install from VSIX...**. To see a change of the server in VS Code, make the package again,
or run `pnpm --filter @bconf/lsp build` and point the `bconf.server.path` setting at
`packages/lsp/dist/main.js`.

## Describing a change

If users would notice a change of a package, describe it with `pnpm change`. It asks which packages are
affected and whether that is a patch, a minor or a major version, and writes a file in `.changeset` to
commit with the change. This is best done last, and the file can still be edited until the release.

- Before 1.0, a minor version is for what can break something, and a patch for everything else.
- Name the extension, `bconf-vscode`, as well if somebody would notice it in VS Code. Only what names it is in its
  release notes.
- Packages that use the changed one don't have to be named. They get a new version if they need one.

CI asks for a file if a PR changes a package. If nobody would notice, say so with `none`:

```sh
pnpm change --bump none --summary "Move the rules to their own files" @bconf/linter
```

## Releasing

While there are changes to release, there is a PR with the new versions and what is new in them, which every
push to `main` updates. Merging it publishes these packages, and creates a tag and a GitHub release for each.
`pnpm change status` shows what it would release.

## Conventions

- `packages/` has what is published to npm, and `editors/` has the editor extensions.
- The code is TypeScript. Node.js runs it as it is, so nothing has to be built in this repository. This
  only works for syntax that can be removed, so there are no enums or parameter properties.
- `pnpm pack` and `pnpm publish` build the JavaScript and types that npm gets, and `publishConfig` in
  `package.json` points to them. `npm publish` does not do this.
- What is published is not a bundle, so that a tool which also uses `bconfjs` has only one copy of it.
  Values such as `FloatValue` are compared with `instanceof`.
- Code in `packages/language-service/src` can only import `bconfjs`, and code in `packages/linter/src` only
  that and the service, because they also run in browsers. Code in `packages/formatter/src` can only import
  `bconfjs` too. `pnpm lint` checks this.
- `pnpm test -u` writes the lists of lint rules and format options in the READMEs and in the settings of the
  extension.
- Keep runtime dependencies to a minimum.
