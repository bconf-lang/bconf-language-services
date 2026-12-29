import { describe, expect, test } from "vitest";
import { LINT_RULES, Workspace, type LintCode, type LintOptions } from "bconf-lsp/service";
import { APP, analyze, createHost, listProblems } from "../../test/helpers.ts";

type Files = Record<string, string>;

const UNUSED = "lint.unused-variable";
const TYPE = "lint.type-change";
const EMPTY = "lint.variables-only";
const DEFAULT = "lint.unused-default";

const BASE = { "base.bconf": 'port = 80\nname = "a"\nserver.host = "h"\nserver.port = 1' };

/** The text that a rule marks in a document. */
async function report(code: LintCode, source: string, files?: Files): Promise<string[]> {
    const { problems } = await analyze(source, files);
    return problems
        .filter((problem) => problem.code === code)
        .map(({ range }) => source.slice(range.from, range.to));
}

/** What a rule says about a document that it reports one thing in. */
async function reason(code: LintCode, source: string): Promise<string | undefined> {
    const { problems } = await analyze(source);
    return problems.find((problem) => problem.code === code)?.reason;
}

describe("unused variables", () => {
    test("are hints at their declaration", async () => {
        expect(await report(UNUSED, "$a = 1\n$a = 2")).toEqual(["$a"]);
    });

    test("are found in a block next to one that uses the same name", async () => {
        expect(await report(UNUSED, "a = { $v = 1 }\nb = { $v = 2; c = $v }")).toEqual(["$v"]);
    });

    test("are found if a variable is only read by itself", async () => {
        expect(await report(UNUSED, "$a = 1\nb = { $a = 2 }\nc = $a")).toEqual(["$a"]);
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

    test("is reported for a variable that is only written to", async () => {
        expect(await report(UNUSED, "$a = {}\n$a.b = 1")).toEqual(["$a"]);
    });
});

describe("a change of the type", () => {
    test("says what the type was and where the key is set first", async () => {
        const { problems } = await analyze("port = 80\nport = { http = 80 }");
        expect(problems).toEqual([
            {
                severity: "warning",
                code: TYPE,
                reason: "`port` was an int, and this replaces it with a block. Use another name if both are needed",
                range: { from: 10, to: 14 },
                related: [{ reason: "It is set here first", range: { from: 0, to: 4 } }],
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
        ["$b = { c = 1 }\na = { ...$b; c = {} }", "c"],
        ["a = foo({ b = 1; b = {} })", "b"],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(TYPE, source)).toEqual([marked]);
    });

    test("is reported for a key from another file", async () => {
        const source = '...@import "./base.bconf"\nport = { http = 80 }\nserver.host = 1';
        expect(await report(TYPE, source, BASE)).toEqual(["port", "server.host"]);
        const { problems } = await analyze(source, BASE);
        expect(problems.flatMap(({ related }) => related)).toEqual([]);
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
        ["a value that is made from the one before", "$a = 'b,c'\n$a = split($a, ',')\nd = $a"],
        ["a key that is made from itself", 'a = 80\na = { http = ref("a") }'],
        ["items of an array", "a = [1]\na[0] = 'x'"],
        ["a branch that is not taken", "a = (false => { b = 1; b = {} } | 1)"],
        ["a branch that may not be taken", "a = (foo() => { b = 1; b = {} } | 1)"],
        ["a type", "a = @type { b = 1; b = {} }\n@declare modifier foo { b = 1; b = {} }"],
        ["a default", "a = 1\na ?= {}"],
        ["a name that is still being written", "port = 80\nport"],
        ["a value that is still being written", "port = 80\nport = {"],
        ["a block that is not closed", "a = {\n port = 80\n\nport = {}"],
        ["the same key of another block", "a = { b = 1 }\nc = { b = {} }\nb = 'x'"],
        ["a variable of another block", "$a = 1\nb = { $a = {}; c = $a }\nd = $a"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(TYPE, source)).toEqual([]);
    });

    test("is not reported if the import is not loaded", async () => {
        const source = '...@import "https://example.com/a.bconf"\nport = {}';
        expect(await report(TYPE, source)).toEqual([]);
    });
});

describe("a block with only variables", () => {
    test("is reported at its first line", async () => {
        const source = "a = {\n    $b = 1\n    $c = $b\n}";
        expect(await report(EMPTY, source)).toEqual(["{"]);
        expect(await reason(EMPTY, source)).toBe(
            "This block only has variables, so its value is an empty block",
        );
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
        const { problems } = await analyze("port = 80\nport ?= 8080");
        expect(problems).toEqual([
            {
                severity: "hint",
                code: DEFAULT,
                reason: "`port` is always set already, so this default is never used",
                range: { from: 10, to: 22 },
                related: [{ reason: "It is set here first", range: { from: 0, to: 4 } }],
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
        expect(await report(DEFAULT, source)).toEqual([marked]);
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
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(DEFAULT, source)).toEqual([]);
    });

    test.each([
        '...@import "./base.bconf"\nport ?= 2',
        '$b = @import "./base.bconf"\na = { ...$b; port ?= 2 }\nb = $b.server\nb.host ?= "x"',
        '...@import "./base.bconf"\nserver.host ?= "x"',
        '...@import "https://example.com/a.bconf"\nport ?= 2',
    ])("is not reported for a key from another file in %j", async (source) => {
        expect(await report(DEFAULT, source, BASE)).toEqual([]);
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
a = 1
a ?= 2
d = { $e = 1 }
@declare modifier f : { deprecated = true }
f = f()`;
    const open = (lint?: LintOptions): Workspace => {
        const workspace = new Workspace(createHost({}), { lint });
        workspace.open(APP, source);
        return workspace;
    };
    test("have a default for each rule", async () => {
        expect((await list(open())).toSorted()).toEqual(
            [
                "hint lint.unused-variable",
                "hint lint.unused-variable",
                ...Object.entries(LINT_RULES)
                    .filter(([code]) => code !== UNUSED)
                    .map(([code, { severity }]) => `${severity} ${code}`),
            ].toSorted(),
        );
    });

    test.each(Object.keys(LINT_RULES) as LintCode[])("turn off %s", async (code) => {
        const all = await list(open());
        const others = await list(open({ [code]: "off" }));
        expect(others).toEqual(all.filter((line) => !line.endsWith(code)));
        expect(others.length).toBeLessThan(all.length);
    });

    test("change what a rule reports its problems as", async () => {
        const found = await list(open({ [TYPE]: "error" }));
        expect(found).toContain(`error ${TYPE}`);
        expect(found).not.toContain(`warning ${TYPE}`);
    });

    test("can be changed later, which leaves an older analysis as it is", async () => {
        const workspace = open();
        const before = (await workspace.analyze(APP))!;
        expect(workspace.setLint({ [TYPE]: "off" })).toEqual([APP]);
        expect((await list(workspace)).join()).not.toContain(TYPE);
        expect(listProblems(before).join()).toContain(TYPE);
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
