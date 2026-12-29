import { describe, expect, test } from "vitest";
import type { Analysis, Kind, Problem, TypeInfo } from "bconf-lsp/service";
import { analyze, listProblems, readPath, show } from "./helpers.ts";

const ALL_KINDS: Kind[] = ["string", "int", "float", "boolean", "null", "array", "block"];

function errors(analysis: Analysis): string[] {
    return listProblems(analysis).filter((problem) => problem.startsWith("error"));
}

async function typeAt(
    source: string,
    path: string,
    files?: Record<string, string>,
): Promise<TypeInfo> {
    const analysis = await analyze(source, files);
    expect(errors(analysis)).toEqual([]);
    const { value } = analysis.get(readPath(path));
    if (value.kind !== "block" || value.type === undefined) {
        throw new Error(`${path} is not a type`);
    }
    return value.type;
}

function typeOf(expression: string, setup = ""): Promise<TypeInfo> {
    return typeAt(`${setup}\n$T = ${expression}`, "$T");
}

/** Whether all of the problems are inside the text, and there is at least one. */
function expectProblemsIn(
    analysis: Analysis,
    text: string,
    severity: Problem["severity"],
): Problem[] {
    const from = analysis.source.lastIndexOf(text);
    expect(from).toBeGreaterThanOrEqual(0);
    const found = analysis.problems.filter((problem) => problem.severity !== "hint");
    expect(found.length).toBeGreaterThan(0);
    for (const problem of found) {
        expect(problem.severity).toBe(severity);
        expect(problem.range.from).toBeGreaterThanOrEqual(from);
        expect(problem.range.to).toBeLessThanOrEqual(from + text.length);
    }
    return found;
}

describe("types as data", () => {
    test.each([
        ["@type any", { kind: "any" }],
        ["@type boolean", { kind: "boolean" }],
        ["@type type", { kind: "type" }],
        ["@type self", { kind: "self" }],
        ["@type word", { kind: "word" }],
        ["@type void", { kind: "void" }],
        ["@type int : { min = 1; max = null }", { kind: "int", min: 1 }],
        [
            "@type array : { min = 1 } : string",
            { kind: "array", contents: { kind: "string" }, min: 1 },
        ],
        ["@type array", { kind: "array" }],
        ["@type block", { kind: "block" }],
        ["@type block :: string", { kind: "block", contents: { kind: "string" } }],
        ['@type "dev"', { kind: "literal", value: "dev" }],
        ["@type null", { kind: "literal", value: null }],
        [
            '@type ("dev" | @type string : { min = 5 })',
            {
                kind: "union",
                types: [
                    { kind: "literal", value: "dev" },
                    { kind: "string", min: 5 },
                ],
            },
        ],
        ['@type ("dev")', { kind: "literal", value: "dev" }],
        [
            '@type ["run"] :: boolean',
            {
                kind: "array",
                items: [{ kind: "literal", value: "run" }],
                contents: { kind: "boolean" },
            },
        ],
        ["@type [@type int]", { kind: "array", items: [{ kind: "int" }], contents: null }],
        [
            '@type { host = @type string; port ?= @type int; "x-${@type string}" = null } : { strict }',
            {
                kind: "block",
                keys: { host: { kind: "string" }, port: { kind: "int" } },
                optional: ["port"],
                patterns: [
                    { key: ["x-", { kind: "string" }], type: { kind: "literal", value: null } },
                ],
                strict: true,
            },
        ],
        [
            "@type { b ?= @type int; a ?= @type int }",
            {
                kind: "block",
                keys: { b: { kind: "int" }, a: { kind: "int" } },
                optional: ["a", "b"],
            },
        ],
        ["@type int : { default = 1; examples = [] }", { kind: "int", default: 1 }],
        ["@type any : { default = null; deprecated = false }", { kind: "any", default: null }],
    ])("%s", async (expression, expected) => {
        const analysis = await analyze(`$T = ${expression}`);
        expect(errors(analysis)).toEqual([]);
        expect(show(analysis.get(readPath("$T")).value)).toEqual(expected);
    });

    test.each([
        ["$n = 2", "@type { v = $n }", { v: { kind: "literal", value: 2 } }],
        ['$n = "a"', "@type { v = $n }", { v: { kind: "literal", value: "a" } }],
        [
            "$a = [@type int, 1]",
            "@type { v = $a }",
            { v: { kind: "array", items: [{ kind: "int" }, { kind: "literal", value: 1 }] } },
        ],
        ['$d = { kind = "int"; min = 1 }', "@type { v = $d }", { v: { kind: "int", min: 1 } }],
    ])("takes a variable: %s", async (setup, expression, keys) => {
        const analysis = await analyze(`${setup}\n$T = ${expression}`);
        expect(errors(analysis)).toEqual([]);
        expect(show(analysis.get(readPath("$T")).value)).toMatchObject({ keys });
    });
});

