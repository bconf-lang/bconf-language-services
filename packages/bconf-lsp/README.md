# bconf-lsp

A language server for [bconf](https://bconf-lang.org). It supports version 0.7 of the spec.

It reports problems while you write:

- every syntax error, not only the first one
- variables and keys that do not exist
- values of the wrong type, and wrong arguments of the built-in modifiers and directives
- imports of files that do not exist, or that import each other
- values that do not match a `@schema`, also if they come from an imported file, and mistakes in types
- modifiers and directives that are neither built in nor declared with `@declare`, and calls that do not
  fit the declaration
- what is valid but probably a mistake, see [Lint rules](#lint-rules)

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

It never reads environment variables or runs custom modifiers and directives. What depends on them is
not known, and is never an error. If an `@declare` says what a function returns, it is a warning to use
the result as something else.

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

`lint` changes what the problems of a rule are reported as: `error`, `warning`, `info`, `hint` or `off`.
`all` is for the rules that are not listed, so `{ "lint": { "all": "off" } }` turns off all of them.

```json
{ "lint": { "lint.type-change": "error", "lint.variables-only": "off" } }
```

Set it in the initialization options of your editor, or in its settings under `bconf`, like the option for
[remote imports](#remote-imports).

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

Nothing is reported if it depends on something that is not known, such as an import that is not loaded.
`null` and `false` can be replaced with any other type, and a default for a key that comes from an import
or a spread is fine.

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
bconf-lsp --stdio
```

It needs Node.js 22.18 or newer.

## Use it in your own tool

`bconf-lsp/service` is what the server is built on. It has no dependency on the protocol, and also
works in browsers that have [`URL.parse()`](https://developer.mozilla.org/en-US/docs/Web/API/URL/parse_static).

A workspace holds the files that are open, and asks its host for the ones that they import. Files are
named by their URL.

```js
import { Workspace, applyEdits } from "bconf-lsp/service";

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

A workspace never downloads anything. A host that should can use `RemoteFiles`, which only downloads
the URLs that it is told to allow:

```js
import { RemoteFiles, Workspace } from "bconf-lsp/service";

const remote = new RemoteFiles();
// Only what a person allowed, one URL at a time.
remote.allow(["https://example.com/app.bconf"]);
const workspace = new Workspace({
    read: (file) => (/^https?:/i.test(file) ? remote.read(file) : { status: "not-found" }),
});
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

// Names in every file. A host can have `list()`, which returns the files of a project to look in.
await workspace.references("file:///app/main.bconf", 41);
const result = await workspace.rename("file:///app/main.bconf", 41, "$config");
result.status; // "renamed", or "refused" with a `reason`
for (const { source, edits } of result.files) {
    applyEdits(source, edits); // The new text. The workspace changes nothing itself.
}

// Statements. The ones that assign a value also say what was there before.
analysis.assignments.filter(({ target }) => target?.before.exists === "yes");

// Where a value comes from, including the statements in other files.
const { steps } = analysis.trace(occurrence);
```

The problems include the ones of the [lint rules](#lint-rules), which a workspace has options for:

```js
new Workspace(host, { lint: { "lint.type-change": "off" } });
workspace.setLint({ "lint.type-change": "error" }); // Returns the files to analyze again
```

The rules only use what an analysis has, so your own rules can do the same. `LINT_RULES` has the built-in
ones, and `analysis.ignoreComments` what the comments in the document say, also about rules with other
names.

Types can be read as well. A type that is not completely known has `isComplete: false`, and matches at
least everything that it could.

```js
workspace.open(
    "file:///app/typed.bconf",
    `@schema {
    mode = ("dev" | "prod")
    port ?= @type int : { min = 1; desc = "Where it listens" }
}
mode = "test"
`,
);
const typed = await workspace.analyze("file:///app/typed.bconf");
typed.problems[0].reason; // Expected one of `dev`, `prod` at `mode` but found string `test`

// What can be written at an offset. Also `valueTypesAt()`, `typesOf()` and `directiveAt()`.
const [type] = typed.blockTypesAt(typed.source.length);
const [, port] = type.keys;
port.isOptional; // true
port.type.description; // Where it listens
String(port.type); // int : { min = 1 }

// Every `@declare`, also in imported files, and the signature of one function.
typed.declarations;
typed.signatureOf("modifier", "upper");
```

`BUILTIN_TYPES`, `detailsOf()`, `DECLARATION_DETAILS` and `DIRECTIVE_OPTIONS` describe what the language
itself has, and `alternatives()` lists the types in a union. The `data` of a type is what
`findMismatches()` from `bconfjs/tooling` compares values with.

[`types.ts`](src/service/types.ts) describes all of it. `findSyntaxProblems(source)` only looks for
syntax errors, and needs no workspace.
