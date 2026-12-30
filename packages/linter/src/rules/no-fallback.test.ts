import { describe, expect, test } from "vitest";
import { report } from "../../test/helpers.ts";

const FALLBACK = "lint.no-fallback";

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
