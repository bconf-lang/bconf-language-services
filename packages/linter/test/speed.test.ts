import { describe, expect, test } from "vitest";
import { check } from "./helpers.ts";

const repeat = (count: number, write: (index: number) => string): string =>
    Array.from({ length: count }, (_, index) => write(index)).join("\n");

// Each of these takes far less than a second. The limit is only high enough for slow machines.
describe("is fast for", () => {
    test.each([
        ["a key that is set again and again", repeat(5000, () => "a = 1")],
        [
            "a variable that every block sets",
            `$a = 1\n${repeat(5000, (i) => `b${i} = { $a = 1 }`)}`,
        ],
        ["branches with the same condition", `$c = env("C")\na = (${"$c => 1 | ".repeat(5000)}2)`],
        ["text full of names", `$n = 1\na = "${"$n ".repeat(20_000)}"`],
        ["calls of one unknown function", repeat(5000, () => "@foo")],
        ["calls of many unknown functions", repeat(5000, (i) => `a${i} = foo${i}()`)],
        ["many comments", `${"// bconf-ignore lint.x\n".repeat(20_000)}$a = 1`],
    ])("%s", { timeout: 5000 }, async (_name, source) => {
        expect((await check(source)).length).toBeGreaterThan(0);
    });
});
