# bconf for Visual Studio Code

Support for [bconf](https://bconf-lang.org), a configuration language made for composing large or
complex configurations. It supports version 0.7 of the spec.

## Features

- Highlighting of `.bconf` files.
- Problems while you type:
    - every syntax error, not only the first one
    - variables and keys that do not exist
    - values of the wrong type, and wrong arguments of the built-in modifiers and directives
    - imports of files that do not exist, that have an error, or that import each other
    - values that do not match a `@schema`, also from imported files, and mistakes in types
    - modifiers and directives that are neither built in nor declared with `@declare`, and calls that do
      not fit the declaration
    - what is valid but probably a mistake, see [Lint rules](#lint-rules)
- Quick fixes for typing mistakes in names, and for what is written differently in other languages, such
  as `port: 80` or `# comment`.
- Hovering over a key or variable shows its value or type, its description, and where it is set, also in
  imported files. If that is in several places, clicking on it shows all of them. Hovering over a built-in modifier or a declared function shows its
  signature.
- Go to definition, also in imported files, and links on the paths of imports.
- Completion of variables, of keys after a dot and in `ref()`, of the keys and values that a schema
  allows, of types and their details, and of built-in and declared functions, with help for their
  arguments.
- Find all references and rename, for variables and keys in every file of the workspace.
- Highlighting every use of a variable or key, an outline, and folding.
- Toggling comments, matching and closing brackets and quotes, and indentation.

Environment variables are never read, and custom modifiers and directives are never run. What depends on
them is not known, and is never an error. If an `@declare` says what a function returns, it is a warning
to use the result as something else. To check imports, the files that a document imports are read from
your disk.

If a condition decides which value something has, hovers and completion show what all of them have. A
mistake in only one of the branches is a warning.

## Lint rules

| Rule                        | Reported as | What it reports                                                                                                      |
| --------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------- |
| `lint.type-change`          | `warning`   | A key or variable that is assigned a value of a different type, such as `port = 80` and later `port = { http = 80 }` |
| `lint.overwritten-value`    | `warning`   | A key or variable that is set again in the same block before anything uses its first value                           |
| `lint.shadowed-variable`    | `warning`   | A variable in a block that is never used, and does not change the one with the same name outside of the block        |
| `lint.changed-export`       | `warning`   | A variable that changes after `@export`, which exports the value that it had until then                              |
| `lint.unused-variable`      | `warning`   | A variable that is never read or exported                                                                            |
| `lint.variable-in-text`     | `warning`   | A string with the name of a variable instead of its value, such as `"Hello $name"` or `'Hello ${$name}'`             |
| `lint.impossible-condition` | `warning`   | An `eq()` that is always `false`, because the types are different, as in `eq(env("PORT"), 80)`                       |
| `lint.variables-only`       | `info`      | A block that has variables but no keys, so that its value is an empty block                                          |
| `lint.unused-default`       | `hint`      | A `?=` that never does anything, because its key is always set before it                                             |
| `lint.unreachable-branch`   | `hint`      | A branch after one without a condition, or with the same condition as one before it                                  |
| `lint.no-effect`            | `hint`      | A statement that does nothing, such as `$port = $port` or `...{}`                                                    |
| `lint.deprecated`           | `hint`      | A key, value or function that its type or declaration says should no longer be used                                  |

The `bconf.lint` setting changes what the problems of a rule are reported as, or turns it `off`:

```json
"bconf.lint": { "lint.type-change": "error", "lint.variables-only": "off" }
```

`all` is for the rules that are not listed, so `"bconf.lint": { "all": "off" }` turns off all of them.

Comments turn rules off in a document:

```bconf
port = 80
// bconf-ignore lint.type-change: the application takes both
port = { http = 80 }

$build = 7 // bconf-ignore
```

- `// bconf-ignore` is for the problems that start on its own line, or on the next line with something on it
  if the comment is alone on its line.
- `// bconf-ignore-file` is for the whole file, wherever it is.
- Both are for every lint rule, or only for the ones that follow. What comes after those is a note.

Other problems cannot be ignored.

## Remote imports

Nothing is downloaded until you allow it. An import of a URL that is not allowed has a code lens above
it, **Allow this URL**, and a quick fix on its problem.

You are asked before the URL is added to the `bconf.allowedImports` setting, which only your own settings
can have, not the ones of a workspace. Nothing is downloaded in a workspace that you have not trusted. A
redirect or an import in a remote file needs to be allowed too.

Downloads are kept until the server restarts. `bconf: Reload Remote Imports` gets them again. Proxies are
not supported.

The extension comes with the [bconf language server](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/lsp),
so there is nothing else to install. It needs VS Code 1.101 or newer.

## Commands

| Command                          | What it does                     |
| -------------------------------- | -------------------------------- |
| `bconf: Restart Language Server` | Stops the server and starts one. |
| `bconf: Reload Remote Imports`   | Downloads remote imports again.  |

## Settings

| Setting                | What it does                                                                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bconf.allowedImports` | The URLs that may be downloaded, see [Remote imports](#remote-imports).                                                                                   |
| `bconf.lint`           | What to report the problems of each lint rule as, see [Lint rules](#lint-rules).                                                                          |
| `bconf.server.path`    | Another language server to use: an absolute path, or the name of a command on the `PATH`. A `.js` file runs with the Node.js of VS Code.                  |
| `bconf.trace.server`   | How much of the communication with the server to log. It is written to the `bconf` output while its log level is `Trace` (`Developer: Set Log Level...`). |

On Windows, give the path to the `.js` file of a server, not to its `.cmd` file.

In a workspace that you have not trusted, nothing is downloaded, and `bconf.server.path` is not read
from the workspace, so that a project cannot make VS Code run a program of its choice.

## Development

This extension is in [`editors/vscode`](https://github.com/bconf-lang/bconf-language-services/tree/main/editors/vscode).
To build it from the root of the repository and install it:

```sh
pnpm install
pnpm --filter bconf run package
code --install-extension editors/vscode/bconf.vsix
```

The package script bundles the extension and the server, and makes `editors/vscode/bconf.vsix`.

### The grammar

`syntaxes/bconf.tmLanguage.json` is an unchanged copy of
[`versions/v0.7.1/bconf.tmLanguage.json`](https://github.com/bconf-lang/bconf/blob/main/versions/v0.7.1/bconf.tmLanguage.json)
in the `bconf-lang/bconf` repository. Do not edit the copy: fix mistakes there. To update it, replace
it with the file of the newer version of the spec, and change the version in this section.
