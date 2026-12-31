# Architecture

```
bconfjs           lexer, parser, built-in functions, types
  └─ service      what a document means: problems, hover, completion, where a value comes from
       └─ linter  what is valid but probably a mistake
            ├─ server  translates between the two and the Language Server Protocol
            │    └─ editors
            └─ other tools and web pages, which can also use only the service
```

## The service

The service is the package `@bconf/language-service`, the linter is `@bconf/linter`, and the server is
`@bconf/lsp`. The first two have everything that is about bconf. The server only translates, so that every
other tool gets the same features.

- **It runs in browsers.** It only imports `bconfjs`. Files are given to it, and it never reads them
  itself.
- **It uses offsets, not lines.** Ranges are UTF-16 offsets, which each tool converts to its own
  positions.
- **It has no format of its own for showing things.** It says what is there as plain data, such as what can
  be written at a position with its type and value, and can write values and types as bconf. Markdown,
  links, icons and everything else that only some tools need is left to them.
- **It does not run documents.** The `bconfjs` evaluator stops at the first error, and needs a complete
  document with every custom function and environment variable. The service goes through the syntax
  tree itself, continues after errors, and treats what it cannot know as unknown.
- **Unknown is never a problem.** When only an evaluation could tell whether something is wrong, it
  reports nothing, and what is only suspicious is up to the linter. What is certainly wrong is an error,
  also in a part that may not be used, because it fails as soon as it is.
- **It reuses `bconfjs`** for everything that does not depend on this: the parser, the built-in
  modifiers, and comparing values with types. The built-in directives are written again, because the
  ones in `bconfjs` are asynchronous and need values that are completely known. Tests compare which
  kind of error both find for wrong arguments and types. The messages are our own.

What the service says a value is has to be what `bconfjs` evaluates it to. A test compares both for
every example in the spec, wherever the service claims to know the value, and checks that there is no
error in what `bconfjs` accepts.

### How a file is evaluated

Each file goes through these steps once, and the result is kept until the file or something that it
imports changes. Then only that file and the ones that import it are evaluated again.

```
workspace.ts  which files there are, and what is kept
  └─ source ─ syntax.ts ─ evaluate.ts ─ problems.ts ─ analysis.ts
                               │                          ├─ present.ts   how values look to other code
                               │                          └─ trace.ts
                               ├─ directives.ts    @import, @export, ...
                               ├─ type-reader.ts   the arguments of @type and @schema
                               ├─ declarations.ts  @declare, and calls of what it declares
                               ├─ builtins.ts      ref(), len(), ...
                               ├─ conditions.ts    when something is the case, and what follows from it
                               ├─ state.ts         what is kept about a file, and how statements change it
                               └─ values.ts        blocks and arrays, and reading them at any time

type-info.ts  what a type is, and the built-in ones
type-data.ts  turns values into data for bconfjs, and types into data and back
schema.ts     compares values with types
locate.ts     finds the text that a part of a value comes from
expected.ts   which types there are for a position
names.ts      which parts of a document are the same name
brackets.ts   which brackets and quotes are open or belong together, from the tokens
write.ts      values, types and signatures as text, and the wording of messages
suggest.ts    what somebody may have meant with a name that does not exist
fixes.ts      the changes to the text that quick fixes make
```

Each path that can be imported is for one thing:

| Path         | File           | What it is for                                                               |
| ------------ | -------------- | ---------------------------------------------------------------------------- |
| the root     | `index.ts`     | What documents mean: `Workspace`, and the `Analysis` of each file            |
| `/editor`    | `editor.ts`    | What an editor shows and does: completion, renaming, and writing for a hover |
| `/formatter` | `formatter.ts` | How a document is written, which only needs its syntax                       |
| `/remote`    | `remote.ts`    | Downloading the remote files that were allowed, for a tool that wants that   |
| `/utils`     | `utils.ts`     | What tools such as the linter use to write messages and fixes                |

`completions.ts` (what can be written at a position, and which function and argument it is in) and
`references.ts` (finding and renaming a name in the whole project) are only for editors. They use an
`Analysis` or a `Workspace`, and nothing that evaluates a document can import them. `pnpm lint` checks this,
and that no files import each other in a circle.

Completion and argument help read the tokens as well, because text that is being written often has no
useful syntax tree.

All of this is synchronous. Only reading files can take time: `Workspace` evaluates a file with the
imports that it has, and starts over once the missing ones were read. This way nothing can change in
the middle of an evaluation. `imports.ts` turns the path of an import into the URL of a file.

