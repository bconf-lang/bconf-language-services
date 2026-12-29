import { BconfError } from "bconfjs/core";
import { describe, expect, test } from "vitest";
import type { Analysis, Kind, Value } from "@bconf/language-service";
import { compare, evaluate, type Actual } from "../test/compare.ts";
import { analyze, listProblems, readPath, show } from "../test/helpers.ts";

const ALL_KINDS: Kind[] = ["string", "int", "float", "boolean", "null", "array", "block"];

/** The root as plain data. A document that is used here has no errors. */
async function root(source: string, files?: Record<string, string>): Promise<unknown> {
    const analysis = await analyze(source, files);
    expect(errors(analysis)).toEqual([]);
    return show(analysis.root);
}

function errors(analysis: Analysis): string[] {
    return listProblems(analysis).filter((problem) => problem.startsWith("error"));
}

async function valueAt(source: string, path: string): Promise<Value> {
    return (await analyze(source)).get(readPath(path)).value;
}

/** What `a = <expression>` gives: the value, or its kinds if it is not known. */
async function result(expression: string): Promise<unknown> {
    const analysis = await analyze(`a = ${expression}`);
    expect(errors(analysis)).toEqual([]);
    const { value } = analysis.get(readPath("a"));
    return value.kind === "unknown" ? unknown(...value.kinds) : show(value);
}

function unknown(...kinds: Kind[]): string {
    return `unknown ${kinds.toSorted().join(" ")}`;
}

const ANY = unknown(...ALL_KINDS);
const STRING = unknown("string");
const INT = unknown("int");
const FLOAT = unknown("float");
const BOOLEAN = unknown("boolean");
const NUMBER = unknown("int", "float");

describe("values that are partly unknown", () => {
    test.each([
        ['{ a = env("A"); b = 1 }', { a: "?", b: 1 }],
        ['[1, env("A"), 3]', [1, "?", 3]],
        ['{ a = { b = [env("A")] } }', { a: { b: ["?"] } }],
    ])("keeps what is known around it: %s", async (expression, expected) => {
        expect(await result(expression)).toEqual(expected);
    });

    test("reads a known key and counts a known length", async () => {
        const source =
            '$a = { x = env("A"); y = 1 }\nb = $a.y\nc = len([env("A")])\nd = { e = env("A"); f = 1 }\ng = ref("d.f")';
        expect(await root(source)).toMatchObject({ b: 1, c: 1, g: 1 });
    });

    test.each([
        ['env("A")', STRING],
        ['env("A", "b")', STRING],
        ['env(env("A"))', STRING],
        ['"${env("A")}"', STRING],
        ['"x${env("A")}y"', STRING],
        ['"""${env("A")}"""', STRING],
        ["x()", ANY],
        ["x(1, 2)", ANY],
        ["@x", ANY],
    ])("knows the kinds of %s", async (expression, kinds) => {
        const analysis = await analyze(`a = ${expression}`);
        const { value } = analysis.get(readPath("a"));
        expect(value.kind === "unknown" && unknown(...value.kinds)).toBe(kinds);
    });

    test("has unknown kinds for what a resolver of unknown condition gives", async () => {
        expect(await result("(x() => 1 | 2)")).toBe(INT);
        expect(await result('(x() => 1 | "a")')).toBe(unknown("int", "string"));
        expect(await result('(x() => env("A") | null)')).toBe(unknown("string", "null"));
    });

    test("spreads an unknown block over what was set before it", async () => {
        const analysis = await analyze("a = 1\n...x()\nb = 2");
        expect(analysis.root.isComplete).toBe(false);
        expect(analysis.get(readPath("a"))).toMatchObject({
            exists: "yes",
            value: { kind: "unknown" },
        });
        expect(show(analysis.get(readPath("b")).value)).toBe(2);
        expect(analysis.get(readPath("c")).exists).toBe("maybe");
    });

    test("is complete if only values are unknown", async () => {
        const analysis = await analyze('a = env("A")\nb = x()');
        expect(analysis.root.isComplete).toBe(true);
        expect(analysis.get(readPath("c")).exists).toBe("no");
    });

    test("may have a key that only one branch sets", async () => {
        const analysis = await analyze("a = (x() => { b = 1 } | { c = 2 })");
        expect(analysis.get(readPath("a.b")).exists).toBe("maybe");
        expect(analysis.get(readPath("a.c")).exists).toBe("maybe");
    });

    test("may have any key after a spread that can be of something unknown", async () => {
        const analysis = await analyze("...(x() => { a = 1 } | y())");
        expect(analysis.get(readPath("a")).exists).toBe("maybe");
        expect(analysis.root.isComplete).toBe(false);
    });

    test("may overwrite any key with a dynamic one", async () => {
        const analysis = await analyze('a = 1\n"${env("K")}" = 2\nb = 3');
        expect(errors(analysis)).toEqual([]);
        expect(analysis.root.isComplete).toBe(false);
        expect(analysis.get(readPath("a"))).toMatchObject({
            exists: "yes",
            value: { kind: "unknown" },
        });
        expect(show(analysis.get(readPath("b")).value)).toBe(3);
        expect(analysis.get(readPath("z")).exists).toBe("maybe");
    });

    test("uses a known dynamic key", async () => {
        expect(await root('$k = "a"\n"${$k}_b" = 1')).toEqual({ a_b: 1, $k: "a" });
    });

    test.each([
        ["[...x(), 2]", undefined],
        ["[1, ...x()]", undefined],
        ['[...[env("A")], 2]', 2],
        ["(x() => [1])", 1],
    ])("knows the length of %s only if it can", async (expression, length) => {
        const value = await valueAt(`a = ${expression}`, "a");
        expect(value.kind).toBe("array");
        expect(value.kind === "array" ? value.length : null).toBe(length);
    });

    test("reads the items that are certain around an unknown spread", async () => {
        const analysis = await analyze("a = [1, ...x(), 2]");
        expect(show(analysis.get(readPath("a.0")).value)).toBe(1);
        expect(analysis.get(readPath("a.0")).exists).toBe("yes");
        expect(analysis.get(readPath("a.5")).exists).toBe("maybe");
    });

    test("does not count from the end of an array with an unknown length", async () => {
        const analysis = await analyze("a = [1, ...x(), 2]");
        expect(analysis.get(readPath("a.-1"))).toMatchObject({
            exists: "maybe",
            value: { kind: "unknown" },
        });
    });

    test.each([
        ["a.-1", 3],
        ["a.-3", 1],
        ["a.2", 3],
    ])("reads %s", async (path, expected) => {
        expect(show(await valueAt("a = [1, 2, 3]", path))).toBe(expected);
    });

    test("does not have an index before the first item", async () => {
        const analysis = await analyze("a = [1]");
        expect(analysis.get(readPath("a.-2")).exists).toBe("no");
        expect(analysis.get(readPath("a.1")).exists).toBe("no");
    });

    test("writes through a negative index", async () => {
        expect(await root('a = [1, env("A")]\na[-1] = 2\na[-2] = 3')).toEqual({ a: [3, 2] });
    });
});

