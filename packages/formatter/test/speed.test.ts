import { describe, expect, test } from "vitest";
import { format } from "@bconf/formatter";

const repeat = (count: number, text: string): string => text.repeat(count);

// Each of these takes far less than a second. The limit is only high enough for slow machines.
describe("is fast for", () => {
    test.each([
        ["many statements", repeat(20_000, "a={b=1;c=[ 1,2 ]} // d\n")],
        ["one long array", `a = [${repeat(50_000, "1,")}]`],
        ["one long resolver", `a = (${repeat(20_000, "$p=>1|")}2)`],
        ["many semicolons", repeat(100_000, ";")],
        ["many spaces before comments", repeat(1000, `a = 1${repeat(1000, " ")}// b\n`)],
        ["deep brackets", repeat(200, `a = ${repeat(100, "[")}${repeat(100, "]")}\n`)],
    ])("%s", { timeout: 5000 }, (_name, source) => {
        expect(format(source, { alignComments: true, splitArrayItems: "always" })).toBeDefined();
    });
});