`evaluate.ts` goes through the statements in the order in which `bconfjs` evaluates them. It does not
change values. Every key, variable and item is a **slot** with a list of its **writes**, each of which
has a time and the statement that made it. This one list answers several questions:

- The value at a position is the last write before the time of that position, so a value can be read as
  it was at any place in the document.
- A copy, a spread or an import is a **view** of a block at a time, which costs nothing until a part of
  it is read.
- Where a value comes from is found by following its writes back, only when somebody asks.

What is not known is part of this. An **unknown** value has the kinds that it can still be. A write can
be certain or only possible, such as a `?=` on a key that may exist, or a statement in a branch that
depends on an unknown condition. When the key itself is not known, such as in `"${env("NAME")}" = 1`, it
may have changed every key of the block.

A value can also be known to be **one of a few**, such as what `(eq($env, "production") => $prod | $dev)`
gives. If all of them are blocks, it is a block like any other for everything that reads it. A key can then
have each of their values, only may exist if one of them does not have it, and does not exist if none of
them does. Arrays work the same way. This is a `ChoiceContainer`, which only looks up what is read. If it
can also be something else, it is an unknown value that lists what it can be, and reading a key looks at
its blocks.

Each of the values has the **condition** that leads to it, and a key that may not exist has the one that it is
missing for. Conditions are never evaluated, only compared: the same unknown value is the same in the whole
document, and so is the result of a built-in modifier with the same arguments. In a branch of a resolver, the
condition of the branch is one of the **facts**, and a value that is read there can only be one that fits
them. This is why `$config.tls` is certain in `($is_prod => $config.tls | false)` if every block for
`$is_prod` has it. A condition that is too long is one about which nothing is known, which is never
wrong. `random.test.ts` compares what is said about many documents with every evaluation of them.

The `shapes` of a value in the public API are what it is with the facts of each case. A hover shows all of
them and never mixes them, however long that is. There is only a limit because every condition doubles
them.

Files that import each other cannot all be evaluated before each other. What is found out about the
others while one of them is analyzed is only used for that one, so that the result does not depend on
which file was opened first.

A mistake in a part that may be evaluated, such as a branch of a resolver, is an error like any other. It has
`isConditional`, because the document can still be valid, so that a file with one can be imported. So does a value that is wrong in one case, such as `lower($name)` if
`$name` can be `null`, unless the facts say that it is not. A part that is never evaluated has no errors. An error leaves an unknown value
behind, so that one mistake is one problem. For the same reason, `syntax.ts` parses a document with a
missing quote again as if it were there, because everything after it would be inside out otherwise.

### Types

A type is a block like any other, as in `bconfjs`, which also has the **data** of the type. The data is
what `findMismatches` in `bconfjs` compares values with. The parts of a type that are not known are left
out of it, so that it matches everything that the type could match, and `isComplete` says whether there
are any. This is why a schema with an unknown part can still find mistakes in the rest.

Schemas are compared once everything in a file was evaluated, with the blocks as they are at the end.
A value is turned into data for that, in which the parts that are not known are marked, and
`findMismatches` leaves them out. Where only the kind is known, such as for `env()`, only the kind is
compared. If a value is one of a few, each of them is compared by itself: each one that does not
match is an error, which is conditional unless none of them matches. Each mismatch has a path, and `locate.ts` follows the writes along the path to the text that
set the value. If that is in another file, the import is marked, and the place in the other file is
related to it. While a bracket or quote is open, nothing is compared, because the rest of the document
is in the wrong block.

`@declare` does not change what a document evaluates to, so mistakes in it and in the calls of what it
declares are conditional errors. The result of a call is unknown, and has the declared type. The function can
still return something else, so using the result in a way that does not fit is a conditional error as well, and no
other value is worked out from it.

### Names in all files

A key belongs to the block that it is written in, also if a spread or import brings one with the same name.
Each write has the key that its value is from, so the `definitions` of a key that is read are the ones that
give it its value. `definition` is simpler: it is where the name was written first, for going there.

There can be more than one of the `definitions`, because a resolver can result in one of a few blocks.
`NameGroups` puts them together, and everything in one group is the
same name.

`findReferences()` and `findRenameEdits()` use a `Snapshot` of the workspace, which has its own workspace that reads every file
once and is thrown away afterwards. So nothing can change on the way, and the files of a large project are
not kept. `FileHost.list()` says which files there are. Only the ones with an `@import` are evaluated, and
none if no other file can use the name.

