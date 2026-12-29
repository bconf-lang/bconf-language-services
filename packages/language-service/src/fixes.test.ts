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
        // Other languages
        ["port: 80", "port = 80"],
        ["port:80", "port = 80"],
        ["port := 80", "port = 80"],
        ['"a b".c: 80', '"a b".c = 80'],
        ["s: { a: 1, b: 2 }", "s = { a = 1; b = 2 }"],
        ["s { a = 1 }", "s = { a = 1 }"],
        ["# it's (a comment\na = 1 ## b", "// it's (a comment\na = 1 // b"],
        ["a = 1,\nb = 2,", "a = 1\nb = 2"],
        ["a = [1; 2]", "a = [1, 2]"],
        ["a == 1", "a = 1"],
        ["a = tru", "a = true"],
        ["a = [yes, off, None]", "a = [true, false, null]"],
        ["a = dev", 'a = "dev"'],
        ["$dev = 1\na = dev", "$dev = 1\na = $dev"],
        ["dev = 1\na = dev", 'dev = 1\na = ref("dev")'],
        ["a = lower(B)", 'a = lower("B")'],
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
        // Quotes are always a possibility for a word.
        expect(problem?.fixes ?? []).toEqual(
            source.startsWith("a = port") ? [expect.anything()] : [],
        );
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
            ["`$x` is declared here, and only exists in this block: $x@6"],
        ]);
        expect(await explain("$port = 1\na = $prot")).toEqual([
            "Undefined variable `$prot`",
            "Did you mean `$port`?",
            ["`$port` is declared here: $port@0"],
        ]);
        expect(await explain("s = { port = 1; a = $port }")).toEqual([
            "Undefined variable `$port`. `port` is a key, and only variables can be used here",
            undefined,
            [],
        ]);
        expect(await explain("port = [1]\na = $port[0]")).toEqual([
            "Undefined variable `$port`",
            'Use `ref("port")` to read the key `port`',
            [],
        ]);
    });

    test("say what else could be wrong with a function that is not known", async () => {
        expect(await explain("a = foo(1)")).toEqual([
            "Unknown modifier `foo`",
            "If your application provides it, describe it with `@declare`",
            [],
        ]);
        expect(await explain("a = lowr(1)")).toEqual([
            "Unknown modifier `lowr`",
            "Did you mean `lower`? If your application provides it, describe it with `@declare`",
            [],
        ]);
    });

    test.each(["$port = 1\na = $prot", "$port = 1\na = port", "b = { a = 1; $x = 1 }\na = $x"])(
        "do not call the variable in %j unused",
        async (source) => {
            expect((await analyze(source)).problems).toHaveLength(1);
        },
    );

    test("say what to write instead of an operator", async () => {
        expect(await explain("a = $b == 1")).toEqual([
            "Expected a newline or semicolon after the statement but found `=`",
            "There are no operators. Write `eq(a, b)` instead",
            [],
        ]);
        expect(await explain("$b = true\na = !$b")).toEqual([
            "Expected a value but found identifier `!`",
            "There are no operators. Write `not(a)` instead",
            [],
        ]);
        expect(await explain('a = "b" + "c"')).toEqual([
            "Expected a newline or semicolon after the statement but found identifier `+`",
            'There are no operators. To join text, write `"${a}${b}"`',
            [],
        ]);
    });
});
