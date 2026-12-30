import { describe, expect, test } from "vitest";
import { LINT_RULES, Workspace, type LintCode, type LintOptions } from "@bconf/language-service";
import { APP, analyze, createHost, listProblems } from "../test/helpers.ts";

type Files = Record<string, string>;

const UNUSED = "lint.unused-variable";
const SET = "lint.already-set";
const EMPTY = "lint.variables-only";
const SHADOWED = "lint.shadowed-variable";
const EXPORT = "lint.changed-export";
const TEXT = "lint.variable-in-text";
const CONDITION = "lint.impossible-condition";
const BRANCH = "lint.unreachable-branch";
const NOTHING = "lint.no-effect";
const FALLBACK = "lint.no-fallback";

const BASE = { "base.bconf": 'port = 80\nname = "a"\nserver.host = "h"\nserver.port = 1' };

/** The text that a rule marks in a document. */
async function report(code: LintCode, source: string, files?: Files): Promise<string[]> {
    const { problems } = await analyze(source, files);
    return problems
        .filter((problem) => problem.code === code)
        .map(({ range }) => source.slice(range.from, range.to));
}

/**
 * Like `report()`, in a document that can read any path, so that no value is certainly unused and
 * only a change of the type is reported.
 */
async function reportChange(source: string, files?: Files): Promise<string[]> {
    return report(SET, `${source}\nunknown = ref(env('R'))`, files);
}

/** The problems of a document, with only the titles of their fixes. */
async function problemsOf(source: string): Promise<unknown[]> {
    const { problems } = await analyze(source);
    return problems.map((problem) =>
        Object.assign({}, problem, { fixes: problem.fixes?.map(({ title }) => title) }),
    );
}

/** What a rule says about a document that it reports one thing in. */
async function reason(code: LintCode, source: string): Promise<string | undefined> {
    const { problems } = await analyze(source);
    return problems.find((problem) => problem.code === code)?.reason;
}

describe("unused variables", () => {
    test("are reported at their declaration", async () => {
        expect(await report(UNUSED, "$a = 1\n$a = 2")).toEqual(["$a"]);
    });

    test("are found in a block next to one that uses the same name", async () => {
        expect(await report(UNUSED, "a = { $v = 1 }\nb = { $v = 2; c = $v }")).toEqual(["$v"]);
    });

    test("are found if another one with the same name is read", async () => {
        expect(await report(UNUSED, "b = { $a = 2 }\n$a = 1\nc = $a")).toEqual(["$a"]);
    });

    test("are not reported if they are used where they cannot be", async () => {
        expect(await report(UNUSED, "a = $b\n$b = 1")).toEqual([]);
        expect(await report(UNUSED, "a = $b\n$b = 1\n$c = 1")).toEqual(["$c"]);
    });

    test.each([
        "$a = 1\nb = $a",
        "$a = 1\n@export { $a }",
        "@export { $a = 1 }",
        "$a = 1\nb = { c = { d = $a } }",
        '$a = 1\nb = "x${$a}y"',
        "$a = 1\nb = x($a)",
        "$a = 1\n@x $a",
        "$a = 1\nb = @x { c = $a }",
        '$a = 1\nb = ref("$a")',
        '$a = 1\nb = defined("$a")',
        "$a = { b = 1 }\nc = $a.b",
        "$a = 1\nb = { $a = $a; c = $a }",
        "$a = true\nb = ($a => 1 | 2)",
        '$a = "k"\n"${$a}" = 1',
        "$a = [1]\nb = [...$a]",
    ])("are not reported for %j", async (source) => {
        expect(await report(UNUSED, source)).toEqual([]);
    });

    test("is not reported for a variable that an importing file reads", async () => {
        const files = { "x.bconf": "$v = 1\n@export { $v }" };
        const source = '$x = @import "./x.bconf"\na = $x.$v';
        expect(await report(UNUSED, source, files)).toEqual([]);
    });

    test("is not reported for what an imported file does not use", async () => {
        expect(await report(UNUSED, '...@import "./x.bconf"', { "x.bconf": "$v = 1" })).toEqual([]);
    });

    test("are not reported for an import that may only be there for what it declares", async () => {
        const files = { "f.bconf": "@declare modifier f", "g.bconf": '...@import "./f.bconf"' };
        expect(await report(UNUSED, '$x = @import "./f.bconf"', files)).toEqual([]);
        expect(await report(UNUSED, '$x = @import "./g.bconf"', files)).toEqual([]);
        expect(await report(UNUSED, '$x = @import "https://example.com/a.bconf"')).toEqual([]);
        expect(await report(UNUSED, '$x = @import "./base.bconf"', BASE)).toEqual(["$x"]);
    });

    test("is reported for a variable that is only written to", async () => {
        expect(await report(UNUSED, "$a = {}\n$a.b = 1")).toEqual(["$a"]);
    });
});