/** Like `show`, but with what a value can be if it is not known. */
function showKinds(value: Value): unknown {
    if (value.kind === "unknown") {
        return `?${value.kinds.join()}`;
    }
    return value.kind === "block"
        ? Object.fromEntries(
              value.keys().map((name) => {
                  const entry = value.get({ type: "key", name });
                  return [entry.exists === "yes" ? name : `${name}?`, showKinds(entry.value)];
              }),
          )
        : show(value);
}

describe("a spread of one of a few blocks", () => {
    const IS_PROD = 'eq(env("A"), "1")';

    test.each<[string, unknown]>([
        [`a = 1\n...(${IS_PROD} => { b = 2 } | {})\nc = 3`, { a: 1, "b?": 2, c: 3 }],
        [`a = 1\n...(${IS_PROD} => { a = 2 } | {})`, { a: "?int" }],
        [`a = "x"\n...(${IS_PROD} => { a = 2 } | { a = 3; b = 4 })`, { a: "?int", "b?": 4 }],
        [`a = "x"\n...(${IS_PROD} => { a = 2 } | { a = 2 })`, { a: 2 }],
        [`...(${IS_PROD} => { a.b = 1 } | {})\na.c = 2`, { a: { "b?": 1, c: 2 } }],
        [
            `a.b = 1\n...(${IS_PROD} => { a = { d = 1 } } | {})\na.c = 2`,
            { a: { "b?": 1, "d?": 1, c: 2 } },
        ],
        [`...(${IS_PROD} => { a = 1 } | {})\na ?= 2\nb = defined("a")`, { a: "?int", b: true }],
        [
            `$p = { a = 1 }\n$q = (${IS_PROD} => $p | {})\n...$q\nb = keys($q)`,
            { "a?": 1, b: "?array" },
        ],
        [
            `$p = (${IS_PROD} => (eq(env("B"), "1") => { a = 1 } | { b = 1 }) | {})\n...$p`,
            { "a?": 1, "b?": 1 },
        ],
    ])("keeps what is known in %j", async (source, expected) => {
        const analysis = await analyze(source);
        expect(errors(analysis)).toEqual([]);
        expect(analysis.root.isComplete).toBe(true);
        expect(showKinds(analysis.root)).toEqual(expected);
        for (const [A, B] of [
            ["1", "1"],
            ["1", "0"],
            ["0", "0"],
        ] as const) {
            // oxlint-disable-next-line no-await-in-loop -- there are only three
            const actual = await evaluate(source, {}, { env: { A, B } });
            expect(actual).not.toBeInstanceOf(BconfError);
            expect(compare(analysis, actual as Actual).wrong).toEqual([]);
        }
    });

    test("finds what is wrong whichever one it is", async () => {
        const source = `@schema { port = @type int }\nport = "x"\n...(${IS_PROD} => { debug = true } | {})\na = ref("prot")`;
        expect(errors(await analyze(source))).toEqual([
            'error eval.schema-mismatch "x"',
            "error eval.undefined-key prot",
        ]);
    });
});

