import { describe, expect, test } from "vitest";
import { FILES, check, problemsOf, report } from "../../test/helpers.ts";

const SET = "lint.already-set";

/**
 * Like `report()`, in a document that can read any path, so that no value is certainly unused and
 * only a change of the type is reported.
 */
async function reportChange(source: string, files?: Record<string, string>): Promise<string[]> {
    return report(SET, `${source}\nunknown = ref(env('R'))`, files);
}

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
        expect(await reportChange(source, FILES)).toEqual([]);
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
        expect(await report(SET, source, FILES)).toEqual([]);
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
        expect(await report(SET, '...@import "./base.bconf"\nport = 2', FILES)).toEqual([]);
    });
});

describe("a statement that gives a key the value that it has", () => {
    test("says that it has it", async () => {
        expect(await problemsOf("$a = 1\n$a = $a\nb = $a")).toEqual([
            {
                severity: "warning",
                code: SET,
                reason: "`$a` already has this value",
                range: { from: 7, to: 14 },
                related: [],
                isUnnecessary: true,
                fixes: ["Remove this statement", "Ignore this lint.already-set problem"],
            },
        ]);
    });

    test.each([
        ["$a = { b = 1 }\n$a.b = $a.b\nb = $a", "$a.b = $a.b"],
        ["a = 1\na = ref('a')", "a = ref('a')"],
        ["a.b = 1\na.b = ref('a.b')", "a.b = ref('a.b')"],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(SET, source)).toEqual([marked]);
        const problems = await check(source);
        expect(problems).toHaveLength(1);
    });

    test.each([
        ["a variable of another block", "$a = 1\nb = { $a = $a; c = $a }"],
        ["another variable", "$a = 1\n$b = 2\nd = $b\n$b = $a\nc = $b"],
        ["another key", "a = 1\nb = ref('a')"],
        ["a key of the same name", "b = 1\na = { b = ref('b') }"],
        ["a new key", "a = { b = 1 }\nb = ref('a.b')"],
        ["a name with a value in it", '$a = "b"\n"${$a}" = 1\nc = $a'],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(SET, source)).toEqual([]);
    });
});