describe("a change of the type", () => {
    test("says where the key is set first", async () => {
        expect(await problemsOf("port = 80\nx = ref('port')\nport = { http = 80 }")).toEqual([
            {
                severity: "warning",
                code: SET,
                reason: "`port` is already set",
                range: { from: 26, to: 30 },
                related: [{ reason: "It is set here first", range: { from: 0, to: 4 } }],
                fixes: ["Ignore this lint.already-set problem"],
            },
        ]);
    });

    test.each([
        ["a.b = 1\na.b = 'x'", "a.b"],
        ["a.b = 1\na = 5", "a"],
        ["a = { b = 1; b = [1] }", "b"],
        ["a = { b = 1 }\na.b = []", "a.b"],
        ["$a = 1\n$a = {}\nb = $a", "$a"],
        ["a = true\na = 'yes'", "a"],
        ["a = 'x'\na = 1.5", "a"],
        ["a = 1\na = 2\na = {}", "a"],
        ["$b = 1\na = $b\na = [$b]", "a"],
        // The kind is known, also if the value is not.
        ["a = env('A')\na = { b = 1 }", "a"],
        ["a = foo({ b = 1; b = {} })", "b"],
    ])("is reported in %j", async (source, marked) => {
        expect(await reportChange(source)).toEqual([marked]);
    });

    test("is not reported for a key from another file, which is meant to be changed", async () => {
        const source = '...@import "./base.bconf"\nport = { http = 80 }\nserver.host = 1';
        expect(await reportChange(source, BASE)).toEqual([]);
    });

    test.each([
        ["the same type", "a = 1\na = 2\nb = {}\nb = { c = 1 }"],
        ["another kind of number", "a = 1\na = 1.5\na = 2"],
        ["null as a placeholder", "a = null\na = {}\nb = {}\nb = null"],
        ["false for something that is off", "a = false\na = {}\nb = {}\nb = false"],
        ["a string that a number can be read from", "a = 80\na = env('A')\na = 80"],
        ["an unknown value", "a = 1\na = foo()\na = {}"],
        ["a value that may be missing", "a = (foo() => 1 | null)\na = {}"],
        ["one of several types", "a = (foo() => 1 | [1])\na = [2]"],
        ["a key that may not exist", "a = foo()\na.b = 1\na = foo()\na.b = {}"],
        ["a value that is made from the one before", "$a = { b = 1 }\n$a = keys($a)\nd = $a"],
        ["a key that is made from itself", 'a = 80\na = { http = ref("a") }'],
        ["items of an array", "a = [1]\na[0] = 'x'"],
        ["a branch that is not taken", "a = (false => { b = 1; b = {} } | 1)"],
        ["a branch that may not be taken", "a = (foo() => { b = 1; b = {} } | 1)"],
        ["a type", "a = @type { b = 1; b = {} }\n@declare modifier foo { b = 1; b = {} }"],
        ["a key from a spread", "$b = { c = 1 }\na = { ...$b; c = {} }"],
        ["a name that is still being written", "port = 80\nport"],
        ["a value that is still being written", "port = 80\nport = {"],
        ["a block that is not closed", "a = {\n port = 80\n\nport = {}"],
        ["what does not match a schema", "@schema { a = @type int }\na = 1\na = 'x'"],
        ["the same key of another block", "a = { b = 1 }\nc = { b = {} }\nb = 'x'"],
        ["a variable of another block", "$a = 1\nb = { $a = {}; c = $a }\nd = $a"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await reportChange(source)).toEqual([]);
    });

    test("is not reported if the import is not loaded", async () => {
        const source = '...@import "https://example.com/a.bconf"\nport = {}';
        expect(await report(SET, source)).toEqual([]);
    });
});

describe("a block with only variables", () => {
    test("is reported at its first line", async () => {
        const source = "a = {\n    $b = 1\n    $c = $b\n}";
        expect(await report(EMPTY, source)).toEqual(["{"]);
        expect(await reason(EMPTY, source)).toBe("This block has no keys");
    });

    test.each([
        "a = { $b = 1 }",
        "$a = { $b = 1 }\nc = $a",
        "a = [{ $b = 1 }]",
        "a = { $b.c = 1 }",
        "a = { $b = 1; $b ?= 2 }",
        "a = { $b = 1 }\nc = { $b = 1; d = $b }",
        "@export { $a = { $b = 1 } }",
    ])("is reported in %j", async (source) => {
        expect(await report(EMPTY, source)).toHaveLength(1);
    });

    test.each([
        ["an empty block", "a = {}"],
        ["a block with a key", "a = { $b = 1; c = $b }"],
        ["a variable that was meant to change another one", "$a = 1\nb = { $a = 2 }\nc = $a"],
        ["variables that are read through the block", "$a = { $b = 1 }\nc = $a.$b"],
        ["variables that are read by their path", 'a = { $b = 1 }\nc = ref("a.$b")'],
        ["variables that may be read by their path", "a = { $b = 1 }\nc = ref(foo())"],
        ["a block that gets a key later", "a = { $b = 1 }\na.c = 2"],
        ["a block that may get a key later", 'a = { $b = 1 }\na."${foo()}" = 2'],
        ["a block with a spread", "a = { $b = 1; ...foo() }\nc = { $d = {}; ...$d }"],
        ["an argument of an unknown function", "a = foo({ $b = 1 })\n@bar { $b = 1 }"],
        ["exports", "@export { $a = 1 }"],
        ["a file", "$a = 1\n$b = 2"],
        ["a branch that is not taken", "a = (false => { $b = 1 } | 1)"],
        ["a type", "a = @type { $b = 1 }"],
        ["a block that is still being written", "a = { $b = 1"],
        ["a statement that is still being written", "a = { $b = 1; c = }"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(EMPTY, source)).toEqual([]);
    });
});