describe("numbers", () => {
    test.each([
        ["9223372036854775807", 9223372036854775807n],
        ["-9223372036854775808", -9223372036854775808n],
        ["9007199254740993", 9007199254740993n],
        ["9007199254740991", 9007199254740991],
        ["1_000", 1000],
        ["-0", 0],
    ])("keeps the exact value of %s", async (source, expected) => {
        expect(await valueAt(`a = ${source}`, "a")).toEqual({ kind: "int", value: expected });
    });

    test.each([
        ["1.5", "1.5"],
        ["8e3", "8000.0"],
        ["1e-7", "0.0000001"],
        ["-0.0", "0.0"],
    ])("keeps %s a float", async (source, text) => {
        const value = await valueAt(`a = ${source}`, "a");
        expect(value.kind).toBe("float");
        expect(await result(`string(${source})`)).toBe(text);
    });

    test.each([
        ["eq(9007199254740993, 9007199254740992.0)", false],
        ["gt(9007199254740993, 9007199254740992.0)", true],
        ["eq(9223372036854775807, 9223372036854775807)", true],
        ["string(9223372036854775807)", "9223372036854775807"],
    ])("compares and converts exact values: %s", async (expression, expected) => {
        expect(await result(expression)).toBe(expected);
    });
});

describe("built-in modifiers with known arguments", () => {
    test.each<[string, unknown]>([
        ["string(42)", "42"],
        ["string(+17)", "17"],
        ["string(true)", "true"],
        ["string(null)", "null"],
        ['string("a")', "a"],
        ['number("42")', 42],
        ['number("42.0")', "42.0"],
        ["number(true)", 1],
        ["int(3.9)", 3],
        ["int(-3.9)", -3],
        ['int("42")', 42],
        ["int(false)", 0],
        ["float(5)", "5.0"],
        ['float("5")', "5.0"],
        ["float(true)", "1.0"],
        ['bool("false")', false],
        ["bool(0.0)", false],
        ["bool(-1)", true],
        ["bool(null)", false],
        ["eq(1, 1.0)", true],
        ['eq(1, "1")', false],
        ["eq({ a = 1 }, { a = 1 })", false],
        ["eq([1], [1])", false],
        ["lt(1, 1.5)", true],
        ["lt(2, 2.0)", false],
        ["gt(1.5, 1)", true],
        ["not(true)", false],
        ["all(...[true, true], true)", true],
        ["all(true, false)", false],
        ["some(...[false], true)", true],
        ["some(false, false)", false],
        ['coalesce(null, "a", "b")', "a"],
        ["coalesce(null, false, true)", false],
        ['contains("hello world", "world")', true],
        ['contains("hello", "x")', false],
        ["contains([1.0, 2.0], 1)", true],
        ["contains([{}], {})", false],
        ['len("👍")', 1],
        ["len([1, [2, 3]])", 2],
        ["keys({ b = 1; a = 2; $c = 3 })", ["a", "b"]],
        ["keys({})", []],
        ["values({ b = 1; a = { c } })", [{ c: true }, 1]],
        [
            'entries({ b = 1; a = "x" })',
            [
                ["a", "x"],
                ["b", 1],
            ],
        ],
        ['trim("  a  ")', "a"],
        ['trim("  a  ", "start")', "a  "],
        ['trim("  a  ", "end")', "  a"],
        ['lower("ΟΔΟΣ")', "οδος"],
        ['upper("straße")', "STRASSE"],
        ["min(3, 1.5, 2)", "1.5"],
        ["min(1, 1.0)", 1],
        ["max(3, 1.5, 2)", 3],
        ["max(1.0, 1)", "1.0"],
        ["clamp(5, 1.0, 10)", 5],
        ["clamp(25, 1, 10.0)", "10.0"],
        ["clamp(0, 1, 10)", 1],
    ])("%s", async (expression, expected) => {
        expect(await result(expression)).toEqual(expected);
    });
});

