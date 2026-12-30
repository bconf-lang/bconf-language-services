import { describe, expect, test } from "vitest";
import { FILES, problemsOf, reason, report } from "../../test/helpers.ts";

const UNUSED = "lint.unused-variable";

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
        expect(await report(UNUSED, '$x = @import "./base.bconf"', FILES)).toEqual(["$x"]);
    });

    test("is reported for a variable that is only written to", async () => {
        expect(await report(UNUSED, "$a = {}\n$a.b = 1")).toEqual(["$a"]);
    });
});

describe("a variable that was meant to change another one", () => {
    const source = "$debug = false\nx = { $debug = true }\ny = $debug";

    test("is the only thing that is reported there", async () => {
        expect(await problemsOf(source)).toEqual([
            {
                severity: "warning",
                code: UNUSED,
                reason: "`$debug` is never used, and does not change the outer one",
                range: { from: 21, to: 27 },
                related: [{ reason: "The one outside of the block", range: { from: 0, to: 6 } }],
                isUnnecessary: true,
                fixes: ["Remove $debug", "Ignore this lint.unused-variable problem"],
            },
        ]);
    });

    test.each([
        ["$n = 1\na = { b = 1; $n = $n }\nc = $n", "$n"],
        ["$n = { x = 1 }\na = { b = 1; $n.x = 2 }\nc = $n", "$n"],
        ["$n = 1\na = { b = 1; $n ?= 2 }\nc = $n", "$n"],
        ["a = { $n = 1; b = { c = $n; $n = 2 } }", "$n"],
    ])("is reported in %j", async (text, marked) => {
        expect(await report(UNUSED, text)).toEqual([marked]);
        expect(await reason(UNUSED, text)).toContain("does not change the outer one");
    });

    test.each([
        ["one that comes before", "a = { $n = 2; b = 1 }\n$n = 1\nc = $n"],
        ["one of another block", "a = { $n = 1; b = $n }\nc = { $n = 2; d = 1 }"],
        ["a block that is not closed", "$n = 1\na = {\n\n$n = 2\nb = 1"],
    ])("does not say so about %s", async (_name, text) => {
        expect(await reason(UNUSED, text)).toBe("`$n` is never used");
    });
});