describe("a default that is never used", () => {
    test("says where the key is set", async () => {
        expect(await problemsOf("port = 80\nport ?= 8080")).toEqual([
            {
                severity: "warning",
                code: SET,
                reason: "`port` is already set",
                range: { from: 10, to: 22 },
                related: [{ reason: "It is set here first", range: { from: 0, to: 4 } }],
                isUnnecessary: true,
                fixes: ["Remove this default", "Ignore this lint.already-set problem"],
            },
        ]);
    });

    test.each([
        ["a ?= 1\na ?= 2", "a ?= 2"],
        ["a = env('A')\na ?= 2", "a ?= 2"],
        ["a = null\na ?= 2", "a ?= 2"],
        ["a = { b = 1 }\na.b ?= 2", "a.b ?= 2"],
        ["a.b = 1\na ?= {}", "a ?= {}"],
        ["a = { b.c = 1; b.c ?= 2 }", "b.c ?= 2"],
        ["$a = 1\n$a ?= 2\nb = $a", "$a ?= 2"],
        ["a = 1\n...foo()\na ?= 2", "a ?= 2"],
        ["a = (true => { b = 1; b ?= 2 } | 1)", "b ?= 2"],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(SET, source)).toEqual([marked]);
    });

    test.each([
        ["a new key", "a ?= 1"],
        ["a key that may exist", "...foo()\na ?= 1"],
        ["a key that a branch may set", "a = (foo() => { b = 1 } | {})\na.b ?= 2"],
        ["a key of the branch that is taken", "$a = true\nb = ($a => { c = 1 } | {})\nb.c ?= 2"],
        [
            "a key of a block that a condition chooses",
            "$dev = { port = 1 }\n$prod = {}\na = (true => $dev | $prod)\na.port ?= 80",
        ],
        ["a key from a spread", "$a = { b = 1 }\nc = { ...$a; b ?= 2 }"],
        ["a name with a value in it", '$a = "b"\n"${$a}" = 1\nb ?= 2\n"${$a}" ?= 3'],
        ["the same name in another block", "a = 1\nb = { a ?= 2 }"],
        ["a branch that is not taken", "a = 1\nb = (false => { c = 1; c ?= 2 } | 1)"],
        ["a type", "a = @type { b = 1; b ?= 2 }"],
        ["a value that is still being written", "a = 1\na ?="],
        ["a block that is not closed", "a = {\n b = 1\n\nb ?= 2"],
        ["an item of an array", "a = [1]\na[0] ?= 2"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(SET, source)).toEqual([]);
    });

    test.each([
        '...@import "./base.bconf"\nport ?= 2',
        '$b = @import "./base.bconf"\na = { ...$b; port ?= 2 }\nb = $b.server\nb.host ?= "x"',
        '...@import "./base.bconf"\nserver.host ?= "x"',
        '...@import "https://example.com/a.bconf"\nport ?= 2',
    ])("is not reported for a key from another file in %j", async (source) => {
        expect(await report(SET, source, BASE)).toEqual([]);
    });
});

