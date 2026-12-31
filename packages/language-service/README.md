# @bconf/language-service

What a [bconf](https://bconf-lang.org) document means: its problems, values, names and types, and where
each value comes from. Editors, linters and web pages can build on it. It supports version 0.7 of the
spec.

[`@bconf/lsp`](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/lsp) is the language server that is built on it.

It never runs a document, reads environment variables, or reads or downloads files unless it is told to.
It only depends on [`bconfjs`](https://www.npmjs.com/package/bconfjs), and works in Node.js 22.18 or
newer and in browsers that have [`URL.parse()`](https://developer.mozilla.org/en-US/docs/Web/API/URL/parse_static).

## Usage

| Import                              | What it is for                                                        |
| ----------------------------------- | --------------------------------------------------------------------- |
| `@bconf/language-service`           | What documents mean                                                   |
| `@bconf/language-service/editor`    | What an editor shows and does, such as completion and renaming        |
| `@bconf/language-service/formatter` | Formatting documents                                                  |
| `@bconf/language-service/remote`    | Downloading the files that somebody allowed                           |
| `@bconf/language-service/utils`     | Helpers for tools that report problems of their own, such as a linter |

A workspace holds the files that are open, and asks its host for the ones that they import. Files are
named by their URL.

```js
import { Workspace } from "@bconf/language-service";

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
import { Workspace, isRemoteUrl } from "@bconf/language-service";
import { RemoteFiles } from "@bconf/language-service/remote";

const remote = new RemoteFiles();
// Only what a person allowed, one URL at a time.
remote.allow(["https://example.com/app.bconf"]);
const workspace = new Workspace({
    read: (file) => (isRemoteUrl(file) ? remote.read(file) : { status: "not-found" }),
});
```

This also works in browsers, with what they let a page do. The server of a file has to allow requests from
other pages (CORS), and a URL that redirects cannot be loaded, because a browser does not say where the
redirect leads before it follows it. `explain()` says why a URL has no file.

An analysis is about one version of a file, and never changes. `open()`, `close()` and `refresh()`
return the files that have to be analyzed again.

```js
// Problems. `reason` does not say where it is, and `range` has UTF-16 offsets into the source.
const [problem] = analysis.problems;
problem.reason; // Undefined key `https`
// What somebody could do about it, if there is something to say. Showing it is up to you.
problem.advice; // Did you mean `http`?
// What could be written instead, if there is a guess. A person has to choose it.
problem.fixes; // [{ title: "Change to http", edits: [{ range, text: "http" }] }]

// Values. `exists` is "yes", "no", or "maybe" if only an evaluation could tell.
analysis.get([{ type: "key", name: "port" }]); // { exists: "yes", value: { kind: "int", value: 80 } }
analysis.get([{ type: "key", name: "url" }]).value; // { kind: "unknown", kinds: [...] }
// What depends on a condition has the values that it can be, such as 443 and 80.
analysis.get([{ type: "key", name: "mode" }]).value.options;
// Each of them by itself, with the branch that it is from. A block or array can have shapes too.
analysis.get([{ type: "key", name: "mode" }]).value.shapes;

// Names. Every part of a path is an occurrence, such as `$ports` and `http` in `$ports.http`.
const occurrence = analysis.occurrenceAt(41);
occurrence.role; // "read"
analysis.occurrencesOf(occurrence.variable); // Where the variable is declared and used
analysis.variablesAt(41); // Everything that can be used there

// Statements. The ones that assign a value also say what was there before.
analysis.assignments.filter(({ target }) => target?.before.exists === "yes");

// Where a value comes from, including the statements in other files.
const { steps } = analysis.trace(occurrence);
```

`problems` only has what is certainly wrong. What is valid but probably a mistake, such as a variable that is
never used, is up to
[`@bconf/linter`](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/linter). Its rules
only use what an analysis has, so your own tool can do the same. `@bconf/language-service/utils` has what
helps to write messages and fixes like the ones of the service:

```js
import { findIntendedName, quoteForMessage } from "@bconf/language-service/utils";

findIntendedName("prot", ["host", "port"]); // "port", or nothing if no name is similar enough
quoteForMessage("port"); // `port`, with escapes if it needs some
```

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
typed.problems[0].reason; // Expected `"dev" | "prod"`, found `"test"`

// What can be written at an offset. Also `valueTypesAt()`, `typesOf()` and `directiveAt()`.
const [type] = typed.blockTypesAt(typed.source.length);
const [, port] = type.keys;
port.isOptional; // true
port.type.description; // Where it listens

// Every `@declare`, also in imported files, and the signature of one function.
typed.declarations;
typed.signatureOf("modifier", "upper");
```

### For editors

What an editor shows while somebody types is plain data, with offsets like everything else:

```js
import {
    applyEdits,
    findCallAt,
    findCompletionsAt,
    findReferences,
    findRenameEdits,
    writeSignature,
} from "@bconf/language-service/editor";

workspace.open("file:///app/new.bconf", "$port = 80\nport = \nhost = env(");
const draft = await workspace.analyze("file:///app/new.bconf");

// What can be written at an offset, with what a type asks for first.
const [first] = findCompletionsAt(draft, 18);
first; // { kind: "variable", name: "$port", insert: "$port", range: { from: 18, to: 18 }, entry, ... }

// The call that an argument is for, and which parameter it is.
const call = findCallAt(draft, draft.source.length);
call.parameter; // 0
writeSignature(call.name, call.signature).text; // env(name: string, fallback?: string): string

// Names in every file. A host can have `list()`, which returns the files of a project to look in.
await findReferences(workspace, "file:///app/main.bconf", 41);
const result = await findRenameEdits(workspace, "file:///app/main.bconf", 41, "$config");
result.status; // "renamed", or "refused" with a `reason`
for (const { source, edits } of result.files) {
    applyEdits(source, edits); // The new text. Nothing is changed for you.
}
```

A completion for a key of a type also has its `type`, `isRequired`, `isDeprecated` and `description`. A
description is Markdown if `isBuiltin` is `true`. Otherwise it is text from a document, so escape it
before you show it as anything else.

`findFunctionAt()` and `findBuiltinTypeAt()` say what is at an offset. `writeEntry()`, `writeValue()`,
`writeType()`, `summarizeValue()` and `summarizeType()` write what the service finds as bconf, such as
`port = 80`, or `host?: string` for a value that is not known and may not exist. `listValueSources()` has
the statements of a trace that set the value.

### Formatting

`@bconf/language-service/formatter` only needs the text of a document. It keeps your line breaks and never
wraps long lines.

```js
import { format } from "@bconf/language-service/formatter";

const result = format("server={\nhost='a';port=80\n}", { indentWidth: 2 });
result.status; // "success", or "error" if there is a syntax error
result.problems; // The syntax errors, or an empty array
result.text; // The formatted document, or `null` if there is a syntax error
// server = {
//   host = 'a'; port = 80
// }
```

Only a syntax error keeps a document from being formatted. Whether its values and names are right does not matter.

A `Formatter` is for editors, plugins and other tools that need more than the text. It keeps the options, formats
any number of documents, and also says what changes.

```js
import { Formatter } from "@bconf/language-service/formatter";

const formatter = new Formatter({ indentWidth: 2 });

const result = formatter.format("a=1\nport =80\n");
result.edits; // What changes, which is nothing if it is formatted already or has a syntax error
result.text; // The whole document, which is only made when you read it

// Only the lines that are in a range
formatter.format("a=1\nport =80\n", { from: 4, to: 4 }).edits;
// [{ kind: "spacing", range: { from: 10, to: 10 }, text: " " }]
```

The document stays valid and means the same if you leave some of the edits out, and `applyEdits()` in
`@bconf/language-service/editor` applies the others. The `kind` of an edit is the first of these that it changes:

- `punctuation`: a comma, a semicolon or a pipe
- `line-breaks`: how many line breaks there are
- `indentation`: what is before the first thing on a line
- `spacing`: other spaces, also those at the end of a line

It reads no files or settings. `FORMAT_OPTIONS` describes every option as data: its `type` is `boolean`,
`integer` with a `min` and `max`, or `choice` with a description of each of the `choices`. A plugin for another
formatter can make its own settings from it.

#### Format options

| Option                     | Default       | What it does                                                                                                                                                                                                                                                                                   |
| -------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useTabs`                  | `false`       | Whether lines are indented by tabs instead of spaces.                                                                                                                                                                                                                                          |
| `indentWidth`              | `4`           | How many spaces each level is indented by, if it is not by tabs. From 1 to 16.                                                                                                                                                                                                                 |
| `maxConsecutiveBlankLines` | `1`           | How many blank lines in a row are kept. More than that are removed. From 0 to 100.                                                                                                                                                                                                             |
| `splitStatements`          | `"never"`     | Whether each statement goes on its own line.<br>`"never"`: Statements such as `host = "a"; port = 80` stay on one line.<br>`"multiline"`: They do, except in a block that is all on one line.<br>`"always"`: They do, also in a block such as `{ a = 1; b = 2 }`.                              |
| `splitArrayItems`          | `"never"`     | Whether each item of an array goes on its own line.<br>`"never"`: Items stay on the lines that they are on.<br>`"multiline"`: They do, except in an array that is all on one line.<br>`"always"`: They do in every array with several items.                                                   |
| `splitArguments`           | `"never"`     | Whether each argument of a modifier goes on its own line.<br>`"never"`: Arguments stay on the lines that they are on.<br>`"multiline"`: They do, except in a call that is all on one line.<br>`"always"`: They do in every call with several arguments.                                        |
| `splitBranches`            | `"never"`     | Whether each branch of a resolver goes on its own line.<br>`"never"`: Branches stay on the lines that they are on.<br>`"multiline"`: They do, except in a resolver that is all on one line.<br>`"always"`: They do in every resolver with several branches.                                    |
| `semicolons`               | `"never"`     | Whether the last statement of a line ends with a semicolon. The ones between two statements on a line always stay.<br>`"never"`: It does not.<br>`"always"`: It does.<br>`"preserve"`: Every semicolon stays as it is written.                                                                 |
| `trailingCommas`           | `"multiline"` | Whether there is a comma after the last item of an array or the last argument.<br>`"never"`: There is none.<br>`"multiline"`: There is one if the closing bracket is on another line.<br>`"preserve"`: It stays as it is written.                                                              |
| `leadingPipes`             | `"preserve"`  | Whether there is a `\|` before the first branch of a resolver.<br>`"never"`: There is none.<br>`"multiline"`: There is one if there are several branches and the first one starts on its own line.<br>`"preserve"`: It stays as it is written.                                                 |
| `blockSpacing`             | `true`        | Whether there are spaces inside the brackets of a block, as in `{ a = 1 }`.                                                                                                                                                                                                                    |
| `arraySpacing`             | `false`       | Whether there are spaces inside the brackets of an array, as in `[ 1, 2 ]`.                                                                                                                                                                                                                    |
| `alignComments`            | `"preserve"`  | Whether the comments at the end of lines that follow each other start in the same column.<br>`"never"`: Each of them has the `commentSpacing` before it.<br>`"always"`: They do, and the longest line has the `commentSpacing`.<br>`"preserve"`: The space before them stays as it is written. |
| `commentSpacing`           | `1`           | How many spaces are before a comment that follows something on its line, unless `alignComments` is `"preserve"`. From 1 to 100.                                                                                                                                                                |

`readFormatOptions()` reads such options from the settings of a user, and leaves out what is not valid.

These always apply:

- Spaces around operators, after commas and semicolons, and between the arguments of a directive are one
  space. This includes ones that align the values of several keys.
- What is in brackets is indented by one level more than the line that they are opened on.
- Spaces at the end of lines, and blank lines at the start and end of a file or of brackets, are removed. The
  file ends with one line break.
- A line break after `=>` stays, and what follows it is indented by one more level.

These never change:

- What a document means, and the text of its comments.
- Everything in a string. The indentation of the lines in `"""` and `'''` is part of the text, so they stay
  where they are, also if the block around them is indented differently.
- Whether the file has LF or CRLF line endings.
- A document with a syntax error.

[`types.ts`](src/types.ts) describes what an analysis has. The `data` of a type is what `findMismatches()`
from `bconfjs/tooling` compares values with.
