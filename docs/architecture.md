# Architecture

```
bconfjs           lexer, parser, built-in functions, types
  └─ service      what a document means: problems, hover, completion, where a value comes from
       ├─ server  translates between the service and the Language Server Protocol
       │    └─ editors
       └─ other tools and web pages
```

## The service

`bconf-lsp/service` has everything that is about bconf. The server only translates, so that every
other tool gets the same features.

- **It runs in browsers.** It only imports `bconfjs`. Files are given to it, and it never reads them
  itself.
- **It uses offsets, not lines.** Ranges are UTF-16 offsets, which each tool converts to its own
  positions.
- **It does not run documents.** The `bconfjs` evaluator stops at the first error, and needs a complete
  document with every custom function and environment variable. The service goes through the syntax
  tree itself, continues after errors, and treats what it cannot know as unknown.
- **Unknown is never a problem.** When only an evaluation could tell whether something is wrong, it
  reports nothing.
- **It reuses `bconfjs`** for everything that does not depend on this: the parser, the built-in
  modifiers, and reading and checking types.

What the service says a value is has to be what `bconfjs` evaluates it to. A test compares both for
the examples in the spec, wherever the service claims to know the value.

## Safety

- **Environment variables are never read.** The result of `env()` is unknown, so that a secret cannot
  end up in a hover or a log.
- **Remote files are never loaded without permission**, because opening a document should not make
  requests.
- **Custom functions are never run.** They are described with `@declare`. A call to one that is not
  declared is a warning and not an error, because the application may still provide it.

## Why this is not part of bconfjs

`bconfjs` is one implementation of bconf for applications, and stays small. This repository is for
people who write bconf in an editor, whichever language their application uses. It is released on its
own schedule, and has dependencies that applications do not need.