describe("a value that is overwritten", () => {
    test("says where the key is set before", async () => {
        expect(await problemsOf("port = 80\nport = 81")).toEqual([
            {
                severity: "warning",
                code: SET,
                reason: "`port` is already set",
                range: { from: 10, to: 14 },
                related: [{ reason: "It is set here first", range: { from: 0, to: 4 } }],
                fixes: ["Remove the first value", "Ignore this lint.already-set problem"],
            },
        ]);
    });

    test.each([
        ["$a = 1\n$a = 2\nb = $a", ["$a"]],
        ["a.b = 1\na.b = 2", ["a.b"]],
        ["x = { a = 1; a = 2 }", ["a"]],
        ["a = 1\na = 2\na = 3", ["a", "a"]],
        ["a = env('A')\nb = 1\na = env('B')", ["a"]],
        ["a = 1\na ?= 2\na = 3", ["a ?= 2", "a"]],
        ["a ?= 1\na = 2", ["a"]],
        ["$a = { b = 1 }\n$a.c = 2\n$a = {}\nd = $a", ["$a"]],
        ["$a = 1\nc = { $a = 5; b = $a }\n$a = 2\nd = $a", ["$a"]],
        ["$b = 1\n$a = $b\n$a = $b\nc = $a", ["$a"]],
        ["$a = 1\nb = $a\n$a = 2\n$a = 3\nc = $a", ["$a"]],
        ["a = 1\na = 1", ["a"]],
        ["a = 1\na = {}", ["a"]],
        ["a = 1\na ?= 2", ["a ?= 2"]],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(SET, source)).toEqual(marked);
    });

    test.each([
        ["a value that is used", "$a = 1\nb = $a\n$a = 2\nc = $a"],
        ["a value that is used in another block", "$a = 1\nb = { c = $a }\n$a = 2\nc = $a"],
        ["a value that the next one is made from", "$a = 1\n$a = add($a, 1)\nb = $a"],
        ["a value that is used by its path", "a = 1\nb = ref('a')\na = 2"],
        ["a value of which a part is used", "$a = { b = 1 }\nc = $a.b\n$a = {}\nd = $a"],
        ["a part of a value that is used", "$a.b = 1\nc = $a\n$a.b = 2\nd = $a"],
        ["a part of a value that a path uses", "a.b = 1\nc = ref('a')\na.b = 2"],
        ["a value that text has in it", '$a = 1\nb = "${$a}"\n$a = 2\nc = $a'],
        ["a value that is exported", "$a = 1\n@export { $a }\n$a = 2"],
        ["a value that `ref()` may read", "a = 1\nb = ref(foo())\na = 2"],
        ["a value that a function may look up", "a = 1\nb = foo()\na = 2"],
        ["a value that is spread", "$a = { b = 1 }\n...$a\n$a = {}\nc = $a"],
        ["what does not match a schema", "@schema { a = @type int }\na = 1\na = 'x'"],
        ["a key from a spread", "$a = { b = 1 }\n...$a\nb = 2"],
        ["a change to a part", "a = { b = 1 }\na.b = 2"],
        ["other blocks", "a = { b = 1 }\nc = { b = 2 }"],
        ["other branches", "a = (foo() => { b = 1 } | { b = 2 })"],
        ["a branch that is not taken", "a = (false => { b = 1; b = 2 } | 1)"],
        ["a type", "a = @type { b = 1; b = 2 }\n@schema { c = 1; c = 1 }"],
        ["an array that grows", "a = [1]\na[0] = 2"],
        ["a value that is still being written", "a = 1\na ="],
        ["a block that is not closed", "a = {\n b = 1\n\nb = 2"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(SET, source)).toEqual([]);
    });

    test("is not reported for a key from another file", async () => {
        expect(await report(SET, '...@import "./base.bconf"\nport = 2', BASE)).toEqual([]);
    });
});

describe("a variable that was meant to change another one", () => {
    const source = "$debug = false\nx = { $debug = true }\ny = $debug";

    test("is the only thing that is reported there", async () => {
        expect(await problemsOf(source)).toEqual([
            {
                severity: "warning",
                code: SHADOWED,
                reason: "This `$debug` is a new variable, and the outer one does not change",
                range: { from: 21, to: 27 },
                related: [{ reason: "The one outside of the block", range: { from: 0, to: 6 } }],
                fixes: ["Ignore this lint.shadowed-variable problem"],
            },
        ]);
    });

    test.each([
        ["$n = 1\na = { b = 1; $n = $n }\nc = $n", "$n"],
        ["$n = { x = 1 }\na = { b = 1; $n.x = 2 }\nc = $n", "$n"],
        ["$n = 1\na = { b = 1; $n ?= 2 }\nc = $n", "$n"],
        ["a = { $n = 1; b = { c = $n; $n = 2 } }", "$n"],
    ])("is reported in %j", async (text, marked) => {
        expect(await report(SHADOWED, text)).toEqual([marked]);
    });

    test.each([
        ["one that is used", "$n = 1\na = { $n = 2; b = $n }\nc = $n"],
        ["one that is used from outside", "$n = 1\n$a = { $n = 2 }\nc = [$a.$n, $n]"],
        ["one that comes before", "a = { $n = 2; b = 1 }\n$n = 1\nc = $n"],
        ["one of another block", "a = { $n = 1; b = $n }\nc = { $n = 2; d = 1 }"],
        ["an argument of an unknown function", "$n = 1\na = foo({ $n = 2 })\nb = $n"],
        ["an export", "$n = 1\n@export { $n = 2 }\nb = $n"],
        ["one that only may exist", "a = 1\nb = { $n = 1; c = $n }\nd = { $n = 1; e = $n }"],
        ["a block that is not closed", "$n = 1\na = {\n\n$n = 2\nb = 1"],
    ])("is not reported for %s", async (_name, text) => {
        expect(await report(SHADOWED, text)).toEqual([]);
    });
});

