// What is known about a value that depends on a condition, wherever it is used. Each document is also
// evaluated for every condition, which has to agree with it.

import { describe, expect, test } from "vitest";
import { summarizeValue, writeEntry, type Analysis } from "@bconf/language-service";
import { compare, evaluate } from "../test/compare.ts";
import { analyze, listProblems, readPath } from "../test/helpers.ts";

const A = 'eq(env("A"), "1")';
const B = 'eq(env("B"), "1")';
const CONFIGS = `$prod = { port = 443; host = "a"; limits = { cpu = 2 } }
$dev = { port = 80; limits = { cpu = 1; mem = 5 } }
$config = (${A} => $prod | $dev)
`;
const FILES = {
    "prod.bconf": "port = 443\nhost = 'a'\n$x = 1\n@export { $x }",
    "dev.bconf": "port = 80\n$x = 2\n@export { $x }",
};
const IMPORTS = `$config = (${A} => @import "./prod.bconf" | @import "./dev.bconf")\n`;

function read(analysis: Analysis, path: string): string {
    const { exists, value } = analysis.get(readPath(path));
    return `${summarizeValue(value)}${exists === "yes" ? "" : ` ${exists}`}`;
}

/** @returns For how many of the conditions the document can be evaluated */
async function countValid(source: string, analysis: Analysis, files = {}): Promise<number> {
    const all = [
        { A: "1", B: "1" },
        { A: "1", B: "0" },
        { A: "0", B: "1" },
        { A: "0", B: "0" },
    ].map(async (env) => {
        const actual = await evaluate(source, files, { env });
        if (!("root" in actual)) {
            return 0;
        }
        expect(compare(analysis, actual).wrong).toEqual([]);
        return 1;
    });
    return (await Promise.all(all)).reduce<number>((sum, count) => sum + count, 0);
}

