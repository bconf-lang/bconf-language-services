# bconf for Visual Studio Code

Support for [bconf](https://bconf-lang.org), a configuration language made for composing large or
complex configurations. It supports version 0.7 of the spec.

## Features

- Highlighting of `.bconf` files.
- Problems while you type:
    - every syntax error, not only the first one
    - variables and keys that do not exist, and variables that are never used
    - values of the wrong type, and wrong arguments of the built-in modifiers and directives
    - imports of files that do not exist, or that import each other
    - modifiers and directives that are neither built in nor declared with `@declare`
- Hovering over a key or variable shows its value and where that comes from, also from imported files.
  Hovering over a built-in modifier shows its signature.
- Go to definition, also in imported files, and links on the paths of imports.
- Completion of variables, of keys after a dot and in `ref()`, and of the built-in modifiers and
  directives, with help for the arguments of a modifier.
- Highlighting every use of a variable or key, an outline, and folding.
- Toggling comments, matching and closing brackets and quotes, and indentation.

Documents are not checked against `@type` and `@schema` yet. Environment variables are never read, no
requests are made, and custom modifiers and directives are never run. What depends on them is not
known, and is never reported as a problem. To check imports, the files that a document imports are read
from your disk.

The extension comes with the [bconf language server](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/bconf-lsp),
so there is nothing else to install. It needs VS Code 1.101 or newer.

## Commands

| Command                          | What it does                     |
| -------------------------------- | -------------------------------- |
| `bconf: Restart Language Server` | Stops the server and starts one. |

## Settings

| Setting              | What it does                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bconf.server.path`  | Another language server to use: an absolute path, or the name of a command on the `PATH`. A `.js` file runs with the Node.js of VS Code.                  |
| `bconf.trace.server` | How much of the communication with the server to log. It is written to the `bconf` output while its log level is `Trace` (`Developer: Set Log Level...`). |

On Windows, give the path to the `.js` file of a server, not to its `.cmd` file.

In a workspace that you have not trusted, `bconf.server.path` is not read from the workspace, so that
a project cannot make VS Code run a program of its choice.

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