describe("a change after an export", () => {
    test("says where the variable is exported", async () => {
        expect(await problemsOf("$a = 1\n@export { $a }\n$a = 2")).toEqual([
            {
                severity: "warning",
                code: EXPORT,
                reason: "`$a` is already exported without this change",
                range: { from: 22, to: 24 },
                related: [{ reason: "It is exported here", range: { from: 17, to: 19 } }],
                fixes: ["Ignore this lint.changed-export problem"],
            },
        ]);
    });

    test.each([
        ["$a = { b = 1 }\n@export { $a }\n$a.b = 2", ["$a.b"]],
        ["$a = { b = 1 }\n@export { $a }\n$a.c = 2", ["$a.c"]],
        ["$a = 1\n$b = 2\n@export { $a; $b }\n$b = 3\n$a = 4", ["$b", "$a"]],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(EXPORT, source)).toEqual(marked);
    });

    test.each([
        ["a change before it", "$a = 1\n$a = add($a, 1)\n@export { $a }"],
        ["a variable that is exported again", "$a = 1\n@export { $a }\n$a = 2\n@export { $a }"],
        ["another variable", "$a = 1\n$b = 1\n@export { $a }\n$b = add($b, 1)\nc = $b"],
        ["a variable of a block", "$a = 1\n@export { $a }\nb = { $a = 2; c = $a }"],
        ["a value that is exported under a name", "@export { $a = 1 }\n$a = 2\nb = $a"],
        ["a default", "$a = 1\n@export { $a }\n$a ?= 2"],
        ["a change of the type, which has its own rule", "$a = 1\n@export { $a }\n$a = {}"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(EXPORT, source)).toEqual([]);
    });
});

/** Each problem as its message and the title of its first fix. */
async function explain(source: string): Promise<unknown> {
    const { problems } = await analyze(source);
    return problems.map((problem) => [problem.reason, problem.fixes?.[0]?.title]);
}

describe("a variable in text", () => {
    test("says how to insert the value", async () => {
        expect(await explain('$n = 1\na = "hi $n"\nb = $n')).toEqual([
            ["`$n` is text here, not the variable", "Change to ${$n}"],
        ]);
        expect(await explain("$n = 1\na = 'hi ${$n}'\nb = $n")).toEqual([
            ["`$n` is text here, not the variable", "Use double quotes"],
        ]);
    });

    test.each([
        ['$n = 1\na = "$n, $n and ${$n}"', ["$n", "$n"]],
        ['$n = { p = 1 }\na = "http://x:$n.p"\nb = $n', ["$n"]],
        ['$n = 1\na = { b = ["x-$n"] }\nc = $n', ["$n"]],
        ['$n = 1\na = """\n  $n\n"""\nb = $n', ["$n"]],
        ["$n = 1\na = 'x ${ $n } ${$n.b}'\nb = $n", ["${ $n", "${$n"]],
        ['$n = 1\na = lower("$n")\nb = $n', ["$n"]],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(TEXT, source)).toEqual(marked);
    });

    test.each([
        ["a value that is inserted", '$n = 1\na = "${$n}"'],
        ["a name that is not a variable", '$n = 1\na = "$name $5 $"\nb = $n'],
        ["a variable of another block", 'a = { $n = 1; b = $n }\nc = "$n"'],
        ["a variable that is declared later", 'a = "$n"\n$n = 1\nb = $n'],
        ["text that is escaped", '$n = 1\na = "\\${$n} \\$n $$n"\nb = $n'],
        ["a name in single quotes", "$n = 1\na = 'hi $n'\nb = $n"],
        ["the syntax of something else", "$n = 1\na = 'echo ${HOME}'\nb = $n"],
        ["a path", '$n = 1\na = ref("$n")\nb = defined("$n.x")'],
        ["a key", '$n = 1\n"$n" = $n\na."x$n" = 1'],
        ["an argument of an unknown function", '$n = 1\na = sql("id = $n")\n@run "$n"\nb = $n'],
        [
            "a type",
            '$n = 1\na = @type int : { desc = "Like $n" }\n@schema { a ?= @type int : { desc = "$n" } }\n@declare modifier f : { desc = "$n" }\nb = $n',
        ],
        ["a comment", "$n = 1 // $n\nb = $n"],
        ["a file with a syntax error", '$n = 1\na = "$n\nb = $n'],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(TEXT, source)).toEqual([]);
    });
});

describe("a condition that is never true", () => {
    test("says why", async () => {
        expect(await reason(CONDITION, "a = (eq(env('PORT'), 80) => 1 | 2)")).toBe(
            "This is always `false`: `string` never equals `int`",
        );
        expect(await reason(CONDITION, "a = eq([1], [1])")).toBe(
            "This is always `false`: blocks and arrays are never equal",
        );
    });

    test.each([
        ["a = eq(1, '1')", "eq(1, '1')"],
        ["a = eq(env('A', 'b'), true)", "eq(env('A', 'b'), true)"],
        ["$a = {}\nb = eq($a, 'x')", "eq($a, 'x')"],
        ["a = eq(foo(), [])", "eq(foo(), [])"],
        ["$a = (foo() => 1 | null)\nb = eq($a, 'x')", "eq($a, 'x')"],
        ["a = (foo() => 1 | eq(env('A'), 1) => 2 | 3)", "eq(env('A'), 1)"],
        ["a = not(eq(\n  env('A'),\n  1\n))", "eq("],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(CONDITION, source)).toEqual([marked]);
    });

    test.each([
        ["other values of the same type", "$env = 'dev'\na = eq($env, 'prod')"],
        ["both kinds of numbers", "a = eq(1, 1.0)\nb = eq(number(env('A')), 1.5)"],
        ["an unknown value", "a = eq(foo(), 1)"],
        ["null", "$a = null\nb = eq($a, 1)\n$c = 'x'\nd = eq($c, null)"],
        ["a value that may be null", "$a = (foo() => 1 | null)\nb = eq($a, null)"],
        ["one of several types", "$a = (foo() => 1 | 'x')\nb = eq($a, 'x')"],
        ["a branch that is not reached", "a = (false => eq(1, 'x') | 1)"],
        ["the wrong number of arguments", "a = eq(1)"],
        ["an array of arguments", "$a = [1, 1]\nb = eq(...$a)\nc = eq(1, ...$a)"],
        ["a value that is still being written", "a = eq(1, )"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(CONDITION, source)).toEqual([]);
    });
});