describe("type information", () => {
    test.each<[string, Kind[]]>([
        ["@type string", ["string"]],
        ["@type number", ["int", "float"]],
        ["@type int", ["int"]],
        ["@type float", ["float"]],
        ["@type any", ALL_KINDS],
        ["@type (@type string | null)", ["string", "null"]],
        ["@type [@type int]", ["array"]],
        ["@type { a = @type int }", ["block"]],
        ["@type type", ["block"]],
        ["@type word", []],
        ["@type void", []],
    ])("kinds of %s", async (expression, kinds) => {
        const type = await typeOf(expression);
        expect(type.kinds.toSorted()).toEqual(kinds.toSorted());
        expect(type.isComplete).toBe(true);
    });

    test("has the details of every type", async () => {
        const type = await typeOf(
            '@type int : { ...$limits; desc = "Port"; default = 80; deprecated }',
            "$limits = { min = 1 }",
        );
        expect(type.description).toBe("Port");
        expect(type.default).toBe(80);
        expect(type.isDeprecated).toBe(true);
    });

    test.each([
        ["@type 8080", [8080]],
        ['@type ("a" | "b")', ["a", "b"]],
        ['@type string : { values = ["x", "y"] }', ["x", "y"]],
        ["@type string", undefined],
    ])("values of %s", async (expression, values) => {
        const found = (await typeOf(expression)).values;
        // The list is frozen, which `toEqual` would see as a difference.
        expect(found && [...found]).toEqual(values);
    });

    test("lists the branches of a union, keeping a union inside one", async () => {
        const type = await typeOf("@type (@type (1 | 2) | null)");
        expect(type.branches.map((branch) => branch.kind)).toEqual(["union", "literal"]);
    });

    test("describes keys by name, pattern and contents", async () => {
        const type = await typeOf(
            `@type {
    a = @type int
    b ?= @type string
    "x-\${@type string}" = @type boolean
} :: null`,
        );
        expect(type.keys.map((key) => [key.name, key.isOptional, key.type.kind])).toEqual([
            ["a", false, "int"],
            ["b", true, "string"],
        ]);
        expect(type.typesOf("a").map((t) => t.kind)).toEqual(["int"]);
        expect(type.typesOf("x-y").map((t) => t.kind)).toEqual(["boolean"]);
        expect(type.typesOf("other").map((t) => t.kind)).toEqual(["literal"]);
    });

    test("describes nothing for an unlisted key", async () => {
        expect((await typeOf("@type { a = @type int }")).typesOf("b")).toEqual([]);
    });

    test.each<[string, (string | undefined)[]]>([
        ["@type array :: string", ["string", "string"]],
        ["@type [@type int]", ["int", undefined]],
        ["@type [@type int] :: string", ["int", "string"]],
        ["@type array", ["any", "any"]],
        ["@type string", [undefined, undefined]],
    ])("item types of %s", async (expression, kinds) => {
        const type = await typeOf(expression);
        expect([type.itemType(0)?.kind, type.itemType(1)?.kind]).toEqual(kinds);
    });
});

describe("building types on other types", () => {
    const TAGS = '$Tags = @type array : { min = 1; desc = "Tags" } : string';
    const tags = { kind: "array", contents: { kind: "string" }, desc: "Tags", min: 1 };

    test.each([
        ["@type $Tags : { max = 5 }", { ...tags, max: 5 }],
        [
            "@type $Tags : { min = null }",
            { kind: "array", contents: { kind: "string" }, desc: "Tags" },
        ],
        ["@type $Tags :: int", { ...tags, contents: { kind: "int" } }],
        [
            "@type $Tags :: $Tags.contents : { min = 5 }",
            { ...tags, contents: { kind: "string", min: 5 } },
        ],
        ["$Tags", tags],
    ])("%s", async (expression, expected) => {
        const analysis = await analyze(`${TAGS}\n$T = ${expression}`);
        expect(errors(analysis)).toEqual([]);
        expect(show(analysis.get(readPath("$T")).value)).toEqual(expected);
    });

    test("spreads block types, and the last key decides", async () => {
        const type = await typeOf(
            "@type { ...$S; port = @type $S.keys.port : { min = 1 } }",
            "$S = @type { host = @type string; port ?= @type int }",
        );
        expect(type.keys.map((key) => [key.name, key.isOptional])).toEqual([
            ["host", false],
            ["port", false],
        ]);
    });

    test("spreads array types", async () => {
        const type = await typeOf(
            "@type [@type string, ...$P, ...@type array :: int]",
            "$P = @type [@type number, @type float]",
        );
        expect([0, 1, 2, 3, 9].map((index) => type.itemType(index)?.kind)).toEqual([
            "string",
            "number",
            "float",
            "int",
            "int",
        ]);
    });

    test("is copied, so a later change has no effect", async () => {
        const type = await typeAt("$n = 2\n$T = @type { v = $n }\n$n = 3", "$T");
        expect(type.keys[0]?.type.values).toEqual([2]);
    });

    test("comes from an imported file", async () => {
        const source = '$t = @import "./t.bconf"\n$T = @type { port = $t.$Port }';
        const files = { "t.bconf": "$Port = @type int : { min = 1 }\n@export { $Port }" };
        const type = await typeAt(source, "$T", files);
        expect(type.keys[0]?.type.kind).toBe("int");
    });
});

