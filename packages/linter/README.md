# @bconf/linter

Finds what is valid in a [bconf](https://bconf-lang.org) document, but probably not what somebody meant,
such as a variable that is never used.

It looks at what
[`@bconf/language-service`](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/language-service)
knows about a document, which reports what is certainly wrong. Like the service, it works in Node.js 22.18 or
newer and in browsers.
[`@bconf/lsp`](https://github.com/bconf-lang/bconf-language-services/tree/main/packages/lsp) shows what both
find in an editor.

## Usage

```js
import { Workspace } from "@bconf/language-service";
import { lint } from "@bconf/linter";

const workspace = new Workspace({ read: () => ({ status: "not-found" }) });
workspace.open("file:///app.bconf", "port = 80\nport ?= 8080");
const analysis = await workspace.analyze("file:///app.bconf");

analysis.problems; // What is wrong, which is nothing here
const [problem] = lint(analysis);
problem.code; // "lint.already-set"
problem.severity; // "warning"
problem.reason; // `port` is already set
problem.range; // { from: 10, to: 22 }
// What would solve it, and a comment that ignores it. A person has to choose one.
problem.fixes;
```

A problem has the same form as the ones of the service. It can also have `isUnnecessary` if the marked text
does nothing, and `isDeprecated`, which editors show in their own way.

## Rules

| Rule                        | Reported as | What it reports                                                                                                                                                                                    |
| --------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint.already-set`          | `warning`   | A key or variable that is set again for nothing or for another type: a `?=` after `port = 80`, a `port = 81` before anything uses the first value, a `port = { http = 80 }`, or a `$port = $port`. |
| `lint.changed-export`       | `warning`   | A variable that changes after `@export`, which exports the value that it had until then.                                                                                                           |
| `lint.deprecated`           | `warning`   | A key, value or function that its type or declaration says should no longer be used.                                                                                                               |
| `lint.impossible-condition` | `warning`   | An `eq()` that is always `false`, because its arguments have different types, as in `eq(env("PORT"), 80)`, or are blocks or arrays.                                                                |
| `lint.no-fallback`          | `warning`   | A resolver in which every branch has a condition, so that it fails if none of them is met.                                                                                                         |
| `lint.possibly-missing`     | `warning`   | A key, variable or item that is read, but does not exist in every case, such as `$config.tls` if only one branch of `$config` has `tls`. The document fails if it does not exist.                  |
| `lint.unknown-function`     | `warning`   | A modifier or directive that is neither built in nor declared with `@declare`, such as `lowr()` instead of `lower()`. The application may still provide it.                                        |
| `lint.unreachable-branch`   | `warning`   | A branch that is never used, because one before it has no condition, or has the same one.                                                                                                          |
| `lint.unused-variable`      | `warning`   | A variable that is never read or exported. One in a block does not change the one with the same name outside of it, as in `$debug = false` and `server = { $debug = true }`.                       |
| `lint.variable-in-text`     | `warning`   | A string that has the name of a variable, but not its value, such as `"Hello $name"` instead of `"Hello ${$name}"`, or `${$name}` in single quotes.                                                |

The second argument of `lint()` changes what the problems of a rule are reported as: `error`, `warning`,
`info`, `hint` or `off`. `all` is for the rules that are not listed.

```js
lint(analysis, { "lint.already-set": "error", "lint.no-fallback": "off" });
lint(analysis, { all: "off", "lint.unused-variable": "warning" });
```

`readLintOptions()` reads such options from the settings of a user, and leaves out what is not valid.
`LINT_RULES` has the description and the default of every rule.

Nothing is reported if it depends on something that is not known, such as an import that is not loaded.
`null` and `false` can be replaced with any other type, and a default for a key that comes from an import
or a spread is fine.

## Comments

Comments turn rules off in a document:

```bconf
port = 80
// bconf-ignore lint.already-set: the application takes both
port = { http = 80 }

$build = 7 // bconf-ignore
```

- `// bconf-ignore` is for the problems that start on its own line, or on the next line with something on it
  if the comment is alone on its line.
- `// bconf-ignore-file` is for the whole file, wherever it is.
- Both are for every lint rule, or only for the ones that follow. What comes after those is a note.

What the service reports cannot be ignored.

`findIgnoreComments()` returns the comments, for tools that have rules of their own.
