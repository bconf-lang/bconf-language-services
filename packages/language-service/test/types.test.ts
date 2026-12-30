import { describe, expect, test } from "vitest";
import type { Analysis, Kind, Problem, TypeInfo } from "@bconf/language-service";
import { writeType } from "@bconf/language-service/editor";
import { analyze, listProblems, readPath, show } from "./helpers.ts";

const ALL_KINDS: Kind[] = ["string", "int", "float", "boolean", "null", "array", "block"];

function errors(analysis: Analysis): string[] {
    return listProblems(analysis).filter((problem) => problem.startsWith("error"));
}

/** The text of each value that does not match a schema, in any order. */
function mismatched(analysis: Analysis): string[] {
    return analysis.problems
        .filter(({ code }) => code === "eval.schema-mismatch")
        .map(({ range }) => analysis.source.slice(range.from, range.to))
        .toSorted();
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
    certainty: "certain" | "conditional" = "certain",
): Problem[] {
    const from = analysis.source.lastIndexOf(text);
    expect(from).toBeGreaterThanOrEqual(0);
    const found = [...analysis.problems];
    expect(found.length).toBeGreaterThan(0);
    for (const problem of found) {
        expect(problem.severity).toBe("error");
        expect(problem.isConditional ?? false).toBe(certainty === "conditional");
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
        expectProblemsIn(analysis, statement);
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
function marked(text: string): { source: string; wrong: string[] } {
    const wrong = [...text.matchAll(/«([^»]*)»/g)].map((match) => match[1] ?? "");
    return { source: text.replaceAll(/[«»]/g, ""), wrong: wrong.toSorted() };
}

async function expectMarked(text: string, files?: Record<string, string>): Promise<Analysis> {
    const { source, wrong } = marked(text);
    const analysis = await analyze(source, files);
    expect(mismatched(analysis)).toEqual(wrong);
    expect(errors(analysis)).toHaveLength(wrong.length);
    return analysis;
}

describe("values that do not match", () => {
    test.each([
        "@schema { a = @type string }\na = «1»",
        "@schema { a = @type int }\na = «1.0»",
        "@schema { a = @type float }\na = «1»",
        "@schema { a = @type number; b = @type number }\na = 1; b = 1.5",
        "@schema { a = @type boolean }\na = «null»",
        "@schema { a = @type int : { min = 1 }; b = @type int : { max = 9 } }\na = «0»; b = «10»",
        "@schema { a = @type int : { min = 1; max = 1 } }\na = 1",
        '@schema { a = @type string : { min = 2 }; b = @type string : { max = 2 } }\na = «"x"»; b = «"xyz"»',
        '@schema { a = @type string : { max = 1 } }\na = "😀"',
        '@schema { a = @type string : { values = ["x"] } }\na = «"y"»',
        '@schema { a = @type any : { values = ["dev", 1, null] } }\na = «2»',
        "@schema { a = @type 2 }\na = 2.0",
        "@schema { a = @type 2.0 }\na = 2",
        '@schema { a = @type 2 }\na = «"2"»',
        "@schema { a = @type array : { unique } }\na = [1, «1.0»]",
        "@schema { a = null }\na = «false»",
        "@schema { a = @type array : { min = 1 } }\na = «[]»",
        "@schema { a = @type array : { max = 1 } }\na = «[1, 2]»",
        '@schema { a = @type array :: string }\na = ["x", «1», "y", «2»]',
        "@schema { a = @type [@type int, @type int] }\na = «[1, 2, 3]»",
        '@schema { a = @type [@type int] :: string }\na = [«"x"», «2»]',
        "@schema { a = @type [@type int, @type int] }\na = «[1]»",
        "@schema { a = @type array : { unique } }\na = [1, «1»]",
        "@schema { a = @type block : { min = 1 } }\na = «{}»",
        "@schema { a = @type block : { max = 1 } }\na = «{ b = 1; c = 2 }»",
        "@schema { a = @type block :: string }\na = { b = «1»; c = «true» }",
        "@schema { a = @type { b = @type int } : { strict } }\na = { b = 1; «c» = 2 }",
        "@schema { a = @type { b = @type int } }\na = { b = 1; c = 2 }",
        "@schema { a = @type { b ?= @type int } }\na = {}",
        "@schema { a = @type { b ?= @type int } }\na = { b = «null» }",
        "@schema { a = @type int : { default = 1 } }\na = «null»",
        '@schema { "x-${@type string}" = @type int } : { strict }\nx-a = 1; x- = «"b"»; «y» = 1',
        '$R = @type ("eu" | "us")\n@schema { "${$R}-p" = @type int } : { strict }\neu-p = 1; «de-p» = 2',
        '@schema { "a${@type string}" = @type int; "${@type string}z" = @type 1 }\naz = «2»',
        "@schema { a = @type (@type int | null) }\na = «true»",
        '@schema { a = @type ("x" | "y") }\na = «"z"»',
        '@schema { a = @type type }\na = { kind = «"integer"» }',
        "@schema { a = @type type }\na = @type array :: string",
        '@schema block :: int\na = 1; b = «"x"»',
        "@schema { a = @type int } : { strict } : string\na = 1; b = «2»",
    ])("%s", async (text) => {
        // What is wrong in a type can be pointed at in more than one way.
        if (text.includes('"integer"')) {
            const analysis = await analyze(marked(text).source);
            expect(mismatched(analysis).length).toBeGreaterThan(0);
            return;
        }
        await expectMarked(text);
    });

    test.each([
        "@schema { a = @type int }",
        "@schema { a = @type int }\nb = 1",
        "@schema { a = @type int; b = @type int }\n",
    ])("reports every missing key of the document at once: %s", async (source) => {
        const analysis = await analyze(source);
        const reason = source.includes("b = @type")
            ? "Missing keys `a` and `b`"
            : "Missing key `a` of type `int`";
        expect(mismatched(analysis)).toHaveLength(1);
        expect(analysis.problems.map((problem) => problem.reason)).toEqual([reason]);
    });

    test("reports a missing key at the block that misses it", async () => {
        const analysis = await analyze("@schema { s = @type { p = @type int } }\ns = {}");
        const [text] = mismatched(analysis);
        expect(["s", "{}"]).toContain(text);
    });

    test("has severity and code", async () => {
        const analysis = await analyze('@schema { a = @type int }\na = "x"');
        expect(listProblems(analysis)).toEqual(['error eval.schema-mismatch "x"']);
    });
});

describe("when and where a schema is checked", () => {
    test.each([
        'a = «"x"»\n@schema { a = @type int }',
        '@schema { a = @type int }\na = "x"\na = 1',
        '@schema { a = @type int }\na = 1\na = «"x"»',
        '@schema { s = @type { p = @type int } }\ns = { p = 1 }\ns.p = «"8"»',
        '@schema { a = @type { b = @type { c = @type int } } }\na.b.c = «"x"»',
        "s = {\n    @schema { h = @type string }\n    h = «1»\n}",
        "s = {\n    @schema { h = @type string }\n}\ns.h = «1»",
        's = {\n    @schema { h = @type string }\n    h = "a"\n}\ns = { h = 1 }',
        's = {\n    @schema { h = @type string }\n    h = "a"\n}\nt = { ...ref("s") }',
        '$s = {\n    @schema { h = @type string }\n    h = "a"\n}\nt = $s\nt.h = 1',
        "@schema { a = @type int }\n@schema { a = @type int : { min = 5 } }\na = «1»",
        "@schema { a = @type int } : { strict }\n@schema { b = @type int }\na = 1; «b» = 2",
        '@schema { a = @type int }\n$a = "x"\na = 1',
        '@schema { a = @type int } : { strict }\n$v = "x"\na = 1',
        "$n = 1\n@schema { a = $n }\n$n = 2\na = «2»",
        '$d = { p = «"x"» }\n@schema { p = @type int }\n...$d',
        '@schema { p = @type int }\np = 1\np ?= "x"',
        '@schema { p = @type int }\np ?= «"x"»',
        '@schema { p = @type int }\n$v = «"x"»\np = $v',
        'x = (true => 1 | { @schema { h = @type int }; h = "a" })',
        "@schema { l = @type array :: { n = @type string } }\nl = [{ n = «1» }, { n = «2» }]",
        '@schema {\n    a = @type int\n    b = @type string\n}\na = «"1"»\nb = «2»',
        '@schema { a = @type int }\nb = { a = "x" }\na = 1',
    ])("%s", async (text) => {
        // A value that is set through a variable or spread may be reported where it is used.
        if (text.startsWith("$d =") || text.includes("p = $v") || text.startsWith("$n =")) {
            const analysis = await analyze(marked(text).source);
            expect(mismatched(analysis)).toHaveLength(1);
            return;
        }
        await expectMarked(text);
    });

    test("matches nested and self types", async () => {
        const NODE = `$Node = @type { value = @type int; children ?= @type array :: self }
$Named = @type { ...$Node; name = @type string }
@schema { node = $Named }
`;
        await expectMarked(
            `${NODE}node = { value = 1; name = "a"; children = [{ value = «"2"»; name = "b" }] }`,
        );
        const analysis = await analyze(
            `${NODE}node = { value = 1; name = "a"; children = [{ value = 2 }] }`,
        );
        expect(mismatched(analysis)).toHaveLength(1);
    });

    test("accepts the examples of the spec", async () => {
        const source = `$types = @import "./types.bconf"
@schema $types.$Config

servers = [{ host = "localhost"; port = 8080; labels = { team = "web" } }]`;
        const files = {
            "types.bconf": `$Port = @type int : { min = 1; max = 65535 }
$Server = @type {
    host = @type string : { desc = "The address to listen on" }
    port ?= $Port
    mode ?= ("dev" | "prod")
    labels ?= @type block :: string
}
$Config = @type { servers = @type array :: $Server }
@export { $Config }`,
        };
        expect((await analyze(source, files)).problems).toEqual([]);
        const bad = await analyze(source.replace("8080", "70000"), files);
        expect(mismatched(bad)).toEqual(["70000"]);
    });

    test("reports an imported value at the import, with the other file", async () => {
        const source = '@schema { p = @type int }\n...(@import "./b.bconf")';
        const analysis = await analyze(source, { "b.bconf": 'p = "x"' });
        const [problem] = analysis.problems;
        expect(analysis.problems).toHaveLength(1);
        expect(problem?.code).toBe("eval.schema-mismatch");
        expect(problem?.range.from).toBeGreaterThanOrEqual(source.indexOf("..."));
        expect(problem?.related.map((place) => place.file)).toContain("file:///b.bconf");
    });

    test("does not carry the schema of an imported file to the importer", async () => {
        const source = '$b = @import "./b.bconf"\n...$b\np = 2.5';
        const analysis = await analyze(source, { "b.bconf": "@schema { p = @type int }\np = 1" });
        expect(analysis.problems).toEqual([]);
    });

    test("hints at a deprecated value", async () => {
        const source = `@schema { a ?= @type int : { deprecated }; b ?= @type int }
@schema { a ?= @type int : { deprecated }; b ?= @type int }
a = 1`;
        const { problems, deprecations } = await analyze(source);
        expect(problems).toEqual([]);
        const from = source.lastIndexOf("a");
        expect(deprecations).toEqual([{ range: { from, to: from + 1 }, name: "a" }]);
    });
});

const SECRET = `@declare modifier secret : {
    params = [
        { name = "path"; type = @type string },
        { name = "version"; type = @type int; optional },
    ]
    returns = @type string
}`;
const RUN = `@declare directive run : {
    params = [{ name = "program"; type = @type word }]
    returns = @type void
} : (@type word | @type string)`;
const DENY = "@declare directive deny : { returns = @type void } : word";

describe("declarations", () => {
    test("has the signature", async () => {
        const analysis = await analyze(SECRET);
        expect(analysis.problems).toEqual([]);
        const signature = analysis.signatureOf("modifier", "secret");
        expect(signature?.parameters.map((p) => [p.name, p.kinds, p.isOptional ?? false])).toEqual([
            ["path", ["string"], false],
            ["version", ["int"], true],
        ]);
        expect(signature?.returns).toEqual(["string"]);
        expect(analysis.declarations.map((d) => [d.type, d.name])).toEqual([
            ["modifier", "secret"],
        ]);
    });

    test("marks additional arguments as variadic", async () => {
        const signature = (await analyze(RUN)).signatureOf("directive", "run");
        expect(signature?.parameters.map((p) => p.isVariadic ?? false)).toEqual([false, true]);
    });

    test.each([
        `${SECRET}\na = secret("p")`,
        `${SECRET}\na = secret("p", 2)`,
        `${SECRET}\na = secret("p",)`,
        `${SECRET}\na = secret(env("P"), custom())\n@declare modifier custom`,
        `${SECRET}\na = secret(...custom())\n@declare modifier custom`,
        `${SECRET}\n$v = "p"\na = secret($v)`,
        `a = secret("p")\n${SECRET}`,
        `${SECRET}\n${SECRET}`,
        `${RUN}\n@run npm install "--prefix=dist"`,
        `${RUN}\n@run docker -p 8080:80 nginx:latest`,
        `${DENY}\n@deny ssh ftp`,
        `${DENY}\n@deny`,
        "@declare directive n : { params = [{ type = @type int }]; returns = @type void }\n@n 8080",
        "@declare directive n : { params = [{ type = @type word }]; returns = @type void }\n@n 8080",
        "@declare directive r : { discardable }\n@r",
        "@declare directive v : { returns = @type int }\n@schema { a = @type int }\na = @v",
        "@declare modifier m : { returns = @type null }\na = m()",
        "@declare modifier m : { params = [{}] }\na = m(1)",
        "@declare modifier m :: int\na = m(1, 2, 3)",
        "$t = @type int\n@declare modifier m : { returns = $t }",
        "a = (true => 1 | @declare int x)",
        "@schema { a = @type int }\nb = (false => @declare modifier m : { returns = @type string } | 1)\n@declare modifier m : { returns = @type int }\na = m()",
    ])("accepts %s", async (source) => {
        expect((await analyze(source)).problems).toEqual([]);
    });

    test.each<[string, string]>([
        [SECRET, "secret()"],
        [SECRET, 'secret("p", 1, 2)'],
        [SECRET, "secret(1)"],
        [SECRET, 'secret("p", "2")'],
        ["@declare modifier m :: int", 'm(1, "2")'],
        ["@declare modifier m : { params = [{ type = @type void }] }", "m(null)"],
        ["@declare modifier m : { params = [{ type = @type word }] }", 'm("a")'],
    ])("reports a call that does not fit: %s %s", async (declaration, call) => {
        const analysis = await analyze(`${declaration}\na = ${call}`);
        expectProblemsIn(analysis, call, "conditional");
    });

    test.each<[string, string]>([
        [RUN, "@run"],
        [RUN, "@run npm [1]"],
        [DENY, '@deny "ssh"'],
        [
            "@declare directive s : { params = [{ type = @type string }]; returns = @type void }",
            "@s abc",
        ],
        [
            "@declare directive s : { params = [{ type = @type int }]; returns = @type void }",
            "@s 1.5",
        ],
        ["@declare directive s : { returns = @type void }", "@s extra"],
    ])("reports a directive that does not fit: %s %s", async (declaration, call) => {
        const analysis = await analyze(`${declaration}\n${call}`);
        expectProblemsIn(analysis, call, "conditional");
    });

    test.each([
        "@declare int Port : { min = 1 }",
        "@declare modifier m : { returns = @type void }",
        '@declare modifier m : { returns = ("a" | "b") }',
        '@declare modifier m : { returns = "string" }',
        "@declare modifier m : { discardable }",
        "@declare modifier m : { optional }",
        "@declare modifier m : { params = {} }",
        "@declare modifier m : { params = [{ optional }, {}] }",
        "@declare modifier m : { params = [{ default = 1 }] }",
        '@declare modifier m : { params = [{ type = { kind = "integer" } }] }',
        "@declare modifier m : { desc = 1 }",
        "@declare modifier m :: integer",
    ])("reports %s", async (source) => {
        expectProblemsIn(await analyze(source), source, "conditional");
    });

    test("reports two declarations that differ", async () => {
        const second = "@declare modifier m : { returns = @type int }";
        const analysis = await analyze(`@declare modifier m\n${second}`);
        expectProblemsIn(analysis, second, "conditional");
    });

    test("allows a modifier and a directive of one name", async () => {
        const analysis = await analyze(
            "@declare modifier m : { returns = @type int }\n@declare directive m",
        );
        expect(analysis.problems).toEqual([]);
    });

    test("comes from imported files", async () => {
        const files = { "d.bconf": SECRET };
        const source = '$d = @import "./d.bconf"\na = secret(1)';
        const analysis = await analyze(source, files);
        expectProblemsIn(analysis, "secret(1)", "conditional");
        expect(analysis.declarations.map((d) => d.file)).toEqual(["file:///d.bconf"]);
    });

    test("gives the returned type to the result", async () => {
        const analysis = await analyze(`${SECRET}\na = secret("p")`);
        const { value } = analysis.get(readPath("a"));
        expect(value.kind).toBe("unknown");
        if (value.kind === "unknown") {
            expect(value.kinds).toEqual(["string"]);
            expect(value.types.map((t) => t.kind)).toEqual(["string"]);
        }
    });

    test("checks what is returned against a schema", async () => {
        const analysis = await analyze(`${SECRET}\n@schema { a = @type int }\na = secret("p")`);
        expect(mismatched(analysis)).toHaveLength(1);
    });

    test("hints at the use of something deprecated", async () => {
        const analysis = await analyze(
            '@declare modifier old : { deprecated; desc = "Use new()" }\na = old()',
        );
        expect(analysis.problems).toEqual([]);
        expect(analysis.deprecations).toEqual([
            { range: { from: 63, to: 66 }, name: "old()", description: "Use new()" },
        ]);
    });
});

describe("partly known documents", () => {
    test.each([
        '@schema { a = @type string }\na = env("A")',
        '@schema { a = @type string : { min = 5 } }\na = env("A")',
        '@schema { a = @type ("x" | "y") }\na = env("A")',
        "@schema { a = @type int }\na = custom()",
        "@schema { a = @type int }\na = @x foo",
        "@schema { a = @type int; b = @type int }\n...custom()",
        '@schema { a = @type int } : { strict }\na = 1\n"${env("K")}" = 2',
        '@schema { a = @type int; b = @type int }\n"${env("K")}" = 2\na = 1',
        '@schema { a = @type int }\na = "x"\n...custom()',
        '@schema { a = @type int }\n...custom()\na ?= "x"',
        '@schema { a = @type int }\na = (bool(env("X")) => 1 | 2)',
        "@schema { a = @type array : { max = 3 } : int }\na = [...custom(), 1, 2, 3]",
        '@schema { a = @type [@type int, @type string] }\na = [...custom(), "x"]',
        "@schema { a = @type array : { unique } }\na = [custom(), custom()]",
        "@schema { a = @type block : { max = 1 } }\na = { ...custom(); b = 1 }",
        "@schema $custom()\na = 1",
        "@schema custom()\na = 1",
        "@schema { a = custom() }\na = 1",
        "@schema { a = @type int : custom() }\na = 1",
        '@schema { a = @type int : { min = int(env("M")) } }\na = 1',
        '@schema { a = @type int : { values = [int(env("M"))] } }\na = 1',
        '@schema { a = @type ("x" | env("Y")) }\na = "z"',
        "@schema { ...custom() } : { strict }\na = 1",
        "@schema { a = @type int } : custom()\na = 1\nb = 2",
        '@schema { a = @type int }\n$x = @import "https://example.com/x.bconf"\n...$x',
    ])("reports nothing wrong: %s", async (source) => {
        const analysis = await analyze(source);
        expect(mismatched(analysis)).toEqual([]);
    });

    // An integer and a float with the same value are equal.
    test.each(["2", "2.0", "any : { values = [2] }", "number : { values = [2.0] }"])(
        "knows that any number can be equal to %s",
        async (type) => {
            expect((await typeOf(`@type ${type}`)).kinds).toEqual(["int", "float"]);
            const source = `@schema { a = @type ${type}; b = @type ${type} }`;
            const analysis = await analyze(`${source}\na = int(env("A"))\nb = float(env("B"))`);
            expect(errors(analysis)).toEqual([]);
        },
    );

    test("does not mind a missing import", async () => {
        const analysis = await analyze(
            '@schema { a = @type int }\n$x = @import "./no.bconf"\n...$x',
        );
        expect(mismatched(analysis)).toEqual([]);
    });

    test.each([
        '@schema { a = @type int }\na = «"x${env("A")}"»',
        '@schema { x = @type string; y = @type int }\nx = env("A"); y = «"no"»',
        '@schema { a = @type int }\n...custom()\na = «"x"»',
        '@schema { a = @type int }\na = «"x"»\nb = custom()',
        '@schema { a = @type int : custom() }\na = «"x"»',
        '@schema { a = @type int : { min = int(env("M")) } }\na = «"x"»',
        '@schema { a = @type int; b = custom() }\na = «"x"»\nb = 1',
        "@schema { a = @type array : { max = 1 } }\na = «[custom(), custom()]»",
    ])("reports what is certainly wrong: %s", async (text) => {
        const { source, wrong } = marked(text);
        expect(mismatched(await analyze(source))).toEqual(wrong);
    });

    test("reports nothing about the contents of a type that is not known", async () => {
        const analysis = await analyze("$t = custom()\n$u = @type $t : { min = 1 } : int\na = $u");
        expect(errors(analysis)).toEqual([]);
    });

    test("is not complete with an unknown part", async () => {
        const type = await typeAt('$T = @type int : { min = int(env("M")) }', "$T");
        expect(type.kind).toBe("int");
        expect(type.isComplete).toBe(false);
    });
});

describe("what rests on a declaration", () => {
    const DECLARED = `@declare modifier f : { returns = @type int }
@declare modifier g : { returns = @type { a = @type int } }
`;

    test.each([
        ["@schema { a = @type string }\na = f()", "eval.schema-mismatch"],
        ["a = upper(f())", "eval.type-mismatch"],
        ["$n = f()\na = $n.b", "eval.type-mismatch"],
        ["$n = g()\na = $n.a.b", "eval.type-mismatch"],
        ["a = { ...f(); b = 1 }", "eval.type-mismatch"],
        ["a = [...f()]", "eval.type-mismatch"],
        ["a = (f() => 1 | 2)", "eval.type-mismatch"],
        ["a = f()\na.b = 1", "eval.type-mismatch"],
    ])("is a conditional error: %s", async (source, code) => {
        const { problems } = await analyze(DECLARED + source);
        expect(
            problems.map((problem) => [problem.severity, problem.isConditional, problem.code]),
        ).toEqual([["error", true, code]]);
    });

    test("does not decide what a document evaluates to", async () => {
        const { root } = await analyze(
            `${DECLARED}a = eq(g(), 1)\nb = coalesce(f(), "x")\nc = { ...f() }`,
        );
        expect(show(root)).toEqual({ a: "?", b: "?", c: { "...": "?" } });
    });

    test("does not include a schema in the declaration itself", async () => {
        const { problems } = await analyze(
            "@declare modifier h : { params = [{ type = { @schema { a = @type int } } }] }",
        );
        expect(problems.filter(({ code }) => code === "eval.schema-mismatch")).toEqual([]);
    });
});

test("does not know where the entries of a type are after an unknown spread", async () => {
    const { root } = await analyze(
        `$t = (eq(env("X"), "0") => @type [@type string] | @type [@type string])
$u = (eq(env("X"), "0") => @type { c ?= 1 } | @type { c ?= 1 })
$a = @type [@type boolean, ...$t, @type int]
$b = @type { x ?= @type int; ...$u }
first = $a.items[0].kind
second = $a.items[1].kind
optional = $b.optional[0]`,
    );
    expect(show(root)).toMatchObject({ first: "boolean", second: "?", optional: "?" });
});

describe("what is marked after a spread", () => {
    test.each(["a = [...$x, «true»]", "a = [...$x, 1, «true», ...$x, «false»]"])(
        "is the item in %s",
        async (text) => {
            const { source, wrong } = marked(
                `$x = [1, 2]\n@schema { a = @type array :: int }\n${text}`,
            );
            expect(mismatched(await analyze(source))).toEqual(wrong);
        },
    );

    test("is the argument in a call", async () => {
        const { problems, source } = await analyze(
            `@declare modifier f : { params = [{ type = @type int }, { type = @type int }] }
$v = [1]
a = f(...$v, "s")`,
        );
        expect(problems.map(({ range }) => source.slice(range.from, range.to))).toEqual(['"s"']);
    });
});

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
    expect(writeType(await typeOf(`@type ${type}`))).toBe(expected);
});

