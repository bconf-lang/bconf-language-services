# @bconf/lsp

A language server for [bconf](https://bconf-lang.org). It supports version 0.7 of the spec.

It reports problems while you write:

- every syntax error, not only the first one
- variables and keys that do not exist
- values of the wrong type, and wrong arguments of the built-in modifiers and directives
- imports of files that do not exist, that have an error, or that import each other
- values that do not match a `@schema`, also if they come from an imported file, and mistakes in types
- calls that do not fit the `@declare` of a modifier or directive
- what is valid but probably a mistake, see [Lint rules](#lint-rules)

If it can tell what you meant, such as `$port` instead of `$prot`, the problem says so and has a quick fix.

It also has:

- hover, with the value of a key or variable, where it comes from, its type and the `desc` of that, and
  the signatures of built-in modifiers and declared functions
- go to definition, also in imported files, and links on the paths of imports
- find all references and rename, for variables and keys in every file of the project, see
  [Renaming](#renaming)
- completion of variables, of keys after a dot and in `ref()`, of the keys and values that a schema
  allows, of types and their details, and of built-in and declared functions, with help for their
  arguments
- highlighting of every use of a variable or key, an outline, and folding ranges
- formatting of a document or a selection, see [Formatting](#formatting)

It never reads environment variables or runs custom modifiers and directives. What depends on them is
not known, and is never an error. If an `@declare` says what a function returns, it is an error to
use the result as something else.

If a condition decides which value something has, hovers and completion show what all of them have. A mistake
in only one of the branches is an error too, because it fails as soon as that branch is used.

## Lint rules

What is valid but probably a mistake is reported by the
[lint rules](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/linter#rules) of
`@bconf/linter`. `lint.rules` changes what the problems of a rule are reported as: `error`, `warning`, `info`,
`hint` or `off`. `all` is for the rules that are not listed, so `{ "lint": { "rules": { "all": "off" } } }` turns off
all of them.

```json
{ "lint": { "rules": { "lint.already-set": "error", "lint.no-fallback": "off" } } }
```

`{ "lint": { "enabled": false } }` turns the linter off, whatever `rules` says. Everything else that is wrong is still
reported.

Set it in the initialization options of your editor, or in its settings under `bconf`, like the option for
[remote imports](#remote-imports). A `// bconf-ignore` comment turns rules
[off in a document](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/linter#comments).

## Formatting

`format.options` has the
[options](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/language-service#format-options) of
the formatter in `@bconf/language-service`, and is set in the same places as `lint`:

```json
{ "format": { "options": { "splitStatements": "multiline", "alignComments": "always" } } }
```

`{ "format": { "enabled": false } }` turns formatting off, so that your editor can use another formatter.

The indentation is what your editor asks for, so `useTabs` and `indentWidth` do nothing here. A document with a syntax error is
not formatted.

## Renaming

A name is changed in every `.bconf` file of the folders that are open, other than the ones in hidden folders
and `node_modules`. This includes the paths in `ref("server.port")` and `defined("server.port")`.

A key belongs to the block that it is written in. In `{ ...$base; port = 80 }`, renaming the `port` of `$base`
does not change the one that is written here, and the other way around.

These stay as they are, so check them yourself:

- names that depend on something unknown, such as `$config.host` after
  `$config = @import "./${env("NAME")}.bconf"`
- names that are put together from values, such as `"${$name}_port"`
- keys in a `@type` or `@schema` that describe the renamed key
- comments, and files outside of the open folders

It is refused if the new name is already used for something else in the same place.

## Remote imports

The server makes no requests unless you allow them, so the values of an import such as
`@import "https://example.com/app.bconf"` are unknown at first. The list `allowedImports` says what may
be downloaded:

```json
{ "allowedImports": ["https://example.com/app.bconf"] }
```

Each entry allows one URL. There is no way to allow a whole host, because a file can put values from
other files into a URL.

Set it in the initialization options of your editor, or in its settings under `bconf`, which are sent
with `workspace/didChangeConfiguration`. Only put it where a project cannot change it. Every redirect
and every import in a remote file needs to be allowed too. Downloads are kept until the server stops,
and the command `bconf.reloadRemoteImports` gets them again. Proxies are not supported.

## Use it in an editor

Editors that support the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/)
can run it as a command, which talks over stdio:

```sh
npm install --global @bconf/lsp
bconf-lsp --stdio
```

It needs Node.js 22.18 or newer.

## Use it in your own tool

[`@bconf/language-service`](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/language-service) is what the server is built on. It has no dependency on
the protocol, and also works in browsers.
