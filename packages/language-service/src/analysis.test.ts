import { describe, expect, test } from "vitest";
import { analyze } from "../test/helpers.ts";

describe("what a tool can ask about statements", () => {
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