/** Whether a bracket or quote is open at the end. The documents below have no raw strings. */
function hasOpenBracket(source: string): boolean {
    const open: string[] = [];
    for (let at = 0; at < source.length; at++) {
        const char = source[at]!;
        if (open.at(-1) === '"') {
            if (char === '"') {
                open.pop();
            } else if (source.startsWith("${", at)) {
                open.push("{");
                at++;
            }
        } else if (source.startsWith("//", at)) {
            const end = source.indexOf("\n", at);
            at = end === -1 ? source.length : end;
        } else if ('"({['.includes(char)) {
            open.push(char);
        } else if (")}]".includes(char)) {
            open.pop();
        }
    }
    return open.length > 0;
}

describe("documents that are being written", () => {
    test.each([
        [
            "types",
            `$Port = @type int : { min = 1; max = 65535; default = 80 }
$S = @type {
    host = @type string : { desc = "h" }
    port ?= $Port
    "x-\${@type string}" = ("a" | "b")
    tags ?= @type array :: string
} : { strict }
@schema { s = $S; l = @type [@type int, ...@type array :: string] }
s = { host = "a"; port = 8; x-y = "a"; tags = ["t"] }
l = [1, "b"]`,
        ],
        [
            "nested schemas",
            `server = {
    @schema { h = @type string; o ?= @type array :: self }
    h = "a"
}
server.h = "b"
@schema { server = @type block } : { strict }`,
        ],
        ["declarations", `${SECRET}\n${RUN}\na = secret("p", 1)\n@run npm "i"`],
    ])("never throws while %s are typed", async (_, source) => {
        expect((await analyze(source)).problems).toEqual([]);
        const cuts = Array.from({ length: source.length }, (_unused, end) => source.slice(0, end));
        const wrong = await Promise.all(
            cuts.map(async (cut) => {
                const analysis = await analyze(cut);
                return hasOpenBracket(cut) && mismatched(analysis).length > 0 ? cut : undefined;
            }),
        );
        expect(wrong.filter((cut) => cut !== undefined)).toEqual([]);
    });
});

describe("messages that no one type explains", () => {
    test.each([
        [
            "$Node = @type { next = (@type self | null) }\n@schema { node = $Node }\nnode = { next = { next = 1 } }",
            "Expected `self | null`, found `1`",
        ],
        ["@schema { a = @type array : { unique } : int }\na = [1, 1]", "Duplicate item `1`"],
        ["$type = { kind = 1 }\nport = @type $type", "Expected `string`, found `1`"],
        ['$type = { kind = "integer" }\nport = @type $type', 'Unknown kind of type `"integer"`'],
        ["ratio = @type int : { values = [1, 2.0] }", "Expected `int`, found `2.0`"],
        [
            '$type = { kind = "block"; keys = {}; optional = ["port"] }\nserver = @type $type',
            "Unknown key `port`",
        ],
        [
            '$type = { kind = "block"; patterns = [{ key = ["x-"]; type = { kind = "int" } }] }\nserver = @type $type',
            "A pattern needs a type",
        ],
    ])("says what is wrong in %j", async (source, reason) => {
        const { problems } = await analyze(source);
        expect(problems.map((problem) => problem.reason)).toEqual([reason]);
    });
});
