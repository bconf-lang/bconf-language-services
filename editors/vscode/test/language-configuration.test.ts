import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const { indentationRules, wordPattern } = JSON.parse(
    readFileSync(new URL("../language-configuration.json", import.meta.url), "utf8"),
) as {
    indentationRules: { increaseIndentPattern: string; decreaseIndentPattern: string };
    wordPattern: string;
};

describe("indentation", () => {
    const increases = new RegExp(indentationRules.increaseIndentPattern);
    const decreases = new RegExp(indentationRules.decreaseIndentPattern);

    test.each(["server = {", "hosts = [ // all of them", "port = (", "x = max("])(
        "indents after %j",
        (line) => {
            expect(increases.test(line)).toBe(true);
        },
    );

    test.each(["// open = {", "server = {}", 'text = "{" // ok', "url = @fetch https://a.b"])(
        "keeps the indentation after %j",
        (line) => {
            expect(increases.test(line)).toBe(false);
        },
    );

    test.each(["}", "    ]", "  ),"])("outdents %j", (line) => {
        expect(decreases.test(line)).toBe(true);
    });
});

test("words are the identifiers and numbers of bconf", () => {
    const line = "server.$host-name = lower($サーバー) | 1_000.5e-3 @import";
    expect(line.match(new RegExp(wordPattern, "g"))).toEqual([
        "server",
        "host-name",
        "lower",
        "サーバー",
        "1_000.5e-3",
        "import",
    ]);
});
