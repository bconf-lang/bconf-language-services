import { describe, expect, test } from "vitest";
import { problemsOf, report } from "../../test/helpers.ts";

const BRANCH = "lint.unreachable-branch";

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