describe("built-in modifiers with unknown arguments", () => {
    test.each<[string, string]>([
        ['ref(env("A"))', ANY],
        ['defined(env("A"))', BOOLEAN],
        ["string(x())", STRING],
        ['number(env("A"))', NUMBER],
        ["number(x())", NUMBER],
        ['int(env("A"))', INT],
        ['float(env("A"))', FLOAT],
        ['bool(env("A"))', BOOLEAN],
        ["eq(x(), 1)", BOOLEAN],
        ["lt(x(), 1)", BOOLEAN],
        ["gt(1, x())", BOOLEAN],
        ["not(x())", BOOLEAN],
        ["all(true, x())", BOOLEAN],
        ["some(false, x())", BOOLEAN],
        ["all(...x())", BOOLEAN],
        ['contains(x(), "a")', BOOLEAN],
        ['contains("a", x())', BOOLEAN],
        ["contains([x()], 1)", BOOLEAN],
        ["len(x())", INT],
        ['len(env("A"))', INT],
        ['len("a${env("A")}")', INT],
        ["len([...x()])", INT],
        ['trim(env("A"))', STRING],
        ['trim(" a ", env("S"))', STRING],
        ['lower(env("A"))', STRING],
        ['upper(env("A"))', STRING],
        ["min(x(), 1)", NUMBER],
        ["max(1, x())", NUMBER],
        ["clamp(x(), 1, 2)", NUMBER],
        ["coalesce(null, x())", unknown(...ALL_KINDS.filter((kind) => kind !== "null"))],
    ])("%s is %s", async (expression, expected) => {
        expect(await result(expression)).toBe(expected);
    });

    // coalesce() never returns null.
    test("coalesce(x(), 1) is not null", async () => {
        const expected = unknown(...ALL_KINDS.filter((kind) => kind !== "null"));
        expect(await result("coalesce(x(), 1)")).toBe(expected);
    });

    test.each([
        ["keys(x())"],
        ["values(x())"],
        ["entries(x())"],
        ["keys({ ...x(); a = 1 })"],
        ["values({ ...x(); a = 1 })"],
        ["entries({ ...x(); a = 1 })"],
    ])("%s is an array of unknown length", async (expression) => {
        const value = await valueAt(`a = ${expression}`, "a");
        if (value.kind === "unknown") {
            expect(value.kinds).toEqual(["array"]);
        } else {
            expect(value.kind === "array" && value.length).toBeUndefined();
            expect(value.kind).toBe("array");
        }
    });
});

describe("built-in modifiers with partly unknown arguments", () => {
    test.each<[string, unknown]>([
        ["len([x(), x()])", 2],
        ['keys({ b = x(); a = env("A") })', ["a", "b"]],
        ['values({ b = 1; a = env("A") })', ["?", 1]],
        ['entries({ a = env("A") })', [["a", "?"]]],
        ["coalesce(1, x())", 1],
        ["coalesce(null, [x()])", ["?"]],
        ["contains([x(), 1], 1)", true],
        ["eq([x()], 1)", false],
        ["eq({ ...x() }, x())", false],
    ])("%s", async (expression, expected) => {
        expect(await result(expression)).toEqual(expected);
    });

    // One argument decides the result, whatever the other one turns out to be.
    test.each([
        ["all(false, x())", false],
        ["some(x(), true)", true],
    ])("%s is decided", async (expression, expected) => {
        expect(await result(expression)).toBe(expected);
    });
});