A rename evaluates the files again with the new name. It is refused if a renamed name is then in the same
group as one that had the new name before. What only an evaluation could tell is left alone, because
somebody who renames something has to check that anyway.

### The formatter

The formatter only needs the syntax of a document, so it uses `bconfjs` and nothing else in the service. It works on the
tokens instead of writing the syntax tree again, because the tree has no comments or line breaks, and the writer
decides about both.

- **It decides about gaps.** `readPieces()` puts the tokens of a string together, because nothing in a string can
  change, and finds out what each bracket is for. `plan()` then decides for each bracket which separators it
  has and what in it goes on a new line. `planGaps()` decides what is between every two pieces, and each gap
  that is different is an edit.
- **Any of the edits can be left out**, so that an editor can format only some lines. A change that would need two
  edits is not made, such as moving a comma to before a comment.
- **Formatting twice is the same as once**, for every combination of options. What an option looks at can't
  be something that the same option changes, unless the result says the same.
- **It has two levels.** `format()` returns the text or the problems, for whoever needs nothing else. A
  `Formatter` keeps the options like the `Evaluator` of `bconfjs`, and finds the edits and applies them in two
  steps, so that nobody pays for a text that they don't need.
- **It returns data**, and reads no files or settings, so that a plugin for another formatter only has to
  translate. For the same reason every option has one type and is described in `FORMAT_OPTIONS`, without words
  that only fit one tool.
- **Preferences are options.** Something that people would want in different ways gets an option in
  `format-options.ts`, and lines are never wrapped. `pnpm test -u` adds an option to the README and to the
  `bconf.format` setting of the extension.

`test/formatter.test.ts` checks this with documents that have white space, comments and separators everywhere. After a
change, run it once with a much higher `COUNT`.

### What the service cannot know

- The results of `env()` and of custom modifiers and directives, other than their declared types. A
  custom function can also export variables, so it is not known which ones a file with one does not have.
- Which part of an unknown value does not match a type. Only its kind is compared, also when its declared
  type has more details.
- Whether the application changes a value or fills in the `default` of a type before it uses it.
- What is in a file that could not be loaded.
- A statement with a syntax error, and the values that depend on it. While one is being written, a name
  that is mentioned in it is not reported as undefined or unused.
- Items counted from the end of an array whose length is not known.
- What goes beyond a limit, because a few lines can build values of any size. `Budget` in `values.ts`
  limits the work for the values of one file, and `trace.ts` has limits for one trace. Unions and arrays
  in types have a limit of their own.

### Adding to it

- The root only says what a document means. If something new is only for editors or for writing messages, it
  belongs in `/editor` or `/utils`, as a function that takes an `Analysis`.
- Something that needs names or values, such as completion, only needs `Analysis`. Its `occurrences` are
  every part of every path in the document, with the variable, the definitions and the value of each one.
- Directives are in the `DIRECTIVES` map in `directives.ts`. A directive gets its unevaluated
  arguments, and returns its result. `DirectiveCall` evaluates and checks them.
- Most of the work is done for every key and value of a document, each time that somebody types.
  `pnpm bench` shows how long that takes, so run it before and after a change to it.
- Something that copies or compares whole blocks and arrays has to ask the `Budget` first.
- The details of the built-in types and of `@declare`, and the options of directives, are types
  themselves, in `type-info.ts`. Completion and hover read them like any other type.
- A problem goes through `Reporter`, which knows whether the statement is evaluated at all.
- The `reason` of a problem is short and says one thing: what is wrong, not where it is or what to do.
  It is in sentence case without a full stop, with names, types and values in backticks, such as
  ``Expected `int`, found `"x"` ``. The helpers for that are in `write.ts`. What somebody could do is
  in `fixes`, as text to change, and `advice` is only for what was probably meant. Each tool decides
  whether it shows them. The server does, after the reason.
- Names are only compared for the document that somebody asks for, and not for its imports. A test
  applies each kind of fix and checks that the document is valid.

## The linter

The service reports what is wrong, and fails if an evaluation gets there. The linter reports what may be
fine, but is suspicious or could fail, so its rules can be turned off. It is a package of its own, and a tool
that wants both asks both.

- **Each rule is a file in `rules/`**, with its test next to it. A rule is a `LintRule`: what its problems are
  reported as by default, a description, and `check()`, which returns what it finds. What several rules need is
  in `helpers.ts`.