describe("invalid types", () => {
    test.each<[string, string?]>([
        ["$I = @type int { min = 1 }"],
        ["$I = @type array : string"],
        ["$I = @type integer"],
        ["$I = @type boolean : { min = 1 }"],
        ["$I = @type int : { minimum = 1 }"],
        ["$I = @type int : { min = 2; max = 1 }"],
        ['$I = @type int : { min = "1" }'],
        ["$I = @type string : { min = -1 }"],
        ["$I = @type array : { max = 1.5 }"],
        ['$I = @type string : { min = 2; values = ["a"] }'],
        ["$I = @type int : { values = [1.0] }"],
        ["$I = @type int : { min = 1; default = 0 }"],
        ['$I = @type int : { examples = ["a"] }'],
        ["$I = @type string : { desc = 1 }"],
        ['$I = @type int : { deprecated = "yes" }'],
        ["$I = @type string :: int"],
        ["$I = @type (@type int | @type string) :: int"],
        ['$I = @type ("a" | "b") : { values = ["a"] }'],
        ["$I = @type 1 : { min = 1 }"],
        ['$I = @type (true => "dev" | "prod")'],
        ["$I = @type [...@type string]"],
        ["$I = @type [...@type array :: int, @type string]"],
        ["$I = @type [@type int, @type int] : { max = 1 }"],
        ["$I = @type [@type int] : { min = 2 }"],
        ["$I = @type { debug }"],
        ["$I = @type { a.b = @type int }"],
        ["$I = @type { a = string }"],
        ["$I = @type { a = @type int; b = @type int } : { max = 1 }"],
        ['$I = @type { "x-${@type int}" = @type string }'],
        ['$I = @type { "x-${@type string}" ?= @type string }'],
        ["$I = @type { ...$S.keys }", "$S = @type { a = @type int }"],
        ["$I = @type { o = $owner }", "$owner = { name = @type string }"],
        ["$I = @type $Tags : { max = 0 }", "$Tags = @type array : { min = 1 } : string"],
        ["@schema self"],
    ])("%s %s", async (statement, setup = "") => {
        const analysis = await analyze(`${setup}\n${statement}`);
        expectProblemsIn(analysis, statement, "error");
    });

    test.each([
        '{ kind = "int"; minimum = 1 }',
        '{ kind = "block"; optional = ["port"] }',
        '{ kind = "int"; min = 2; max = 1 }',
        '{ kind = "integer" }',
        '{ kind = "literal" }',
        '{ kind = "union" }',
        '{ kind = "block"; patterns = [{ key = ["x"]; type = { kind = "any" } }] }',
    ])("written by hand: %s", async (data) => {
        const analysis = await analyze(`$d = ${data}\n$I = @type $d`);
        expect(errors(analysis)).toHaveLength(1);
    });

    test("does not check the default of a type with a loose self", async () => {
        const analysis = await analyze("$T = @type array : { default = 1 } : self");
        expect(listProblems(analysis).filter((p) => p.includes("schema"))).toEqual([]);
    });
});

/** Each value that is wrong is what the source has between `«` and `»`. */
test("shows where another file has a detail that does not fit", async () => {
    const other = "$T = @type int : { min = 5 }\n@export { $T }";
    const { problems } = await analyze('$m = @import "./t.bconf"\na = @type $m.$T : { max = 1 }', {
        "t.bconf": other,
    });
    expect(problems.map(({ code }) => code)).toEqual(["eval.invalid-type"]);
    const [place] = problems[0]?.related ?? [];
    expect(place?.file).toBe("file:///t.bconf");
    expect(other.slice(place?.range.from, place?.range.to)).toBe("min = 5");
});

test.each([
    [
        "[{ alpha = @type int; beta = @type string }, { gamma = @type int }]",
        `[
    {
        alpha = @type int
        beta = @type string
    },
    {
        gamma = @type int
    }
]`,
    ],
    ["{ a = @type [@type int] :: any }", "{\n    a = @type [@type int] :: any\n}"],
    ['{ "p${@type ("a" | "b")}s" = null }', '{\n    "p${@type ("a" | "b")}s" = null\n}'],
])("writes %s so that it can be read again", async (type, expected) => {
    expect(String(await typeOf(`@type ${type}`))).toBe(expected);
});
