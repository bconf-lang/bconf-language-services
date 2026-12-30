// Applies the fixes of every rule, because all of them have to leave a valid document.

import { describe, expect, test } from "vitest";
import type { Problem } from "@bconf/language-service";
import { lint, type LintProblem } from "@bconf/linter";
import { applyFix } from "../../language-service/test/compare.ts";
import { analyze } from "../../language-service/test/helpers.ts";

const FILES = {
    "base.bconf": "$port = 1\nserver.host = 'h'\n@export { $port }",
};

const UNKNOWN = "eq(env('A'), '1')";

/** What the linter finds, and what is wrong. */
async function find(source: string): Promise<(Problem | LintProblem)[]> {
    const analysis = await analyze(source, FILES);
    return [...analysis.problems, ...lint(analysis)];
}

async function apply(source: string, title: string, isProvided = true): Promise<string> {
    return applyFix({ source, title, files: FILES, find, isProvided });
}

describe("a fix that removes a statement", () => {
    test.each([
        ["Remove $a", "$a = 1\nb = 2", "b = 2"],
        ["Remove $a", "b = 2\n$a = 1", "b = 2"],
        ["Remove $a", "b = 2\r\n$a = 1\r\nc = 3", "b = 2\r\nc = 3"],
        ["Remove $a", "$a = 1; b = 2", "b = 2"],
        ["Remove $a", "b = 2; $a = 1", "b = 2"],
        ["Remove $a", "x = { $a = 1; y = 2 }", "x = { y = 2 }"],
        ["Remove $a", "x = { y = 2; $a = 1 }", "x = { y = 2 }"],
        ["Remove $a", "$a = 1 // why\nb = 2", "// why\nb = 2"],
        ["Remove $a", "$a = {\n    b = 1\n}\nc = 2", "c = 2"],
        ["Remove $a", "$a = {}\n$a.b = 1\nc = 2", "c = 2"],
        ["Remove this default", "a = 1\na ?= 2", "a = 1"],
        ["Remove this default", "x = { a = 1; a ?= 2 }", "x = { a = 1 }"],
        ["Remove the first value", "a = 1\na = 2", "a = 2"],
        ["Remove the first value", "x = {\n    a = 1\n    a = 'b'\n}", "x = {\n    a = 'b'\n}"],
        ["Remove this statement", "$a = 1\n$a = $a\nb = $a", "$a = 1\nb = $a"],
    ])("%s in %j", async (title, source, expected) => {
        expect(await apply(source, title)).toBe(expected);
    });

    test.each([
        ["a variable whose value calls a function", "$a = foo()\nb = 1"],
        ["a variable whose value imports a file", "$a = @import './base.bconf'\nb = 1"],
        ["a value that is written to before the next one", "a = []\na[0] = 1\na = 2"],
        ["a first value that calls a function", "$a = foo()\n$a = 2\nb = $a"],
        ["a value that was used", "a = 1\nb = ref('a')\na = 'x'"],
    ])("is not offered for %s", async (_name, source) => {
        const titles = (await find(source)).flatMap(
            ({ fixes }) => fixes?.map(({ title }) => title) ?? [],
        );
        expect(titles.filter((title) => title.startsWith("Remove"))).toEqual([]);
    });
});

describe("a fix for a branch or a resolver", () => {
    test.each([
        [
            "Remove this branch",
            `a = (${UNKNOWN} => 1 | ${UNKNOWN} => 2 | 3)`,
            `a = (${UNKNOWN} => 1 | 3)`,
        ],
        ["Remove this branch", `a = (${UNKNOWN} => 1 | 2 | 3)`, `a = (${UNKNOWN} => 1 | 2)`],
        ["Remove these branches", "a = (1 | 2 | 3)", "a = (1)"],
        [
            "Remove this branch",
            `a = (\n    ${UNKNOWN} => 1 // one\n    | ${UNKNOWN} => 2\n    | 3\n)`,
            `a = (\n    ${UNKNOWN} => 1 // one\n    | 3\n)`,
        ],
        ["Add a fallback", `a = (${UNKNOWN} => 1)`, `a = (${UNKNOWN} => 1 | null)`],
        ["Add a fallback", `a = (\n    ${UNKNOWN} => 1\n)`, `a = (\n    ${UNKNOWN} => 1 | null\n)`],
    ])("%s in %j", async (title, source, expected) => {
        expect(await apply(source, title)).toBe(expected);
    });

    test.each([
        `@schema { a = @type int }\na = (${UNKNOWN} => 1)`,
        `a = int((${UNKNOWN} => '1'))`,
        `a = { ...(${UNKNOWN} => {}) }`,
        `a = ((${UNKNOWN} => true) => 1 | 2)`,
    ])("that would add null is not offered for %j", async (source) => {
        const titles = (await find(source)).flatMap(
            ({ fixes }) => fixes?.map(({ title }) => title) ?? [],
        );
        expect(titles).toContain("Ignore this lint.no-fallback problem");
        expect(titles).not.toContain("Add a fallback");
    });
});

