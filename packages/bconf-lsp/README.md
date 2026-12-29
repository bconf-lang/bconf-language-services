# bconf-lsp

A language server for [bconf](https://bconf-lang.org). It supports version 0.7 of the spec.

It currently reports every syntax error in a document.

## Use it in an editor

Editors that support the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/)
can run it as a command, which talks over stdio:

```sh
bconf-lsp --stdio
```

It needs Node.js 22.18 or newer.

## Use it in your own tool

`bconf-lsp/service` is what the server is built on. It has no dependency on the protocol, and also
works in browsers.

```js
import { findSyntaxProblems } from "bconf-lsp/service";

const [problem] = findSyntaxProblems("port = ]");
problem.reason; // Expected a value but found `]`
problem.range; // { from: 7, to: 8 }
```

Ranges are UTF-16 offsets into the source.