describe("a branch that is never reached", () => {
    test.each([
        ["a = (foo() => 1 | 2 | 3)", ["3"]],
        ["a = (1 | foo() => 2 | 3)", ["foo() => 2 | 3"]],
        ["$e = env('E')\na = (eq($e, 'x') => 1 | eq($e, 'x') => 2 | 3)", ["eq($e, 'x') => 2"]],
        ["$e = true\na = ($e => 1 | $e => 2 | $e => 3)", ["$e => 2", "$e => 3"]],
        ["a = (foo() => (1 | 2) | 3)", ["2"]],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(BRANCH, source)).toEqual(marked);
    });

    test("says why", async () => {
        expect(await problemsOf("$e = true\na = ($e => 1 | $e => 2)")).toEqual([
            {
                severity: "warning",
                code: BRANCH,
                reason: "This branch is never used",
                range: { from: 25, to: 32 },
                related: [{ reason: "The same condition", range: { from: 15, to: 17 } }],
                isUnnecessary: true,
                fixes: ["Remove this branch", "Ignore this lint.unreachable-branch problem"],
            },
        ]);
    });

    test.each([
        ["other conditions", "$e = env('E')\na = (eq($e, 'x') => 1 | eq($e, 'y') => 2 | 3)"],
        ["a value that is fixed for now", "$dev = true\na = ($dev => 1 | 2)"],
        ["a branch that is turned off", "a = (false => 1 | false => 2 | 3)"],
        ["a function that can have another result", "a = (foo() => 1 | foo() => 2 | 3)"],
        ["one branch", "a = (1)"],
        ["a union", "a = @type (1 | 2 | 3)\n@schema { b ?= ('x' | 'y') }"],
        ["what a declaration takes", "@declare modifier f : { returns = (1 | 2) }"],
        ["a branch of a branch that is not taken", "a = (false => (1 | 2) | 3)"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(BRANCH, source)).toEqual([]);
    });
});

describe("a resolver without a fallback", () => {
    test.each([
        ["a = (eq(env('A'), '1') => 1)", ["(eq(env('A'), '1') => 1)"]],
        ["$on = true\na = (not($on) => 1 | eq(env('A'), '1') => 2)", expect.any(Array)],
        ["a = (\n  foo() => 1\n  | foo() => 2\n)", ["("]],
        ["a = (foo() => (foo() => 1) | 2)", ["(foo() => 1)"]],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(FALLBACK, source)).toEqual(marked);
    });

    test.each([
        ["one with a fallback", "a = (foo() => 1 | 2)"],
        ["a condition that is true for now", "$dev = true\na = ($dev => 1)"],
        ["one that already fails", "a = (false => 1)"],
        ["a branch that is not taken", "a = (false => (foo() => 1) | 2)"],
        ["a type", "a = @type ('x' | 'y')"],
        ["a file with a syntax error", "a = (foo() => 1)\nb ="],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(FALLBACK, source)).toEqual([]);
    });
});

describe("a statement that does nothing", () => {
    test.each([
        ["$a = 1\n$a = $a\nb = $a", "$a = $a"],
        ["$a = { b = 1 }\n$a.b = $a.b\nb = $a", "$a.b = $a.b"],
        ["a = 1\na = ref('a')", "a = ref('a')"],
        ["a.b = 1\na.b = ref('a.b')", "a.b = ref('a.b')"],
        ["a = 1\n...{}", "...{}"],
        ["a = { ...{}; b = 1 }", "...{}"],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(NOTHING, source)).toEqual([marked]);
        const { problems } = await analyze(source);
        expect(problems).toHaveLength(1);
    });

    test.each([
        ["a variable of another block", "$a = 1\nb = { $a = $a; c = $a }"],
        ["another variable", "$a = 1\n$b = 2\n$b = $a\nc = $b"],
        ["another key", "a = 1\nb = 1\nb = ref('a')"],
        ["a key of the same name", "b = 1\na = { b = 2; b = ref('b') }"],
        ["a new key", "a = { b = 1 }\nb = ref('a.b')"],
        ["a name with a value in it", '$a = "b"\n"${$a}" = 1\nc = $a'],
        ["a default", "$a = 1\n$a ?= $a\nb = $a"],
        ["an empty block that is a value", "a = {}\nb = [{}]\nc = foo({})"],
        ["a spread of a block that is not empty", "a = { ...{ b = 1 } }"],
        ["a block that is still being written", "...{"],
        ["a type", "a = @type { ...{}; b = @type int }"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(NOTHING, source)).toEqual([]);
    });
});

