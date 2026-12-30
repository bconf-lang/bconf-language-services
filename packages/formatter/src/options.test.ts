import { expect, test } from "vitest";
import { FORMAT_OPTIONS, readFormatOptions } from "./options.ts";

test("reads what is valid", () => {
    const options = {
        indent: "tab",
        maxConsecutiveBlankLines: 0,
        splitStatements: "always",
        blockSpacing: false,
        commentSpacing: 2,
    };
    expect(readFormatOptions(options)).toEqual(options);
    const defaults = Object.fromEntries(
        Object.entries(FORMAT_OPTIONS).map(([name, option]) => [name, option.default]),
    );
    expect(readFormatOptions(defaults)).toEqual(defaults);
});

test.each<unknown>([
    undefined,
    null,
    1,
    "indent",
    [],
    { nope: 1, toString: "tab" },
    { indent: 0 },
    { indent: 1.5 },
    { indent: "4" },
    { indent: 1e9 },
    { maxConsecutiveBlankLines: -1 },
    { splitStatements: true },
    { semicolons: "multiline" },
    { blockSpacing: "true" },
    { blockSpacing: null },
])("leaves out what is not valid in %j", (value) => {
    expect(readFormatOptions(value)).toEqual({});
});
