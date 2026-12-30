import { BconfError } from "bconfjs/core";
import { describe, expect, test } from "vitest";
import type { Problem } from "@bconf/language-service";
import { applyEdits } from "@bconf/language-service/editor";
import { applyFix, evaluate } from "../test/compare.ts";
import { analyze } from "../test/helpers.ts";

const FILES = {
    "base.bconf": "$port = 1\nserver.host = 'h'\n@export { $port }",
};

async function errors(source: string): Promise<readonly Problem[]> {
    return (await analyze(source, FILES)).problems;
}

/** The document after a fix, which has to be valid. */
async function apply(source: string, title: string): Promise<string> {
    return applyFix({ source, title, files: FILES, find: errors });
}

/** The document after the first fix of each problem, one after the other. */
async function fixAll(source: string): Promise<string> {
    let text = source;
    for (let round = 0; round < 10; round += 1) {
        // oxlint-disable-next-line no-await-in-loop -- each one is for the text after the last one
        const [problem] = await errors(text);
        if (problem === undefined) {
            return text;
        }
        text = applyEdits(text, problem.fixes?.[0]?.edits ?? []);
    }
    return `not fixed: ${text}`;
}

describe("the first fix", () => {
    test.each([
        // Names
        ["$port = 1\na = $prot", "$port = 1\na = $port"],
        ['$port = 1\na = "${$prot}"', '$port = 1\na = "${$port}"'],
        ["$Port = 1\na = $port", "$Port = 1\na = $Port"],
        ["$s = { port = 1 }\na = $s.prot", "$s = { port = 1 }\na = $s.port"],
        ["$s = { $port = 1 }\na = $s.port", "$s = { $port = 1 }\na = $s.$port"],
        ['s = { port = 1 }\na = ref("s.prot")', 's = { port = 1 }\na = ref("s.port")'],
        ['$b = @import "./base.bconf"\na = $b.$prot', '$b = @import "./base.bconf"\na = $b.$port'],
        ["port = 1\na = $port", 'port = 1\na = ref("port")'],
        ["port = 1\ns = { a = $port }", 'port = 1\ns = { a = ref("port") }'],
        ["s = { port = 1 }\na = $s.port", 's = { port = 1 }\na = ref("s.port")'],
        ['port = 1\na = "${$port}"', 'port = 1\na = "${ref("port")}"'],
        ['@import "./base.bconf"', '...@import "./base.bconf"'],
        // Schemas
        [
            '@schema { a = ("dev" | "prod") }\na = "prd"',
            '@schema { a = ("dev" | "prod") }\na = "prod"',
        ],
        ["@schema { port = @type int }\nprot = 1", "@schema { port = @type int }\nport = 1"],
    ])("of %j is valid", async (source, expected) => {
        expect(await errors(source)).not.toEqual([]);
        const fixed = await fixAll(source);
        expect(fixed).toBe(expected);
        expect(await evaluate(fixed, FILES)).not.toBeInstanceOf(BconfError);
    });
});

describe("no fix", () => {
    test.each([
        "a = $x",
        '...@import "https://example.com/a.bconf"\na = $x',
        "$a1 = 1\nb = $a2",
        "$database = 1\na = $host",
        "$s = [1]\na = $s[4]",
        "a = 1 + 2",
        "a = (eq(1, 1) && true => 1 | 2)",
        "a = b c",
        "/* a */",
        "a = port\n",
        "server = [1]\na = $server[0]",
        '@schema { a = ("dev" | "prod") }\na = "other"',
        '$s = { "a\\nb" = 1 }\na = $s."a\\nc"',
    ])("of %j is a guess that is too bad", async (source) => {
        const [problem] = await errors(source);
        expect(problem).toBeDefined();
        expect(problem?.fixes ?? []).toEqual([]);
    });
});

/** The only problem: what is wrong, what to do about it, and the places that it names. */
async function explain(source: string): Promise<[string, string | undefined, string[]]> {
    const [problem, ...others] = await errors(source);
    expect(others).toEqual([]);
    const places = problem?.related.map(
        ({ reason, range }) => `${reason}: ${source.slice(range.from, range.to)}@${range.from}`,
    );
    return [problem!.reason, problem!.advice, places!];
}