describe("copies", () => {
    test("are not changed with the original, or the other way around", async () => {
        const source = "$a = { b = { c = 1 } }\n$d = $a\n$d.b.c = 2\n$a.e = 3\nf = $a\ng = $d";
        expect(await root(source)).toMatchObject({
            f: { b: { c: 1 }, e: 3 },
            g: { b: { c: 2 } },
        });
    });

    test.each([
        "$a = [{ c = 1 }]\n$d = [...$a]\n$d[0].c = 2\nf = $a",
        "$a = { x = [{ c = 1 }] }\n$d = values($a)\n$d[0][0].c = 2\nf = $a.x",
        'a = [{ c = 1 }]\n$d = ref("a")\n$d[0].c = 2\nf = ref("a")',
        "$a = [{ c = 1 }]\nb = { ...{ x = $a } }\nb.x[0].c = 2\nf = $a",
    ])("are independent in %s", async (source) => {
        expect(await root(source)).toMatchObject({ f: [{ c: 1 }] });
    });

    test("are independent if parts are unknown", async () => {
        const source = "$a = { b = x(); ...x() }\n$d = $a\n$d.c = 1\nf = $a.c ";
        const analysis = await analyze("$a = { b = x() }\n$d = $a\n$d.b = 1\nf = $a.b");
        expect(errors(analysis)).toEqual([]);
        expect(analysis.get(readPath("f")).value.kind).toBe("unknown");
        const second = await analyze(source);
        expect(second.get(readPath("f")).value.kind).toBe("unknown");
    });

    test("do not have the variables of a block", async () => {
        const source = "$a = { $v = 1; k = 2 }\n$b = $a\nc = coalesce(null, $a)";
        const analysis = await analyze(source);
        const variables = (path: string): string[] => {
            const { value } = analysis.get(readPath(path));
            return value.kind === "block" ? value.variables() : [];
        };
        expect(variables("$a")).toEqual(["$v"]);
        expect(variables("$b")).toEqual([]);
    });

    test("keep their variables if coalesce returns a block", async () => {
        const source = 'c = coalesce(null, { $v = 1 })\n$d = ref("c")';
        expect(await root(source)).toEqual({ c: { $v: 1 }, $d: {} });
    });
});

describe("resolvers", () => {
    test.each<[string, unknown]>([
        ["(true => 1 | 2)", 1],
        ["(false => 1 | 2)", 2],
        ["(false => 1 | true => 2 | 3)", 2],
        ["(1 | x() => 2)", 1],
        ["(false => x() | 2)", 2],
        ["((true => false | true) => 1 | 2)", 2],
        ["(| false => 1 | (false => 2 | 3))", 3],
    ])("takes the branch of %s", async (expression, expected) => {
        expect(await result(expression)).toEqual(expected);
    });

    test.each<[string, string]>([
        ["(x() => 1 | false => 2 | 3)", INT],
        ['(x() => "a" | "b")', STRING],
    ])("cannot tell what %s gives", async (expression, expected) => {
        expect(await result(expression)).toBe(expected);
    });

    test("takes the only branch that can give a value", async () => {
        // If the condition is false, the resolver fails, so there is no other result.
        expect(await result("(x() => 1)")).toBe(1);
        expect(await result("(false => 1 | x() => 2)")).toBe(2);
    });

    test("does not take a later branch after one that is certain", async () => {
        expect(await result("(x() => 1 | true => 2 | 3)")).toBe(INT);
    });
});

describe("?=", () => {
    test.each<[string, unknown]>([
        ["a = 1\na ?= 2", 1],
        ["a ?= 2", 2],
        ["a = null\na ?= 2", null],
        ['a = env("A")\na ?= 2', "?"],
        ["a = x()\na ?= nope()", "?"],
    ])("after a certain or no assignment: %j", async (source, expected) => {
        expect(show(await valueAt(source, "a"))).toEqual(expected);
    });

    // Either the earlier statement or this one has set the key.
    test.each([
        "...(x() => { a = 1 } | {})\na ?= 2",
        "...x()\na ?= 2",
        '"${env("K")}" = 1\na ?= 2',
    ])("certainly sets the key in %j", async (source) => {
        const analysis = await analyze(source);
        expect(analysis.get(readPath("a")).exists).toBe("yes");
    });

    test("certainly sets a key in a variable that may have had it", async () => {
        const analysis = await analyze("$a = { ...x() }\n$a.b ?= 1\nc = $a.b");
        expect(analysis.get(readPath("$a.b")).exists).toBe("yes");
    });

    test.each(["...x()\na ?= 2", "$a = { ...x() }\n$a.b ?= 1\nc = $a.b"])(
        "is no mistake after an unknown spread: %j",
        async (source) => {
            expect(errors(await analyze(source))).toEqual([]);
        },
    );
});