- **A rule only uses `Analysis`** and `@bconf/language-service/utils`, so that a rule outside of this repository
  can do the same. If one needs something that only the evaluation knows, add it to `Analysis` first.
- **No warning is better than a wrong one.** A rule reports what is certain: a statement whose
  `isReached` is `yes`, and a value that is known. The rules that compare statements report nothing
  in a file with a syntax error, because a bracket that is missing moves statements to another block.
- **A few general rules are better than many small ones.** Before adding one, look whether an existing rule
  could say it. The rules that compare values leave a mismatch with a schema to the schema.
- **A rule does not know about the options.** `lint()` runs the ones that are not `off`, and leaves out what a
  `// bconf-ignore` comment is for.
- **A finding says more about itself**: `isUnnecessary` if the marked text does nothing, which editors
  show faded, and `fixes`. A rule gives its fixes as a function, which `lint()` only calls for the first
  problems, and `lint()` adds the fix that ignores the rule.
- **Types are not values.** `assignments`, `blocks` and `resolvers` do not have the ones in the arguments of
  `@type`, `@schema` and `@declare`. A rule that looks at something else has to skip them itself.

To add a rule, write its file and add it to `LINT_RULES` in `rules/index.ts`. `LintCode` and the options
follow from that, and `pnpm test -u` adds it to the READMEs and to the `bconf.lint` setting of the extension.
Every rule goes through all assignments or blocks each time that somebody types, so look at what is cheap
first, and only read `occurrences` or `nodesAt()` for what is left. `pnpm bench` shows how long each one takes.

## The server

The server holds a `Workspace` and publishes the problems of open documents, with what the linter finds in
them. A document that is open is used instead of the file on the disk. When a file changes, every open document that imports it is
checked again. Editors that can watch files say when one changes on the disk, and saving a document
also reads the others again. What was found out about them is only thrown away if they are different.

Formatting only needs the text of the document. For everything else, such as hover and completion, it asks the `Analysis` of the text that the
document has at that moment. If the text changes before the answer is ready, there is none, because the
positions would not fit anymore. What the server shows of a document is in code or
escaped, so that a viewer of Markdown does not load an image that a file names.

Where the protocol has nothing for a feature, the editor can say in the initialization options that it runs a
command, and the server then links to it. `bconf.showPlaces` shows the places where a value is set. The
extension only trusts this one command in Markdown.

## Safety

- **Environment variables are never read.** The result of `env()` is unknown, so that a secret cannot
  end up in a hover or a log.
- **Nothing is downloaded unless the user allows it**, so that opening a document makes no requests.
  An import of a remote file is marked, and its values are unknown until then. Files on another computer
  are never read, and ones that are far too large are left out.
- **Custom functions are never run.** They are described with `@declare`. A call to one that is not
  declared is a warning of the linter and not an error, because the application may still provide it.

### Remote files

A `Workspace` never makes a request. It asks its `FileHost`, which can say that loading a file needs
permission. `RemoteFiles` in the service is what a host can use for URLs, and `remote.ts` is the only
code that makes requests:

- What is allowed is a list of URLs, and nothing shorter, such as a host. A URL can have values from
  other files in it, as in `@import "https://example.com/?key=${$key}"`, so a person has to have seen
  the whole URL. A URL with a user name or password is never requested.
- The list comes from the settings of the user. Another editor passes it in `allowedImports`, as an
  initialization option or in the settings under `bconf`, and has to make sure that a project cannot set
  it. The extension only reads what the user set for themselves, and passes nothing in a workspace that
  is not trusted.
- Redirects are followed one at a time, and each URL has to be allowed before it is requested. What a
  remote file imports needs permission like any other import.
- A browser does not tell a page where a redirect leads. It could only follow it before anyone allowed the
  URL, so a file that redirects cannot be loaded there. The server of a file also has to allow requests from
  other pages (CORS).
- A request is a `GET` without cookies or credentials, with a timeout. Its body is only read up to the
  same size as a file on the disk.
- Downloads are kept in memory until the server stops, or `bconf.reloadRemoteImports` is run. What was
  downloaded is not used anymore once its URL, or one that redirected to it, is not allowed, and a
  download that still runs is stopped.

Requests about a document, such as a hover, wait until what it imports is downloaded or has failed.

The code lenses and quick fixes that allow a URL run a command of the editor, which only the extension
has, because the server keeps no settings.
