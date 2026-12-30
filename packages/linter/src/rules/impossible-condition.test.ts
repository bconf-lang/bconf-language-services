import { describe, expect, test } from "vitest";
import { reason, report } from "../../test/helpers.ts";

const CONDITION = "lint.impossible-condition";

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