describe("types", () => {
    test.each([
        "$T = @type { a = 1; a = 'x'; b ?= (1 | 2); c = { d = {} } }\ne = $T",
        "@schema { a = @type { b = @type int }; a = @type int }\na = 1",
        "@declare modifier f : { params = [{ name = 'a'; type = @type { x = 1; x = {} } }] }",
        "a = @type int : { min = 1; min = 2; desc = 'x' }",
        "$T = @type { a = @type int; ...{} }\nb = $T",
        "@declare directive d : { returns = @type { $x = @type int; y = $x } }",
        "@schema { $x = @type int; a ?= $x; b ?= { $y = $x; c = $y } }",
    ])("are left alone in %j", async (source) => {
        expect((await analyze(source)).problems).toEqual([]);
    });
});

/** The problems as `code line`. */
async function lines(source: string): Promise<string[]> {
    const { problems } = await analyze(source);
    return problems.map(
        ({ code, range }) => `${code} ${source.slice(0, range.from).split("\n").length}`,
    );
}

describe("a comment that turns off rules", () => {
    const WRONG = "a = 1\n%\na = {}\nb = 1\nb = {}";
    const BOTH = [`${SET} 3`, `${SET} 5`];

    test.each([
        ["// bconf-ignore", [`${SET} 5`]],
        ["//bconf-ignore", [`${SET} 5`]],
        [`// bconf-ignore ${SET}`, [`${SET} 5`]],
        [`// bconf-ignore ${UNUSED}, ${SET}`, [`${SET} 5`]],
        [`// bconf-ignore ${UNUSED} ${SET}: both are needed`, [`${SET} 5`]],
        ["// bconf-ignore: both are needed", [`${SET} 5`]],
        [`// bconf-ignore ${UNUSED}`, BOTH],
        [`// bconf-ignore ${UNUSED} instead of ${SET}`, BOTH],
        ["// bconf-ignored", BOTH],
        ["// use bconf-ignore", BOTH],
        ["// bconf-ignore-file", []],
        [`// bconf-ignore-file ${SET}`, []],
        [`// bconf-ignore-file ${UNUSED}`, BOTH],
    ])("%s", async (comment, left) => {
        expect(await lines(WRONG.replace("%", comment))).toEqual(left);
    });

    test("is for its own line if something else is on it", async () => {
        expect(await lines("a = 1 // bconf-ignore\na = {} // bconf-ignore\nb = 1\nb = {}")).toEqual(
            [`${SET} 4`],
        );
        expect(await lines("a = 1 // bconf-ignore\na = {}")).toEqual([`${SET} 2`]);
    });

    test("can have other comments and empty lines after it", async () => {
        const comments = `// bconf-ignore ${SET}\n\n// Really\n// bconf-ignore ${NOTHING}`;
        expect(await lines(`a = 1\n${comments}\na = {}; ...{}\n...{}`)).toEqual([`${NOTHING} 7`]);
    });

    test("is for all of a string with several lines, but only the first line of a block", async () => {
        const text = '$n = 1\nb = $n\n// bconf-ignore\na = """\n$n\n"""';
        expect(await lines(text)).toEqual([]);
        expect(await lines(`${text}\nc = "$n"`)).toEqual([`${TEXT} 7`]);
        expect(await lines('$n = 1\nb = $n\na = """\n$n\n""" // bconf-ignore')).toEqual([]);
        expect(await lines("// bconf-ignore\na = {\n  b = 1\n  b = 2\n}")).toEqual([`${SET} 4`]);
    });

    test("does not show what the rule would have hidden", async () => {
        const source = `$a = 1\n@export { $a }\n$a = {} // bconf-ignore ${SET}`;
        expect(await lines(source)).toEqual([]);
    });

    test("only turns off lint rules", async () => {
        expect(await lines("// bconf-ignore-file\na = $b // bconf-ignore")).toEqual([
            "eval.undefined-variable 2",
        ]);
    });

    test("does nothing at the end of a file or in a string", async () => {
        expect(await lines("a = 1\na = 2\n// bconf-ignore")).toEqual([`${SET} 2`]);
        expect(await lines("a = 1\nb = '// bconf-ignore-file'\na = 2")).toEqual([`${SET} 3`]);
    });

    test("can be read by other tools", async () => {
        const text = "a = 1 // bconf-ignore my.rule because";
        expect((await analyze(text)).ignoreComments).toEqual([
            {
                range: { from: 6, to: text.length },
                rules: ["my.rule"],
                target: { from: 0, to: text.length },
                isForFile: false,
            },
        ]);
    });
});

