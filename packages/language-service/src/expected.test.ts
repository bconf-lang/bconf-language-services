import { describe, expect, test } from "vitest";
import type { Analysis, TypeInfo } from "@bconf/language-service";
import { writeType } from "@bconf/language-service/editor";
import { analyze } from "../test/helpers.ts";

const TYPES = `@schema {
    mode = ("dev" | "prod")
    server = {
        port = @type int : { desc = "Where it listens"; deprecated }
        host ?= @type string
    }
    tags ?= @type array :: { name = @type string }
    address ?= (
        | { kind = "tcp"; port = @type int }
        | { kind = "unix"; path = @type string }
    )
}
@declare modifier build : {
    desc = "Builds it"
    params = [{ name = "options"; type = @type { fast = @type boolean } }]
    returns = @type int
}
@declare directive log : {
    params = [{ type = @type word }, { type = @type { level = (1 | 2) } }]
}
`;

/** Analyzes text after the types above. The offset is where `‸` is. */
async function at(marked: string): Promise<{ analysis: Analysis; offset: number }> {
    const source = TYPES + marked;
    const offset = source.indexOf("‸");
    return { analysis: await analyze(source.replace("‸", "")), offset };
}

const write = (types: readonly TypeInfo[]): string[] =>
    types.map((type) => writeType(type).replaceAll(/\s+/g, " "));

describe("the keys that a block can have", () => {
    test.each([
        ["the document", "‸", [["mode", "server", "tags", "address"]]],
        ["a name that is being written", "mo‸", [["mode", "server", "tags", "address"]]],
        ["a nested block", "server = {\n    ‸\n}", [["port", "host"]]],
        ["a block that is not closed", "server = {\n    ‸", [["port", "host"]]],
        ["an item of an array", "tags = [{ name = 'a' }, { ‸ }]", [["name"]]],
        [
            "every type of a union that still fits",
            "address = { ‸ }",
            [
                ["kind", "port"],
                ["kind", "path"],
            ],
        ],
        [
            "the only type of a union that fits",
            'address = { kind = "unix"; ‸ }',
            [["kind", "path"]],
        ],
        ["a value that is spread", "...{ ‸ }", [["mode", "server", "tags", "address"]]],
        ["an argument of a declared modifier", "x = build({ ‸ })", [["fast"]]],
        ["an argument of a declared directive", "@log now { ‸ }", [["level"]]],
        ["options of a directive", "@bconf { ‸ }", [["version"]]],
        ["a block that nothing describes", "x = { ‸ }", []],
    ])("in %s", async (_name, marked, keys) => {
        const { analysis, offset } = await at(marked);
        const types = analysis.blockTypesAt(offset);
        expect(types.map((type) => type.keys.map(({ name }) => name))).toEqual(keys);
    });

    test("come from every schema of the block", async () => {
        const { analysis, offset } = await at("server = { @schema { extra = 1 }\n ‸ }");
        const keys = analysis.blockTypesAt(offset).flatMap((type) => type.keys);
        expect(keys.map(({ name }) => name)).toEqual(["port", "host", "extra"]);
    });

    test.each([
        ["@type int : { ‸ }", ["min", "max", "values"]],
        ["@type array : { min = 1 } : string : { ‸ }", ["min", "max", "values"]],
        ["@type array : { ‸ }", ["min", "max", "unique"]],
        ["@type block : { ‸ }", ["min", "max", "strict"]],
        ["@type ('a' | 'b') : { ‸ }", []],
    ])("include the details in %j", async (type, names) => {
        const { analysis, offset } = await at(`$t = ${type}`);
        const keys = analysis.blockTypesAt(offset).flatMap((found) => found.keys);
        const details = [...names, "desc", "default", "examples", "deprecated"];
        expect(keys.map(({ name }) => name)).toEqual(details);
        expect(keys.map(({ type: { description } }) => description)).not.toContain(undefined);
    });

    test("include the details of a declaration", async () => {
        const inModifier = await at("@declare modifier f : { ‸ }");
        const inDirective = await at("@declare directive f : { ‸ }");
        const inParameter = await at("@declare directive f : { params = [{ ‸ }] }");
        const names = [inModifier, inDirective, inParameter].map(({ analysis, offset }) =>
            analysis.blockTypesAt(offset).flatMap((type) => type.keys.map(({ name }) => name)),
        );
        expect(names).toEqual([
            ["desc", "deprecated", "params", "returns"],
            ["desc", "deprecated", "params", "returns", "discardable"],
            ["name", "type", "optional"],
        ]);
    });
});

