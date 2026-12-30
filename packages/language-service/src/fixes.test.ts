import { BconfError } from "bconfjs/core";
import { describe, expect, test } from "vitest";
import { applyEdits, type Problem } from "@bconf/language-service";
import { evaluate } from "../test/compare.ts";
import { analyze } from "../test/helpers.ts";

const FILES = {
    "base.bconf": "$port = 1\nserver.host = 'h'\n@export { $port }",
};

async function errors(source: string): Promise<Problem[]> {
    const { problems } = await analyze(source, FILES);
    return problems.filter(({ code }) => !code.startsWith("lint."));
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
        ['a = lowr("X")', 'a = lower("X")'],
        ['a = @imprt "./base.bconf"', 'a = @import "./base.bconf"'],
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

    test("say what else could be wrong with a function that is not known", async () => {
        expect(await explain("a = foo(1)")).toEqual(["Unknown modifier `foo`", undefined, []]);
        expect(await explain("a = lowr(1)")).toEqual([
            "Unknown modifier `lowr`",
            "Did you mean `lower`?",
            [],
        ]);
    });

    test.each(["$port = 1\na = $prot", "b = { a = 1; $x = 1 }\na = $x"])(
        "do not call the variable in %j unused",
        async (source) => {
            expect((await analyze(source)).problems).toHaveLength(1);
        },
    );
});

function errorsOf(problems: readonly Problem[]): string[] {
    return problems.filter(({ severity }) => severity === "error").map(({ reason }) => reason);
}

/**
 * Applies the first fix with a title, and checks that it solves its problem without making an
 * error, and that `bconfjs` accepts the result if nothing else is wrong.
 *
 * @param isProvided Whether `bconfjs` has every function that the result calls
 */
async function apply(source: string, title: string, isProvided = true): Promise<string> {
    const before = (await analyze(source, FILES)).problems;
    const problem = before.find(({ fixes }) => fixes?.some((fix) => fix.title === title));
    expect(problem, `${title}: ${before.map(({ reason }) => reason).join()}`).toBeDefined();
    const fix = problem?.fixes?.find((other) => other.title === title);
    const fixed = applyEdits(source, fix?.edits ?? []);

    const after = (await analyze(fixed, FILES)).problems;
    const count = (problems: readonly Problem[]): number =>
        problems.filter(({ code, reason }) => code === problem?.code && reason === problem.reason)
            .length;
    // One declaration can solve this for several calls.
    expect(count(after)).toBeLessThan(count(before));
    expect(errorsOf(before)).toEqual(expect.arrayContaining(errorsOf(after)));
    if (isProvided && errorsOf(after).length === 0) {
        const env = { A: "1" };
        expect(await evaluate(fixed, FILES, { env })).not.toBeInstanceOf(BconfError);
    }
    return fixed;
}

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
    test.each([
        ["Declare foo", "a = foo()", "@declare modifier foo\na = foo()"],
        ["Declare foo", "a = foo(1)", "@declare modifier foo : {} : any\na = foo(1)"],
        [
            "Declare foo",
            "a = foo()\nb = foo(1, 'x')",
            "@declare modifier foo : {} : any\na = foo()\nb = foo(1, 'x')",
        ],
        ["Declare @bar", "@bar", "@declare directive bar : { returns = @type void }\n@bar"],
        [
            "Declare @bar",
            "@bar 1",
            "@declare directive bar : { returns = @type void } : any\n@bar 1",
        ],
        [
            "Declare @bar",
            "@bar now 1",
            "@declare directive bar : { returns = @type void } : (@type word | @type any)\n@bar now 1",
        ],
        ["Declare @bar", "a = @bar", "@declare directive bar\na = @bar"],
        [
            "Declare @bar",
            "@bar\na = @bar",
            "@declare directive bar : { discardable = true }\n@bar\na = @bar",
        ],
        [
            "Declare foo",
            "@bconf { version = '0.7' }\na = foo(1)",
            "@bconf { version = '0.7' }\n@declare modifier foo : {} : any\na = foo(1)",
        ],
    ])("%s in %j", async (title, source, expected) => {
        expect(await apply(source, title, false)).toBe(expected);
    });

    test("writes three quotes around a string with several lines", async () => {
        const source = 'a = "x\ny\nz"\nb = 1';
        expect(await apply(source, "Use three quotes")).toBe('a = """x\ny\nz"""\nb = 1');
    });
});
