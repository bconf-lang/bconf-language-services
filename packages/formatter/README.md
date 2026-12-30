# @bconf/formatter

Formats [bconf](https://bconf-lang.org) documents. It keeps your line breaks, never wraps long lines, and what
it changes can be configured.

It works in Node.js 22.18 or newer and in browsers.
[`@bconf/lsp`](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/lsp) uses it to format
documents in an editor.

## Usage

```js
import { findFormatEdits, format } from "@bconf/formatter";

format("server={\nhost='a';port=80\n}");
// server = {
//     host = 'a'; port = 80
// }

format("server = { host = 'a'; port = 80 }", { splitStatements: "always", indent: 2 });
// server = {
//   host = 'a'
//   port = 80
// }

format("port = "); // undefined, because it has a syntax error

// Only what changes, such as for an editor. Offsets are UTF-16 offsets.
findFormatEdits("port =80\n"); // [{ range: { from: 6, to: 6 }, text: " " }]
```

Each edit leaves the document valid and with the same meaning, also if it is the only one that is applied.

## Options

| Option                     | Default       | Other values              | What it does                                                                                                                                                                                                               |
| -------------------------- | ------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `indent`                   | `4`           | 1 to 16, `"tab"`          | How many spaces each level is indented by, or `"tab"`. Editors use their own setting for this.                                                                                                                             |
| `maxConsecutiveBlankLines` | `1`           | 0 to 100                  | How many blank lines in a row are kept. More than that are removed.                                                                                                                                                        |
| `splitStatements`          | `"never"`     | `"multiline"`, `"always"` | `"never"` keeps statements such as `host = "a"; port = 80` on one line. `"multiline"` puts each of them on its own line, unless the whole block is on one line. `"always"` also splits a block such as `{ a = 1; b = 2 }`. |
| `splitArrayItems`          | `"never"`     | `"multiline"`, `"always"` | The same as `splitStatements`, for the items of an array.                                                                                                                                                                  |
| `splitArguments`           | `"never"`     | `"multiline"`, `"always"` | The same as `splitStatements`, for the arguments of a modifier.                                                                                                                                                            |
| `splitBranches`            | `"never"`     | `"multiline"`, `"always"` | The same as `splitStatements`, for the branches of a resolver.                                                                                                                                                             |
| `semicolons`               | `"never"`     | `"always"`, `"preserve"`  | Whether the last statement of a line ends with a semicolon. `"preserve"` keeps what is written. The ones between two statements on a line always stay.                                                                     |
| `trailingCommas`           | `"multiline"` | `"never"`, `"preserve"`   | Whether there is a comma after the last item or argument. `"multiline"` writes one if the closing bracket is on another line, and `"preserve"` keeps what is written.                                                      |
| `leadingPipes`             | `"preserve"`  | `"never"`, `"multiline"`  | Whether there is a `\|` before the first branch of a resolver. `"multiline"` writes one if there are several branches and the first one starts on its own line, and `"preserve"` keeps what is written.                    |
| `blockSpacing`             | `true`        | `false`                   | Whether there are spaces inside the brackets of a block, as in `{ a = 1 }`.                                                                                                                                                |
| `arraySpacing`             | `false`       | `true`                    | Whether there are spaces inside the brackets of an array, as in `[ 1, 2 ]`.                                                                                                                                                |
| `commentSpacing`           | `"preserve"`  | 1 to 100                  | How many spaces are before a comment that follows something on its line. `"preserve"` keeps what is written.                                                                                                               |
| `alignComments`            | `false`       | `true`                    | Whether the comments at the end of lines that follow each other start in the same column. The longest line has the `commentSpacing`, or one space if that is preserved.                                                    |

`readFormatOptions()` reads such options from the settings of a user, and leaves out what is not valid.
`FORMAT_OPTIONS` has the description, the default and the values of every option.

## What always happens

- Spaces around operators, after commas and semicolons, and between the arguments of a directive are one
  space. This includes ones that align the values of several keys.
- What is in brackets is indented by one level more than the line that they are opened on.
- Spaces at the end of lines, and blank lines at the start and end of a file or of brackets, are removed. The
  file ends with one line break.
- A line break after `=>` stays, and what follows it is indented by one more level.

## What never changes

- What a document means, and the text of its comments.
- Everything in a string. The indentation of the lines in `"""` and `'''` is part of the text, so they stay
  where they are, also if the block around them is indented differently.
- Whether the file has LF or CRLF line endings.
- A document with a syntax error.
