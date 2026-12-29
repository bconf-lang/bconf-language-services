# bconf-lsp

A language server for [bconf](https://bconf-lang.org). It supports version 0.7 of the spec.

It reports problems while you write:

- every syntax error, not only the first one
- variables and keys that do not exist, and variables that are never used
- values of the wrong type, and wrong arguments of the built-in modifiers and directives
- imports of files that do not exist, or that import each other
- modifiers and directives that are neither built in nor declared with `@declare`

It also has:

- hover, with the value of a key or variable and where it comes from, and the signatures of the
  built-in modifiers
- go to definition, also in imported files, and links on the paths of imports
- completion of variables, of keys after a dot and in `ref()`, and of the built-in modifiers and
  directives, with help for the arguments of a modifier
- highlighting of every use of a variable or key, an outline, and folding ranges

It never reads environment variables, makes a request, or runs custom modifiers and directives. What
depends on them is not known, and is never reported as a problem. Documents are not checked against
`@type` and `@schema` yet.

## Use it in an editor

Editors that support the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/)
can run it as a command, which talks over stdio:

```sh
bconf-lsp --stdio
```

It needs Node.js 22.18 or newer.

## Use it in your own tool

`bconf-lsp/service` is what the server is built on. It has no dependency on the protocol, and also
works in browsers that have [`URL.parse()`](https://developer.mozilla.org/en-US/docs/Web/API/URL/parse_static).

A workspace holds the files that are open, and asks its host for the ones that they import. Files are
named by their URL.

```js
import { Workspace } from "bconf-lsp/service";

const workspace = new Workspace({
    // Can also return a promise, or `{ status: "not-allowed" }`. `source` can also be the bytes of
    // the file, and then it is a problem if they are not UTF-8.
    read: (file) =>
        file === "file:///app/ports.bconf"
            ? { status: "loaded", source: "http = 80" }
            : { status: "not-found" },
});

workspace.open(
    "file:///app/main.bconf",
    `$ports = @import "./ports.bconf"
port = $ports.http
tls = $ports.https
url = "http://\${env("HOST")}"`,
);
const analysis = await workspace.analyze("file:///app/main.bconf");
```

An analysis is about one version of a file, and never changes. `open()`, `close()` and `refresh()`
return the files that have to be analyzed again.

```js
// Problems. `reason` does not say where it is, and `range` has UTF-16 offsets into the source.
const [problem] = analysis.problems;
problem.reason; // Undefined key `https`

// Values. `exists` is "yes", "no", or "maybe" if only an evaluation could tell.
analysis.get([{ type: "key", name: "port" }]); // { exists: "yes", value: { kind: "int", value: 80 } }
analysis.get([{ type: "key", name: "url" }]).value; // { kind: "unknown", kinds: [...] }

// Names. Every part of a path is an occurrence, such as `$ports` and `http` in `$ports.http`.
const occurrence = analysis.occurrenceAt(41);
occurrence.role; // "read"
analysis.occurrencesOf(occurrence.variable); // Where the variable is declared and used
analysis.variablesAt(41); // Everything that can be used there

// Where a value comes from, including the statements in other files.
const { steps } = analysis.trace(occurrence);
```

[`types.ts`](src/service/types.ts) describes all of it. `findSyntaxProblems(source)` only looks for
syntax errors, and needs no workspace.