/** The problems as `severity code`. */
async function list(workspace: Workspace): Promise<string[]> {
    const { problems } = (await workspace.analyze(APP))!;
    return problems.map(({ severity, code }) => `${severity} ${code}`);
}

describe("the options", () => {
    const source = `$u = 1
a = { $b = 1; c = $b }
d = { $e = 1 }
@declare modifier f : { deprecated = true }
f = f()
g = 1
g = 2
$v = 1
h = { i = "$v"; $v = 2 }
@export { $v }
$v = 3
j = (eq(1, "x") => 1 | 2 | 3)
m = (eq(env("K"), "1") => { l = 1 } | {})
n = ref("m.l")
k = (eq(env("A"), "1") => 1)
...{}`;
    const open = (lint?: LintOptions): Workspace => {
        const workspace = new Workspace(createHost({}), { lint });
        workspace.open(APP, source);
        return workspace;
    };
    test("have a default for each rule", async () => {
        expect((await list(open())).toSorted()).toEqual(
            [
                "warning lint.unused-variable",
                "warning lint.unused-variable",
                ...Object.entries(LINT_RULES)
                    .filter(([code]) => code !== UNUSED)
                    .map(([code, { severity }]) => `${severity} ${code}`),
            ].toSorted(),
        );
    });

    test.each(Object.keys(LINT_RULES) as LintCode[])("turn off %s", async (code) => {
        const all = await list(open());
        const others = await list(open({ [code]: "off" }));
        expect(all.join()).toContain(code);
        expect(others.join()).not.toContain(code);
        // Some rules hide what another one would say about the same text.
        const hidden = LINT_RULES[code].replaces ?? [];
        expect(others.filter((line) => !hidden.some((other) => line.endsWith(other)))).toEqual(
            all.filter((line) => ![code, ...hidden].some((other) => line.endsWith(other))),
        );
    });

    test("have a level for all rules that are not listed", async () => {
        expect(await list(open({ all: "off" }))).toEqual([]);
        expect(await list(open({ all: "off", [SET]: "error" }))).toEqual([`error ${SET}`]);
        const found = await list(open({ all: "info", [SET]: "off" }));
        expect(new Set(found.map((line) => line.split(" ")[0]))).toEqual(new Set(["info"]));
        expect(found.join()).not.toContain(SET);
    });

    test("change what a rule reports its problems as", async () => {
        const found = await list(open({ [SET]: "error" }));
        expect(found).toContain(`error ${SET}`);
        expect(found).not.toContain(`warning ${SET}`);
    });

    test("can be changed later, which leaves an older analysis as it is", async () => {
        const workspace = open();
        const before = (await workspace.analyze(APP))!;
        expect(workspace.setLint({ [SET]: "off" })).toEqual([APP]);
        expect((await list(workspace)).join()).not.toContain(SET);
        expect(listProblems(before).join()).toContain(SET);
    });
});

describe("what the rules use", () => {
    test("an occurrence has the value before its statement", async () => {
        const { occurrences } = await analyze("a.b = 1\na.b = 2\nc = ref('a.b')");
        expect(occurrences.map(({ before }) => [before.exists, before.value])).toMatchObject([
            ["no", { kind: "unknown" }],
            ["no", { kind: "unknown" }],
            ["yes", { kind: "block" }],
            ["yes", { kind: "int", value: 1 }],
            ["no", { kind: "unknown" }],
            ["yes", { kind: "block" }],
            ["yes", { kind: "int", value: 2 }],
        ]);
    });

    test("the parts of paths in a range", async () => {
        const text = "a.b = 1\nc = { d = 2 }\ne = 3";
        const analysis = await analyze(text);
        const from = text.indexOf("c");
        const names = (range: { from: number; to: number }): string[] =>
            analysis.occurrencesIn(range).map((o) => text.slice(o.range.from, o.range.to));
        expect(names({ from, to: text.indexOf("e") })).toEqual(["c", "d"]);
        expect(names({ from: 0, to: text.length })).toEqual(["a", "b", "c", "d", "e"]);
        expect(names({ from: 3, to: 3 })).toEqual([]);
    });

    test("assignments and blocks", async () => {
        const text = 'a = { b = 1 }\na.c = 2\na.b ?= 3\n"${foo()}" = 4\n@type { d = 5 }';
        const { assignments, blocks } = await analyze(text);
        const targets = assignments.map(({ isSkipped, target }) => [
            target && text.slice(target.range.from, target.range.to),
            isSkipped,
        ]);
        expect(targets).toEqual([
            ["b", "no"],
            ["a", "no"],
            ["c", "no"],
            ["b", "yes"],
            [undefined, "no"],
        ]);
        expect(blocks).toMatchObject([
            { path: [{ type: "key", name: "a" }], isReached: "yes", isExposed: false },
        ]);
        expect(blocks[0]?.value.keys()).toEqual(["b", "c"]);
    });
});