test.each([
    ["mode = ‸", ['("dev" | "prod")']],
    ['mode = "d‸"', ['("dev" | "prod")']],
    ["server.port = ‸", ["int"]],
    ["server = { port = ‸ }", ["int"]],
    ["address = { kind = ‸ }", ['"tcp"', '"unix"']],
    ['address = { kind = "unix"; path = ‸ }', ["string"]],
    ["tags = [{ name = ‸ }]", ["string"]],
    ["tags = [...$x, { name = ‸ }]", []],
    ["x = build(‸)", ["{ fast = @type boolean }"]],
    ["@log ‸", ["word"]],
    ["@log now { level = ‸ }", ["(1 | 2)"]],
    ["x = ‸", []],
])("the types of the value in %j", async (marked, types) => {
    const { analysis, offset } = await at(marked);
    expect(write(analysis.valueTypesAt(offset))).toEqual(types);
});

test.each([
    ["server = { po‸rt = 1 }", ["int"]],
    ["server.po‸rt = 1", ["int"]],
    ["$n = build({ fast = true })\nx = $‸n", ["int"]],
    ["oth‸er = 1", []],
])("the types of the name in %j", async (marked, types) => {
    const { analysis, offset } = await at(marked);
    expect(write(analysis.typesOf(analysis.occurrenceAt(offset)!))).toEqual(types);
});

describe("a directive that is being written", () => {
    test.each([
        ["$t = @type ‸", "type", []],
        ["$t = @type in‸", "type", []],
        ["$t = @type array ‸", "separator", ["array"]],
        ["$t = @type array :: ‸", "type", ["array", "::"]],
        ["$t = @type array : ‸", "details", ["array", ":"]],
        ["$t = @type array : { min = 1 } : ‸", "type", ["array", ":", "{ min = 1 }", ":"]],
        ["$t = @type (int | ‸)", "type", []],
        ["$t = @type (\n    | int\n    | ‸\n)", "type", []],
        ["@schema ‸", "type", []],
        ["@declare ‸", "kind", []],
        ["@declare modifier ‸", "name", ["modifier"]],
        ["@declare modifier f : ‸", "details", ["modifier", "f", ":"]],
        ["@declare modifier f :: ‸", "type", ["modifier", "f", "::"]],
        ["@log now ‸", undefined, ["now"]],
    ])("has a place for the next argument in %j", async (marked, role, args) => {
        const { analysis, offset } = await at(marked);
        expect(analysis.directiveAt(offset)).toMatchObject({ args });
        expect(analysis.directiveAt(offset)?.role).toBe(role);
    });

    test.each([
        "$t = @type int\n‸",
        "$t = @type int; ‸",
        "$t = @type int // ‸",
        "$t = @type { ‸ }",
        "$t = [@type int, ‸]",
        "$t = (@type int | ‸)",
        "$t = @type lower(‸)",
    ])("ends before the offset in %j", async (marked) => {
        const { analysis, offset } = await at(marked);
        expect(analysis.directiveAt(offset)).toBeUndefined();
    });
});

test("has the signatures of built-in and declared functions", async () => {
    const { analysis } = await at("‸");
    expect(analysis.signatureOf("modifier", "upper")?.returns).toEqual(["string"]);
    expect(analysis.signatureOf("modifier", "build")).toMatchObject({
        description: "Builds it",
        returns: ["int"],
        parameters: [{ name: "options", kinds: ["block"] }],
    });
    expect(analysis.signatureOf("directive", "log")?.parameters).toHaveLength(2);
    expect(analysis.signatureOf("directive", "build")).toBeUndefined();
});