describe("reading a value that depends on a condition", () => {
    test.each([
        ["a key of both", `${CONFIGS}a = $config.port`, "443 | 80"],
        ["a key in a key", `${CONFIGS}a = $config.limits.cpu`, "2 | 1"],
        ["the same value", `$x = (${A} => { p = 1 } | { p = 1 })\na = $x.p`, "1"],
        ["ref()", `x = (${A} => { p = 1 } | { p = "s" })\na = ref("x.p")`, '1 | "s"'],
        ["defined()", `x = (${A} => { p = 1 } | { p = 2 })\na = defined("x.p")`, "true"],
        ["defined() of one", `x = (${A} => { p = 1 } | {})\na = defined("x.p")`, "boolean"],
        ["defined() of none", `x = (${A} => { p = 1 } | {})\na = defined("x.q")`, "false"],
        ["an item", `$x = (${A} => [1] | [2, 3])\na = $x[0]`, "1 | 2"],
        ["the last item", `$x = (${A} => [1] | [2, 3])\na = $x[-1]`, "1 | 3"],
        ["one of two lengths", `$x = (${A} => [1] | [2, 3])\na = len($x)`, "1 | 2"],
        ["the length", `$x = (${A} => [1] | [2])\na = len($x)`, "1"],
        ["a condition in another", `$x = (${A} => 1 | (${B} => 2 | 3))\na = $x`, "1 | 2 | 3"],
        ["a block in an item", `b = [(${A} => { p = 1 } | { p = 2 })]\na = ref("b[0].p")`, "1 | 2"],
        [
            "a part of a changed block",
            `${CONFIGS}$config.port = 1\na = $config.limits.cpu`,
            "2 | 1",
        ],
        ["a changed part", `${CONFIGS}$config.limits.cpu = 9\na = $config.limits.cpu`, "9"],
        ["coalesce()", `a = coalesce((${A} => 1 | null), 2)`, "1 | 2"],
        [
            "a block of coalesce()",
            `$x = coalesce((${A} => { p = 1 } | null), { p = 2 })\na = $x.p`,
            "1 | 2",
        ],
        ["many values", `a = (${A} => 1 | (${B} => "x" | null))`, '1 | "x" | null'],
        ["a block or something else", `a = (${A} => { p = 1 } | null)`, "block | null"],
        ["an import", `${IMPORTS}a = $config.port`, "443 | 80"],
        ["a variable of an import", `${IMPORTS}a = $config.$x`, "1 | 2"],
    ])("knows what %s can be", async (_, source, expected) => {
        const analysis = await analyze(source, FILES);
        expect(listProblems(analysis).filter((text) => text.startsWith("error "))).toEqual([]);
        expect(read(analysis, "a")).toBe(expected);
        expect(await countValid(source, analysis, FILES)).toBe(4);
    });

    test.each([
        ["a key of one", `${CONFIGS}a = $config.host`, '"a"'],
        ["an item of one", `$x = (${A} => [1] | [2, 3])\na = $x[1]`, "3"],
        ["a key of what can be null", `$x = (${A} => null | { p = 1 })\na = $x.p`, "1"],
    ])("knows the value of %s if it is there", async (_, source, expected) => {
        const analysis = await analyze(source);
        expect(analysis.problems.map(({ code }) => code)).toEqual(["lint.possibly-missing"]);
        expect(read(analysis, "a")).toBe(expected);
        expect(await countValid(source, analysis)).toBe(2);
    });

    test.each([
        ["a key", `${CONFIGS}a = $config.hots`, "hots", "Did you mean `host`?"],
        ["a key in a key", `${CONFIGS}a = $config.limits.cpus`, "cpus", "Did you mean `cpu`?"],
        [
            "ref()",
            `x = (${A} => { port = 1 } | {})\na = ref("x.prot")`,
            "prot",
            "Did you mean `port`?",
        ],
        ["an item", `$x = (${A} => [1] | [2, 3])\na = $x[2]`, "[2]", undefined],
        [
            "a changed block",
            `${CONFIGS}$config.port = 1\na = $config.hots`,
            "hots",
            "Did you mean `host`?",
        ],
        ["an import", `${IMPORTS}a = $config.prot`, "prot", "Did you mean `port`?"],
        ["what can be null", `$x = (${A} => null | { p = 1 })\na = $x.q`, "q", undefined],
    ])("reports %s that none of them has", async (_, source, marked, advice) => {
        const analysis = await analyze(source, FILES);
        expect(listProblems(analysis)).toEqual([`error eval.undefined-key ${marked}`]);
        expect(analysis.problems[0]?.advice).toBe(advice);
        expect(await countValid(source, analysis, FILES)).toBe(0);
    });

    test("only warns about a key while one of them is not known", async () => {
        expect(listProblems(await analyze(`$x = (x() => y() | { p = 1 })\na = $x.q`))).toEqual([
            "warning eval.unknown-modifier x",
            "warning eval.unknown-modifier y",
            "warning lint.possibly-missing q",
        ]);
    });

    test("says which values there are", async () => {
        const analysis = await analyze(`a = (${A} => 1 | (${B} => { p = 1 } | { q = 2 }))`);
        const { value } = analysis.get(readPath("a"));
        expect(value).toMatchObject({ kind: "unknown", kinds: ["int", "block"], isComplete: true });
        const [number, block, ...others] = value.kind === "unknown" ? value.options : [];
        expect(number).toEqual({ kind: "int", value: 1 });
        expect(block?.kind === "block" && block.keys()).toEqual(["p", "q"]);
        expect(others).toEqual([]);
        expect((await analyze("a = env('X')")).get(readPath("a")).value).toMatchObject({
            options: [],
            isComplete: false,
        });
    });
});

async function complete(marked: string): Promise<[string, string][]> {
    const offset = marked.indexOf("‸");
    const analysis = await analyze(marked.replace("‸", ""), FILES);
    return analysis
        .completionsAt(offset)
        .map(({ name, entry }) => [
            name,
            `${entry && summarizeValue(entry.value)}${entry?.exists === "maybe" ? "?" : ""}`,
        ]);
}