describe("a fix for a variable in text", () => {
    test.each([
        ["Change to ${$u}", "$u = 'a'\nb = \"hi $u!\"", "$u = 'a'\nb = \"hi ${$u}!\""],
        ["Use double quotes", "$u = 'a'\nb = 'hi ${$u}'", "$u = 'a'\nb = \"hi ${$u}\""],
        ["Use double quotes", "$u = 1\nb = '''\n${$u}\n'''", '$u = 1\nb = """\n${$u}\n"""'],
    ])("%s in %j", async (title, source, expected) => {
        // The variable is only unused until then.
        expect(await apply(source, title)).toBe(expected);
    });

    test.each([
        '$u = [1]\nb = "hi $u"\nc = $u',
        "$u = 'a'\nb = 'say \"${$u}\"'\nc = $u",
        "$u = 'a'\nb = '${$u} ${HOME}'\nc = $u",
    ])("is not offered for %j", async (source) => {
        const problems = await find(source);
        expect(problems.flatMap(({ fixes }) => fixes?.map(({ title }) => title))).toEqual([
            "Ignore this lint.variable-in-text problem",
        ]);
    });
});

describe("a fix for a function that is not known", () => {
    test.each([
        ["Change to lower", 'a = lowr("X")', 'a = lower("X")'],
        ["Change to @import", 'a = @imprt "./base.bconf"', 'a = @import "./base.bconf"'],
    ])("%s in %j", async (title, source, expected) => {
        expect(await apply(source, title)).toBe(expected);
    });
});

describe("a fix that declares a function", () => {
    test.each([
        ["Declare foo", "a = foo()", "@declare modifier foo\na = foo()"],
        ["Declare foo", "a = foo(1)", "@declare modifier foo : {} : any\na = foo(1)"],
        [
            "Declare foo",
            "a = foo()\nb = foo(1, 'x')",
            "@declare modifier foo : {} : any\na = foo()\nb = foo(1, 'x')",
        ],
        ["Declare @bar", "@bar", "@declare directive bar : { returns = @type void }\n@bar"],
        [
            "Declare @bar",
            "@bar 1",
            "@declare directive bar : { returns = @type void } : any\n@bar 1",
        ],
        [
            "Declare @bar",
            "@bar now 1",
            "@declare directive bar : { returns = @type void } : (@type word | @type any)\n@bar now 1",
        ],
        ["Declare @bar", "a = @bar", "@declare directive bar\na = @bar"],
        [
            "Declare @bar",
            "@bar\na = @bar",
            "@declare directive bar : { discardable = true }\n@bar\na = @bar",
        ],
        [
            "Declare foo",
            "@bconf { version = '0.7' }\na = foo(1)",
            "@bconf { version = '0.7' }\n@declare modifier foo : {} : any\na = foo(1)",
        ],
    ])("%s in %j", async (title, source, expected) => {
        expect(await apply(source, title, false)).toBe(expected);
    });
});

describe("a fix that ignores a rule", () => {
    test.each([
        ["lint.unused-variable", "$a = 1", "// bconf-ignore lint.unused-variable\n$a = 1"],
        [
            "lint.already-set",
            "x = {\n    a = 1\n    a ?= 2\n}",
            "x = {\n    a = 1\n    // bconf-ignore lint.already-set\n    a ?= 2\n}",
        ],
        [
            "lint.already-set",
            "a = 1\r\na ?= 2",
            "a = 1\r\n// bconf-ignore lint.already-set\r\na ?= 2",
        ],
        [
            "lint.no-fallback",
            `a = [\n    (${UNKNOWN} => 1)\n]`,
            `a = [\n    // bconf-ignore lint.no-fallback\n    (${UNKNOWN} => 1)\n]`,
        ],
    ])("%s in %j", async (code, source, expected) => {
        expect(await apply(source, `Ignore this ${code} problem`)).toBe(expected);
    });

    test("is not offered where there is no place for a comment", async () => {
        const source = '$n = 1\nb = $n\na = """\n$n\n"""';
        const problems = await find(source);
        expect(problems.map(({ code }) => code)).toEqual(["lint.variable-in-text"]);
        expect(problems[0]?.fixes?.map(({ title }) => title)).toEqual(["Change to ${$n}"]);
    });

    test("is only offered for as many problems as other fixes are", async () => {
        const source = Array.from({ length: 101 }, (_, index) => `$v${index} = 1`).join("\n");
        const problems = await find(source);
        expect(problems.filter(({ fixes }) => fixes !== undefined)).toHaveLength(100);
    });
});
