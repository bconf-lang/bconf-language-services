import { describe, expect, test } from "vitest";
import { findSyntaxProblems } from "@bconf/language-service";

/** The problems, with the text that each one marks. */
function find(source: string): { reason: string; text: string }[] {
    return findSyntaxProblems(source).map(({ reason, range }) => ({
        reason,
        text: source.slice(range.from, range.to),
    }));
}

describe("findSyntaxProblems", () => {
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