describe("names of a block that depends on a condition", () => {
    test.each([
        ["a variable", `${CONFIGS}a = $config.‸`],
        ["ref()", `${CONFIGS}config = $config\na = ref("config.‸")`],
    ])("completes the keys of both after %s", async (_, source) => {
        expect(await complete(source)).toEqual([
            ["port", "443 | 80"],
            ["host", '"a"?'],
            ["limits", "block"],
        ]);
    });

    test("completes them in a key, an import and what can be null", async () => {
        expect(await complete(`${CONFIGS}a = $config.limits.‸`)).toEqual([
            ["cpu", "2 | 1"],
            ["mem", "5?"],
        ]);
        expect(await complete(`${IMPORTS}a = $config.‸`)).toEqual([
            ["port", "443 | 80"],
            ["host", '"a"?'],
            ["$x", "1 | 2"],
        ]);
        expect(await complete(`$x = (${A} => null | { p = 1 })\na = $x.‸`)).toEqual([["p", "1"]]);
        expect(await complete(`$x = (x() => y() | { p = 1 })\na = $x.‸`)).toEqual([
            ["p", "unknown?"],
        ]);
    });

    test("finds where each of them is written", async () => {
        const source = `${CONFIGS}a = $config.port`;
        const analysis = await analyze(source);
        const occurrence = analysis.occurrences.findLast(({ role }) => role === "read");
        const starts = [source.indexOf("port = 443"), source.indexOf("port = 80")];
        expect(occurrence?.definitions.map(({ range }) => range.from)).toEqual(starts);
        const { steps } = analysis.trace(occurrence!);
        expect(steps.map(({ status, location }) => [status, location.range.from])).toEqual(
            starts.map((start) => ["possible", start]),
        );
    });

    test("knows that a variable in each of them is read", async () => {
        const source = `x = (${A} => { $v = 1 } | { $v = 2 })\na = ref("x.$v")`;
        const { variables } = await analyze(source);
        expect(variables.map(({ isRead }) => isRead)).toEqual([true, true]);
    });
});

describe("something that may not exist", () => {
    const TLS = `$prod = ${A}
$config = ($prod => { host = "a"; tls = 1 } | { host = "b" })
$maybe = ($prod => null | { p = 1 })
`;

    test.each([
        ["a key", "a = $config.tls", "tls", "Key `tls` does not exist if `$prod` is false"],
        [
            "a key of a changed copy",
            "$config.x = 1\na = $config.tls",
            "tls",
            "Key `tls` does not exist if `$prod` is false",
        ],
        [
            "a key that a spread may add",
            "b = { ...($prod => {} | { c = 1 }) }\na = ref('b.c')",
            "c",
            "Key `c` does not exist if `$prod` is true",
        ],
        [
            "a key in another condition",
            `a = (${B} => $config.tls | 1)`,
            "tls",
            "Key `tls` does not exist if `$prod` is false",
        ],
        [
            "a key in the wrong branch of another condition",
            `$b = (${B} => $config | { tls = 2 })\na = $b.tls`,
            "tls",
            "Key `tls` may not exist",
        ],
        ["what can be null", "a = $maybe.p", "p", "`$maybe` is `null` if `$prod` is true"],
        [
            "an item",
            "$items = ($prod => [1, 2] | [1])\na = $items[1]",
            "[1]",
            "Item `1` does not exist if `$prod` is false",
        ],
        [
            "a variable",
            "$b = ($prod => { $x = 1 } | {})\na = $b.$x",
            "$x",
            "Variable `$x` does not exist if `$prod` is false",
        ],
    ])("warns about %s", async (_, statements, marked, reason) => {
        const source = TLS + statements;
        const analysis = await analyze(source);
        const found = analysis.problems.filter(({ code }) => code === "lint.possibly-missing");
        expect(found.map((problem) => problem.reason)).toEqual([reason]);
        const { range, related, severity } = found[0]!;
        expect(source.slice(range.from, range.to)).toBe(marked);
        expect(related).toHaveLength(1);
        expect(severity).toBe("warning");
        await countValid(source, analysis);
    });

    test.each([
        ["in the same condition", "a = ($prod => $config.tls | 1)"],
        ["in the opposite one", "a = (not($prod) => 1 | $config.tls)"],
        ["in a condition with more", `a = (all($prod, ${B}) => $config.tls | 1)`],
        ["after defined()", 'c = $config\na = (defined("c.tls") => ref("c.tls") | 1)'],
        ["after defined() with a variable", 'a = (defined("$config.tls") => $config.tls | 1)'],
        ["after a default", "$config.tls ?= 2\na = $config.tls"],
        ["in defined()", 'c = $config\na = defined("c.tls")'],
        [
            "after comparing the length",
            "$l = ($prod => [1, 2] | [1])\na = (eq(len($l), 2) => $l[1] | 0)",
        ],
        ["after comparing with null", "a = (eq($maybe, null) => 1 | $maybe.p)"],
        ["in every branch", "a = $config.host"],
        ["of a block that is not known", "$x = x()\na = $x.p"],
        [
            "in the condition of a block",
            "a = ($prod => { b = $config.tls; c = { d = $config.tls } } | 1)",
        ],
    ])("does not warn about a key %s", async (_, statements) => {
        const analysis = await analyze(TLS + statements);
        expect(analysis.uncertainReads).toEqual([]);
        await countValid(TLS + statements, analysis);
    });
});

