import { describe, expect, test } from "vitest";
import { problemsOf, report } from "../../test/helpers.ts";

const UNKNOWN = "lint.unknown-function";

describe("unknown modifiers and directives", () => {
    test("say what was probably meant", async () => {
        expect(await problemsOf("a = lowr('x')\n@fooo")).toEqual([
            {
                severity: "warning",
                code: UNKNOWN,
                reason: "Unknown modifier `lowr`",
                advice: "Did you mean `lower`?",
                range: { from: 4, to: 8 },
                related: [],
                fixes: ["Change to lower", "Declare lowr", `Ignore this ${UNKNOWN} problem`],
            },
            {
                severity: "warning",
                code: UNKNOWN,
                reason: "Unknown directive `@fooo`",
                range: { from: 14, to: 19 },
                related: [],
                fixes: ["Declare @fooo", `Ignore this ${UNKNOWN} problem`],
            },
        ]);
    });

    test.each([
        ["a = foo(1)\nb = @bar x", ["foo", "@bar"]],
        ["@declare directive foo\na = foo()", ["foo"]],
        ["$a = (false => @declare modifier foo | 1)\nb = $a\nc = foo()", ["foo"]],
    ])("are reported in %j", async (source, marked) => {
        expect(await report(UNKNOWN, source)).toEqual(marked);
    });

    test.each([
        ["a branch that is not taken", "a = (false => foo() | false => @bar | 1)"],
        ["a default that is not used", "a = 1\na ?= foo()"],
        [
            "what is declared",
            "a = foo()\n@bar\nb = { @declare modifier foo\n@declare directive bar }",
        ],
        ["what an imported file declares", '$x = @import "./x.bconf"\na = foo()\n@bar'],
        ["what a file that is not known may declare", '$x = @import "https://a.b/c"\na = foo()'],
    ])("are not reported for %s", async (_name, source) => {
        const files = {
            "x.bconf": '...@import "./y.bconf"',
            "y.bconf": "@declare modifier foo\n@declare directive bar",
        };
        expect(await report(UNKNOWN, source, files)).toEqual([]);
    });
});
