import { describe, expect, test } from "vitest";
import { Syntax } from "./syntax.ts";
import type { Problem } from "./types.ts";

const findSyntaxProblems = (source: string): readonly Problem[] => new Syntax(source).problems;

/** The problems, with the text that each one marks. */
function find(source: string): { reason: string; text: string }[] {
    return findSyntaxProblems(source).map(({ reason, range }) => ({
        reason,
        text: source.slice(range.from, range.to),
    }));
}

describe("syntax problems", () => {
    test("finds nothing in a valid document", () => {
        expect(find('$port = 8080\nserver = { port = $port; name = "a-${$port}" } // ok')).toEqual(
            [],
        );
        expect(find("")).toEqual([]);
    });

    test("finds every problem, in source order", () => {
        expect(find("a = ]\nb = 1\nc = = 2")).toEqual([
            { reason: "Expected a value but found `]`", text: "]" },
            { reason: "Expected a value but found `=`", text: "=" },
        ]);
    });

    test("puts lexer and parser problems in one order", () => {
        const offsets = findSyntaxProblems('a = ]\nb = "\\q"\nc = ]').map(
            ({ range }) => range.from,
        );
        expect(offsets).toHaveLength(3);
        expect(offsets).toEqual(offsets.toSorted((left, right) => left - right));
    });

    test("does not mark a line break or the end of the source", () => {
        expect(findSyntaxProblems("a = \nb = 1").map(({ range }) => range)).toEqual([
            { from: 4, to: 4 },
        ]);
        expect(findSyntaxProblems("a = ").map(({ range }) => range)).toEqual([{ from: 4, to: 4 }]);
    });

    test("counts offsets in UTF-16 code units", () => {
        expect(findSyntaxProblems('a = "😀" ]').map(({ range }) => range)).toEqual([
            { from: 9, to: 10 },
        ]);
    });

    test("says which bracket is not closed", () => {
        const source = "a = {\n    b = 1\n";
        const [problem] = findSyntaxProblems(source);
        expect(problem?.code).toBe("syntax.unclosed");
        expect(problem?.related.map(({ range }) => source.slice(range.from, range.to))).toEqual([
            "{",
        ]);
    });
});

describe("a string that is not closed in its line", () => {
    const MISSING = "Expected a closing quote before the end of the line";
    const SEVERAL_LINES = "This string has several lines, but only one quote on each side";

    test.each([
        ['a = "x\nb = "y"\nc = "z"', '"x'],
        ['a = "x\r\nb = "y"', '"x'],
        ["a = 'x\nb = 'y'", "'x"],
        ['"a = 1\nb = "y"', '"a = 1'],
        ['a = env("HOST)\nb = "y"', '"HOST'],
        ['a = { b = "x }\nc = "y"', '"x'],
        ['a = ["x]\nb = "y"', '"x'],
        ['a = "x ${$b}\nc = "y"', '"x ${$b}'],
        ['a = "x)\nb = "y"', '"x)'],
    ])("is one problem: %j", (source, text) => {
        expect(find(source)).toEqual([{ reason: MISSING, text }]);
    });

    test("is a problem for each one", () => {
        expect(find('a = "x\nb = "y\nc = 1')).toEqual([
            { reason: MISSING, text: '"x' },
            { reason: MISSING, text: '"y' },
        ]);
    });

    test("says how to write several lines", () => {
        const fixes = findSyntaxProblems('a = "x\ny\nz"\nb = 1').map((problem) => problem.fixes);
        expect(fixes).toEqual([
            [
                {
                    title: "Use three quotes",
                    edits: [
                        { range: { from: 4, to: 5 }, text: '"""' },
                        { range: { from: 10, to: 11 }, text: '"""' },
                    ],
                },
            ],
        ]);
        expect(find('a = "x\ny\nz"\nb = 1')).toEqual([{ reason: SEVERAL_LINES, text: '"x' }]);
        expect(find("a = 'x\ny'")).toEqual([{ reason: SEVERAL_LINES, text: "'x" }]);
    });

    test("is still reported if there are very many", () => {
        expect(find('a = "x\n'.repeat(101)).length).toBeGreaterThan(0);
    });

    test("does not hide other problems, which stay in order", () => {
        expect(find('a = ]\nb = "x\nc = ]').map(({ text }) => text)).toEqual(["]", '"x', "]"]);
    });
});

test.each([
    ["# a: 1, b\nb = 1", ["#"]],
    ["a: 1\nb: 2", [":", ":"]],
    ["a = [1 2]\nb = = 1", ["2", "="]],
])("reports one problem for a line with an unexpected character: %j", (source, expected) => {
    const found = findSyntaxProblems(source);
    expect(found.map(({ range }) => source.slice(range.from, range.to))).toEqual(expected);
});