test("knows whether one of the branches is always used", async () => {
    const analysis = await analyze(
        `$a = ${A}\nb = ($a => 1 | not($a) => 2)\nc = ($a => 1 | ${B} => 2)\nd = ($a => 1 | 2)`,
    );
    expect(analysis.resolvers.map(({ isUnmatched }) => isUnmatched)).toEqual(["no", "maybe", "no"]);
    const found = analysis.problems.filter(({ code }) => code === "lint.no-fallback");
    expect(found).toHaveLength(1);
});

describe("a value that is wrong in one case", () => {
    const MAYBE = `$prod = ${A}
$name = ($prod => "a" | null)
`;

    test.each([
        ["an argument", "a = lower($name)", "$name", "Expected `string`, but this can be `null`"],
        [
            "an argument that is a resolver",
            'a = lower(($prod => 1 | "a"))',
            "1",
            "Expected `string`, found `1`",
        ],
        [
            "a spread",
            "a = { ...($prod => { b = 1 } | null) }",
            "null",
            "Expected `block`, found `null`",
        ],
        ["a spread in an array", "a = [...($prod => [1] | 2)]", "2", "Expected `array`, found `2`"],
        [
            "a condition",
            "$c = ($prod => 1 | true)\na = ($c => 1 | 2)",
            "$c",
            "Expected `boolean`, but this can be `1`",
        ],
        ["a value in a string", 'a = "${($prod => 1 | {})}"', "{}", "found `block`"],
        [
            "a key that is set",
            "$b = ($prod => {} | null)\n$b.c = 1",
            "c",
            "Cannot read key `c` of `null`",
        ],
    ])("reports %s", async (_, statements, marked, reason) => {
        const source = MAYBE + statements;
        const analysis = await analyze(source);
        const [problem, ...others] = analysis.problems.filter(
            ({ severity }) => severity === "error",
        );
        expect(others).toEqual([]);
        expect(problem?.reason).toContain(reason);
        expect(problem?.isConditional).toBe(true);
        expect(source.slice(problem!.range.from, problem!.range.to)).toBe(marked);
        expect(await countValid(source, analysis)).toBe(2);
    });

    test("says where the value is from", async () => {
        const source = `${MAYBE}a = lower($name)`;
        const [problem] = (await analyze(source)).problems;
        expect(problem?.related).toEqual([
            {
                reason: "The value is from here",
                range: { from: source.indexOf("null"), to: source.indexOf("null") + 4 },
            },
        ]);
    });

    test.each([
        ["in the same condition", 'a = ($prod => lower($name) | "")'],
        ["after comparing it", 'a = (eq($name, null) => "" | lower($name))'],
        ["after coalesce()", 'a = lower(coalesce($name, "b"))'],
        ["if only the kind is known", 'a = lower(env("A"))'],
    ])("does not report it %s", async (_, statements) => {
        const analysis = await analyze(MAYBE + statements);
        expect(analysis.problems.filter(({ severity }) => severity === "error")).toEqual([]);
        expect(await countValid(MAYBE + statements, analysis)).toBe(4);
    });
});