describe("explanations", () => {
    test("say where a name is that cannot be used", async () => {
        expect(await explain("b = { $x = 1 }\na = $x")).toEqual([
            "Undefined variable `$x`",
            undefined,
            ["`$x` only exists in this block: $x@6"],
        ]);
        expect(await explain("$port = 1\na = $prot")).toEqual([
            "Undefined variable `$prot`",
            "Did you mean `$port`?",
            ["`$port` is declared here: $port@0"],
        ]);
        expect(await explain("s = { port = 1; a = $port }")).toEqual([
            "Undefined variable `$port`",
            undefined,
            ["`port` is a key, not a variable: port@6"],
        ]);
        expect(await explain("port = [1]\na = $port[0]")).toEqual([
            "Undefined variable `$port`",
            'Did you mean `ref("port")`?',
            [],
        ]);
    });
});

function schema(type: string): string {
    return `@schema { s = { ${type} } }\n`;
}

describe("a fix that adds missing keys", () => {
    const two = schema("port = @type int; host = @type string");

    test.each([
        ["Add port", `${schema("port = @type int")}s = {}`, "s = { port = 0 }"],
        ["Add 2 missing keys", `${two}s = {}`, 's = { port = 0; host = "" }'],
        ["Add host", `${two}s = { port = 1 }`, 's = { port = 1; host = "" }'],
        ["Add host", `${two}s = { port = 1; }`, 's = { port = 1; host = "" }'],
        ["Add host", `${two}s = {\n  port = 1\n}`, 's = {\n  port = 1\n  host = ""\n}'],
        [
            "Add host",
            `${two}s = {\n\tport = 1 // the port\n}`,
            's = {\n\tport = 1 // the port\n\thost = ""\n}',
        ],
        ["Add 2 missing keys", `${two}s = {\n}`, 's = {\n    port = 0\n    host = ""\n}'],
        ["Add mode", `${schema('mode = @type ("a" | "b")')}s = {}`, 's = { mode = "a" }'],
        ["Add port", `${schema("port = @type int : { default = 80 }")}s = {}`, "s = { port = 80 }"],
        ["Add port", `${schema("port = @type int : { min = 1024 }")}s = {}`, "s = { port = 1024 }"],
        [
            "Add tls",
            `${schema("tls = { cert = @type string; on ?= @type boolean; level = @type float }")}s = {}`,
            's = { tls = { cert = ""; level = 0.0 } }',
        ],
    ])("%s in %j", async (title, source, expected) => {
        const fixed = await apply(source, title);
        expect(fixed.slice(fixed.indexOf("s = {", fixed.indexOf("\n")))).toBe(expected);
    });

    test.each([
        ["", "port = 0\n"],
        ["a = 1", "a = 1\nport = 0"],
        ["a = 1\n", "a = 1\nport = 0\n"],
    ])("adds them to the root of %j", async (rest, expected) => {
        const start = "@schema { port = @type int }\n";
        expect(await apply(`${start}${rest}`, "Add port")).toBe(`${start}${expected}`);
    });

    test("keeps the line breaks of the file", async () => {
        const source = `${two}s = {\n    port = 1\n}`.replaceAll("\n", "\r\n");
        expect(await apply(source, "Add host")).toBe(
            source.replace("port = 1", 'port = 1\r\n    host = ""'),
        );
    });

    test("comes after renaming the key that was probably meant", async () => {
        const { problems } = await analyze(`${two}s = { prot = 1 }`);
        expect(problems.map(({ fixes }) => fixes?.map(({ title }) => title))).toEqual([
            ["Rename prot to port", "Add 2 missing keys"],
        ]);
    });
});

describe("other fixes", () => {
    test("removes a key that a schema does not have", async () => {
        const source = "@schema { a = @type int } : { strict }\na = 1\nextra = 2";
        expect(await apply(source, "Remove extra")).toBe(
            "@schema { a = @type int } : { strict }\na = 1",
        );
    });

    test("writes three quotes around a string with several lines", async () => {
        const source = 'a = "x\ny\nz"\nb = 1';
        expect(await apply(source, "Use three quotes")).toBe('a = """x\ny\nz"""\nb = 1');
    });
});
