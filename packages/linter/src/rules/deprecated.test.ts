import { expect, test } from "vitest";
import { check } from "../../test/helpers.ts";

test("says why something should no longer be used", async () => {
    const source = `@declare modifier old : { deprecated; desc = "Use \`new()\`." }
@schema { a ?= @type int : { deprecated }; b ?= (1 | @type literal : { value = 2; deprecated }) }
a = old()
b = 1`;
    const problems = (await check(source)).filter(({ code }) => code === "lint.deprecated");
    expect(problems).toMatchObject([
        { severity: "warning", reason: "`a` is deprecated", isDeprecated: true },
        { reason: "`old()` is deprecated: Use `new()`" },
    ]);
});