describe("mistakes in a branch", () => {
    test.each([
        ["a name", `a = (${A} => $nope | 1)`, "eval.undefined-variable $nope"],
        [
            "a name in the condition",
            `a = (${A} => 1 | $nope => 2 | 3)`,
            "eval.undefined-variable $nope",
        ],
        ["a wrong argument", `a = (${A} => lower(1) | 1)`, "eval.type-mismatch 1"],
        ["a wrong value", `$x = 1\na = (${A} => $x.y | 1)`, "eval.type-mismatch y"],
        ["ref()", `x = 1\na = (${A} => ref("y") | 1)`, "eval.undefined-key y"],
        ["a file", `a = (${A} => @import "./no.bconf" | {})`, 'eval.file-load-failed "./no.bconf"'],
    ])("reports %s, although the others can be used", async (_, source, expected) => {
        const analysis = await analyze(source);
        expect(listProblems(analysis)).toEqual([`error? ${expected}`]);
        expect(await countValid(source, analysis)).toBe(2);
    });

    test("says what was probably meant, and that this is why a variable is not used", async () => {
        const { problems } = await analyze(`$port = 1\na = (${A} => $prot | 1)`);
        expect(problems).toHaveLength(1);
        expect(problems[0]).toMatchObject({
            severity: "error",
            isConditional: true,
            advice: "Did you mean `$port`?",
        });
    });

    test.each([
        ["a branch that is never used", "a = (true => 1 | $nope)"],
        ["a default that is never used", "a = 1\na ?= $nope"],
        ["what the condition checks", `a = (defined("b") => ref("b") | 1)`],
        ["the arguments of a function that is not known", "@run { a = $nope }"],
    ])("does not report %s", async (_, source) => {
        const found = listProblems(await analyze(source));
        expect(found.filter((text) => text.includes("undefined"))).toEqual([]);
    });
});

describe("schemas", () => {
    const SCHEMA = `@schema {
    mode ?= ("dev" | "prod")
    port ?= @type int
    server ?= { port = @type int; name ?= @type string }
}
`;

    test.each([
        ["a value", `mode = (${A} => "prdo" | "dev")`, ['error? eval.schema-mismatch "prdo"'], 2],
        [
            "each value",
            `mode = (${A} => "prdo" | "dve")`,
            ['error eval.schema-mismatch "prdo"', 'error eval.schema-mismatch "dve"'],
            0,
        ],
        [
            "a value in a condition in another",
            `mode = (${A} => "dev" | (${B} => "prdo" | "prod"))`,
            ['error? eval.schema-mismatch "prdo"'],
            3,
        ],
        [
            "a key of a block",
            `server = (${A} => { port = "x" } | { port = 1 })`,
            ['error? eval.schema-mismatch "x"'],
            2,
        ],
        [
            "the key of each block",
            `server = (${A} => { port = "x" } | { port = "y" })`,
            ['error eval.schema-mismatch "x"', 'error eval.schema-mismatch "y"'],
            0,
        ],
        [
            "a block without a key",
            `server = (${A} => { name = "x" } | { port = 1 })`,
            ['error? eval.schema-mismatch { name = "x" }'],
            2,
        ],
        [
            "a value from somewhere else",
            `$x = { port = "x" }\nserver = (${A} => $x | { port = 1 })`,
            ['error? eval.schema-mismatch "x"'],
            2,
        ],
        [
            "a value that a spread adds",
            `...(${A} => { port = "x" } | {})`,
            ['error? eval.schema-mismatch "x"'],
            2,
        ],
        [
            "a key that is missing next to ones that may exist",
            `server = { ...(${A} => { name = "x" } | {}) }`,
            ["error eval.schema-mismatch server"],
            0,
        ],
        [
            "a kind that all of them have",
            `port = (${A} => "x" | "y")`,
            [`error eval.schema-mismatch (${A} => "x" | "y")`],
            0,
        ],
    ])("reports %s", async (_, statements, expected, valid) => {
        const source = SCHEMA + statements;
        const analysis = await analyze(source);
        expect(listProblems(analysis)).toEqual(expected);
        expect(await countValid(source, analysis)).toBe(valid);
    });

    test("does not mix the keys of two blocks", async () => {
        const source = `@schema { s = ({ kind = "a"; x = @type int } | { kind = "b"; y = @type int }) }\n`;
        const right = `${source}s = (${A} => { kind = "a"; x = 1 } | { kind = "b"; y = 1 })`;
        expect(listProblems(await analyze(right))).toEqual([]);
        const wrong = `${source}s = (${A} => { kind = "a"; x = 1 } | { kind = "b"; y = "no" })`;
        expect(listProblems(await analyze(wrong))).toEqual(['error? eval.schema-mismatch "no"']);
    });

    test("finds a deprecated value in a branch", async () => {
        const source = `@schema { a ?= @type int : { deprecated }; b ?= { c ?= @type int : { deprecated } } }
a = (${A} => 1 | 2)
b = (${A} => { c = 1 } | {})`;
        expect(listProblems(await analyze(source))).toEqual([
            "warning lint.deprecated a",
            "warning lint.deprecated c",
        ]);
    });
});