describe("ref() and defined()", () => {
    test.each<[string, unknown]>([
        ['a = defined("b")\nb = 1', { a: false, b: 1 }],
        ['b = null\na = defined("b")', { a: true, b: null }],
        ['b = 1\na = ref("b")\nb = 2', { a: 1, b: 2 }],
        [
            '$v = 3\na = ref("$v")\nc = defined("$v")\nd = defined("$w")',
            { a: 3, c: true, d: false, $v: 3 },
        ],
        ['a = defined("a")', { a: false }],
        ['b.c = [1]\na = ref("b.c[-1]")\nd = defined("b.c[5]")', { b: { c: [1] }, a: 1, d: false }],
    ])("see what is set at the time: %j", async (source, expected) => {
        expect(await root(source)).toEqual(expected);
    });

    test("do not know what an unknown spread may have set", async () => {
        const analysis = await analyze('...x()\na = defined("b")\nc = ref("d")');
        expect(errors(analysis)).toEqual([]);
        expect(analysis.get(readPath("a")).value).toMatchObject({
            kind: "unknown",
            kinds: ["boolean"],
        });
        expect(analysis.get(readPath("c")).value.kind).toBe("unknown");
    });

    test("know a key that was set after an unknown spread", async () => {
        const source = '...x()\nb = 1\na = defined("b")\nc = ref("b")';
        const analysis = await analyze(source);
        expect(show(analysis.get(readPath("a")).value)).toBe(true);
        expect(show(analysis.get(readPath("c")).value)).toBe(1);
    });

    test("say nothing certain about a key that only may exist", async () => {
        const analysis = await analyze('...(x() => { b = 1 } | {})\na = defined("b")');
        expect(analysis.get(readPath("a")).value).toMatchObject({
            kind: "unknown",
            kinds: ["boolean"],
        });
    });

    test("read a block as it was before the statement", async () => {
        expect(await root('p = [80]\np = [...ref("p"), 443]')).toEqual({ p: [80, 443] });
    });
});

describe("imports", () => {
    test("has unknown keys of a file that needs permission", async () => {
        const analysis = await analyze('a = 1\n...@import "https://example.com/a.bconf"\nb = 2');
        expect(analysis.root.isComplete).toBe(false);
        expect(analysis.get(readPath("a")).value.kind).toBe("unknown");
        expect(show(analysis.get(readPath("b")).value)).toBe(2);
        expect(analysis.get(readPath("z")).exists).toBe("maybe");
    });

    test("has what the file has", async () => {
        const files = { "x.bconf": 'a = env("A")\nb = 1\n$c = 2\n@export { $c }' };
        const source = '$x = @import "./x.bconf"\nd = $x.b\ne = $x.$c\nf = $x.a';
        expect(await root(source, files)).toMatchObject({ d: 1, e: 2, f: "?" });
    });

    test("has unknown values where a file has a syntax error", async () => {
        const analysis = await analyze('...@import "./x.bconf"\nb = 2', { "x.bconf": "a = " });
        expect(show(analysis.get(readPath("b")).value)).toBe(2);
        expect(analysis.get(readPath("a")).value.kind).toBe("unknown");
    });
});

describe("arrays with an unknown length", () => {
    test.each(["$x[-1] = 9", "$x = $x\n$x[-1] = 9"])("%j can change any item", async (write) => {
        const analysis = await analyze(`$x = [1, ...x()]\n${write}\ny = $x[0]\nz = upper($x[0])`);
        expect(analysis.get(readPath("y"))).toMatchObject({
            exists: "yes",
            value: { kind: "unknown" },
        });
        expect(analysis.problems.filter(({ severity }) => severity === "error")).toEqual([]);
    });
});

test("a block in the result of a modifier keeps its variables when it changes", async () => {
    const source = "$x = values({ a = { $v = 1 } })\n$x[0].b = 2\ny = $x[0].$v";
    const analysis = await analyze(source);
    expect(show(analysis.get(readPath("y")).value)).toBe(1);
    expect(analysis.problems).toEqual([]);
});

test.each([
    // The value of `a` is the text `"${ref(ref("a"))}"`, which reads `a` again.
    ["once", '"\\"\\${ref(ref(\\"a\\"))}\\""'],
    ["many times", `"\\"${'\\${ref(ref(\\"a\\"))}'.repeat(50)}\\""`],
])("ends with a `ref()` that reads itself %s", async (_, value) => {
    const analysis = await analyze(`a = ${value}\nx = ref(ref("a"))`);
    expect(analysis.get(readPath("x")).value.kind).toBe("unknown");
});
