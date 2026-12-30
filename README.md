# bconf language services

Editor support for [bconf](https://bconf-lang.org), a configuration language made for composing large or
complex configurations.

| Package                                                | What it is                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------- |
| [`@bconf/language-service`](packages/language-service) | What a document means, for editors, other tools and web pages. |
| [`@bconf/linter`](packages/linter)                     | Finds what is valid but probably a mistake.                    |
| [`@bconf/formatter`](packages/formatter)               | Formats documents, with options for how.                       |
| [`@bconf/lsp`](packages/lsp)                           | The language server, which is built on all of them.            |

| Extension                 | What it is               |
| ------------------------- | ------------------------ |
| [VS Code](editors/vscode) | The extension for bconf. |

- [Architecture](docs/architecture.md): how the parts fit together, and the decisions behind them.
- [Contributing](CONTRIBUTING.md): checks and how the repository is set up.