const either = (index: number): string =>
    `some(eq(env("C${index}"), "1"), eq(env("D${index}"), "1"))`;

describe("a block that is one of a few", () => {
    const TLS = `$prod = ${A}
$config = ($prod => { host = "a"; tls = 1 } | { host = "b" })
`;

    test.each([
        [
            "each of them",
            TLS,
            "$config",
            '| { // if $prod host = "a" tls = 1 } | { // otherwise host = "b" }',
        ],
        [
            "a changed copy",
            `${TLS}$config.host = "c"`,
            "$config",
            '| { // if $prod host = "c" tls = 1 } | { // otherwise host = "c" }',
        ],
        [
            "a key that a spread may add",
            `${TLS}a = { b = 1; ...($prod => { c = 2 } | {}) }`,
            "a",
            "| { // if $prod b = 1 c = 2 } | { // otherwise b = 1 }",
        ],
        [
            "more than two",
            `a = (${A} => { b = 1 } | ${B} => { c = 1 } | null)`,
            "a",
            `| { // if ${A} b = 1 } | { // if ${B} c = 1 } | null // otherwise`,
        ],
        [
            "one in another",
            `${TLS}a = ($prod => (${B} => { b = 1 } | { b = 2 }) | { b = 3 })`,
            "a",
            `| { // if $prod and ${B} b = 1 } | { // if $prod and not ${B} b = 2 } | { // otherwise b = 3 }`,
        ],
        [
            "arrays",
            `${TLS}a = ($prod => [1] | [2, 3])`,
            "a",
            "| [1] // if $prod | [2, 3] // otherwise",
        ],
        [
            "one of which nothing is known",
            `${TLS}a = ($prod => { b = 1 } | x())`,
            "a",
            "| { // if $prod b = 1 } | unknown // otherwise",
        ],
        [
            "what coalesce() returns",
            `${TLS}a = coalesce(($prod => { b = 1 } | null), { b = 2 })`,
            "a",
            "| { b = 1 } | { b = 2 }",
        ],
    ])("shows %s", async (_, source, path, expected) => {
        const text = writeEntry("a", (await analyze(source)).get(readPath(path)));
        expect(text.replace("a:", "").replaceAll(/\s+/g, " ").trim()).toBe(expected);
        await countValid(source, await analyze(source));
    });

    test("shows a copy that depends on the same condition once", async () => {
        const source = `${TLS}a = ($prod => $config | 1)\nb = ($prod => $config.tls | 2)`;
        const analysis = await analyze(source);
        expect(listProblems(analysis)).toEqual([]);
        expect(read(analysis, "b")).toBe("1 | 2");
        const { value } = analysis.get(readPath("a"));
        const [block, other, ...rest] = value.kind === "unknown" ? value.shapes : [];
        expect(block?.value.kind === "block" && block.value.keys()).toEqual(["host", "tls"]);
        expect(block?.branches).toMatchObject([{ condition: "$prod", isMet: true }]);
        expect(other?.branches).toMatchObject([{ condition: "$prod", isMet: false }]);
        expect(rest).toEqual([]);
        expect(await countValid(source, analysis)).toBe(4);
    });

    test("shows `null` in many conditions", async () => {
        const source = `$n = (${either(9)} => null | "x")
x = (${either(0)} => (${either(1)} => (${either(2)} => $n | 0) | 0) | 0)`;
        const analysis = await analyze(source);
        const occurrence = analysis.occurrenceAt(source.lastIndexOf("$n"));
        expect(writeEntry("$n", occurrence!.entry)).toBe('$n: null | "x"');
    });

    test("splits a block completely, also if it is not known what a condition means", async () => {
        const source = `$x = (x() => { a = 1; $v = 1 } | { b = 2 })
$y = (y($x) => $x | { ...$x; c = 3 })`;
        const { value } = (await analyze(source)).get([{ type: "variable", name: "$y" }]);
        const shapes = value.kind === "block" ? value.shapes : [];
        expect(shapes).toHaveLength(4);
        for (const { value: shape } of shapes) {
            expect(shape.kind === "block" && shape.shapes).toEqual([]);
            const names = shape.kind === "block" ? shape.keys() : [];
            expect(
                names.map(
                    (name) => shape.kind === "block" && shape.get({ type: "key", name }).exists,
                ),
            ).toEqual(names.map(() => "yes"));
        }
    });

    test("shows each of them, however many there are", async () => {
        const branches = Array.from(
            { length: 30 },
            (_, index) => `eq(env("A"), "${index}") => { k${index} = 1 }`,
        );
        const entry = (await analyze(`a = (${branches.join(" | ")})`)).get(readPath("a"));
        const text = writeEntry("a", entry);
        expect(text).toContain('| { // if eq(env("A"), "29")\n        k29 = 1\n    }');
        expect(text).not.toContain("?");
        expect(text).not.toContain("more");
    });

    test("shows many values below each other", async () => {
        const branches = Array.from({ length: 8 }, (_, i) => `eq(env("A"), "${i}") => "v${i}"`);
        const entry = (await analyze(`a = (${branches.join(" | ")})`)).get(readPath("a"));
        expect(writeEntry("a", entry)).toContain('| "v7" // if eq(env("A"), "7")');
    });

    test.each([
        ["another block", "{ b = $config }", "b:"],
        ["an array", "[1, $config]", "("],
    ])("shows the ones in %s", async (_, value, start) => {
        const entry = (await analyze(`${TLS}a = ${value}`)).get(readPath("a"));
        const text = writeEntry("a", entry).replaceAll(/\s+/g, " ");
        const shapes = '| { // if $prod host = "a" tls = 1 } | { // otherwise host = "b" }';
        expect(text).toContain(`${start} ${shapes}`);
    });

    test("says that there are more if conditions multiply them", async () => {
        const spreads = Array.from(
            { length: 20 },
            (_, i) => `...(eq(env("V${i}"), "1") => { k${i} = 1 } | {})`,
        );
        const start = performance.now();
        const entry = (await analyze(`a = { ${spreads.join("; ")} }`)).get(readPath("a"));
        expect(writeEntry("a", entry)).toContain("// and more");
        expect(performance.now() - start).toBeLessThan(2000);
    });
});

test("stays fast with many conditions", async () => {
    const lines = Array.from(
        { length: 2000 },
        (_, index) =>
            `$x = (${A} => $x | { k${index} = 1 })\n$x.a = ${index}\n$y = { ...$y; ...(${A} => { k${index} = 1 } | {}) }`,
    );
    const start = performance.now();
    const analysis = await analyze(`$x = {}\n$y = {}\n${lines.join("\n")}\na = $x.nope`);
    expect(analysis.problems).toBeDefined();
    expect(performance.now() - start).toBeLessThan(5000);
});
