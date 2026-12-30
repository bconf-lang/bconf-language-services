import { BconfError } from "bconfjs/core";
import { describe, expect, test } from "vitest";
import { evaluate } from "../test/compare.ts";
import { analyze, createHost, listProblems } from "../test/helpers.ts";
import { Workspace, type Problem } from "./index.ts";

type Files = Record<string, string>;

async function problems(source: string, files?: Files): Promise<string[]> {
    return listProblems(await analyze(source, files));
}

/** Whether a problem makes the document invalid whatever its conditions are. */
function isCertainError({ severity, isConditional }: Problem): boolean {
    return severity === "error" && isConditional !== true;
}

describe("undefined names", () => {
    test.each([
        ["a = $nope", "error eval.undefined-variable $nope"],
        ["a = $nope.b", "error eval.undefined-variable $nope"],
        ['a = "x ${$nope} y"', "error eval.undefined-variable $nope"],
        ["a = [...$nope]", "error eval.undefined-variable $nope"],
        ["a = lower($nope)", "error eval.undefined-variable $nope"],
        ["a = $b\n$b = 1", "error eval.undefined-variable $b"],
        ["$a = { x = $a }", "error eval.undefined-variable $a"],
        ["$a = [$a]", "error eval.undefined-variable $a"],
    ])("reports the variable in %j", async (source, expected) => {
        expect(await problems(source)).toContain(expected);
        expect((await problems(source)).filter((p) => p.startsWith("error"))).toEqual([expected]);
    });

    test("does not see a variable of another block", async () => {
        const source = "a = { $v = 1; b = $v }\nc = $v";
        expect(await problems(source)).toEqual(["error eval.undefined-variable $v"]);
    });

    test("does not see the variable of a sibling block", async () => {
        const source = "a = { $v = 1; b = $v }\nc = { d = $v }";
        expect(await problems(source)).toEqual(["error eval.undefined-variable $v"]);
    });

    test("sees the variables of the blocks around it", async () => {
        expect(await problems("$v = 1\na = { b = { c = $v } }")).toEqual([]);
    });

    test.each([
        ["$a = { b = 1 }\nc = $a.d", "d"],
        ["$a = [1]\nc = $a[1]", "[1]"],
        ["$a = [1]\nc = $a[-2]", "[-2]"],
    ])("reports the missing part of %j", async (source, marked) => {
        const found = (await problems(source)).filter((p) => p.startsWith("error"));
        expect(found).toEqual([`error eval.undefined-key ${marked}`]);
    });

    test.each([
        ["$a = { b = 1 }\nc = $a.$b", "$b"],
        ["$a = { $v = 1 }\n$b = $a\nc = $b.$v", "$v"],
    ])("reports the variable that the block of %j does not have", async (source, marked) => {
        const found = (await problems(source)).filter((p) => p.startsWith("error"));
        expect(found).toEqual([`error eval.undefined-variable ${marked}`]);
    });

    test("reports a key that ref() does not find", async () => {
        const found = await problems('a = ref("b")');
        expect(found).toEqual(["error eval.undefined-key b"]);
        expect(await problems('a = { b = 1 }\nc = ref("a.d.e")')).toEqual([
            "error eval.undefined-key d",
        ]);
        expect(await problems('$a = "b"\nc = ref("${$a}")')).toEqual([
            'error eval.undefined-key "${$a}"',
        ]);
    });

    test.each(['a = ref("b..c")', 'a = defined("")'])(
        "reports the bad path in %j",
        async (source) => {
            const [found, ...rest] = await problems(source);
            expect(found).toMatch(/^error eval\.invalid-key /);
            expect(rest).toEqual([]);
        },
    );

    test("reports one mistake only once", async () => {
        const source = "$c = $nope\nd = $c.x\ne = len($c)\nf = [...$c]";
        const found = (await problems(source)).filter((p) => p.startsWith("error"));
        expect(found).toEqual(["error eval.undefined-variable $nope"]);
    });

    test.each(["items[1.0]", "items[01]", "items[]", 'items["1"]', "items[$index]", "other[01]"])(
        "reports the index in %s only once",
        async (path) => {
            const source = `items = ["a"]\n${path} = "c"\nx = ref("items[0]")\ny = ref("other[0]")`;
            const found = await problems(`other = [1]\n${source}`);
            expect(found.map((problem) => problem.split(" ")[1])).toEqual(["syntax.unexpected"]);
            // Nobody can tell what it was meant to be.
            const [first, ...rest] = await problems(`new${path.slice(5)} = 1\nx = ref("new[0]")`);
            expect(first).toContain("syntax.unexpected");
            expect(rest).toEqual([]);
        },
    );
});

describe("wrong types", () => {
    test.each([
        ['$s = "x"\na = $s.b', "eval.type-mismatch"],
        ["$b = {}\na = $b[0]", "eval.type-mismatch"],
        ["$n = null\na = $n.b", "eval.type-mismatch"],
        ['a = "x"\na.b = 1', "eval.type-mismatch"],
        ["a = null\na.b.c = 1", "eval.type-mismatch"],
        ["a = 1\na[0] = 1", "eval.type-mismatch"],
        ["a = [1]\na[1] = 2", "eval.undefined-key"],
        ["$a = [1]\na = { ...$a }", "eval.type-mismatch"],
        ["$a = {}\na = [...$a]", "eval.type-mismatch"],
        ['a = [..."x"]', undefined],
        ["$s = 1\na = [...$s]", "eval.type-mismatch"],
        ["$a = {}\na = min(...$a)", "eval.type-mismatch"],
        ['a = ("x" => 1 | 2)', undefined],
        ["$c = 1\na = ($c => 1 | 2)", "eval.type-mismatch"],
        ["$c = null\na = ($c => 1 | 2)", "eval.type-mismatch"],
        ['a = "${{}}"', undefined],
        ['$b = {}\na = "${$b}"', "eval.type-mismatch"],
        ['$b = []\na = "${$b}"', "eval.type-mismatch"],
        ['$b = {}\n"${$b}" = 1', "eval.type-mismatch"],
        ["a = (false => 1)", "eval.resolver-no-match"],
        ['"${$e}" = 1', "eval.undefined-variable"],
        ['$e = ""\n"${$e}" = 1', "syntax.empty-key|eval.invalid-key"],
    ])("reports %j", async (source, code) => {
        const found = (await problems(source)).filter((p) => p.startsWith("error"));
        expect(found).toHaveLength(1);
        if (code !== undefined) {
            expect(found[0]).toMatch(new RegExp(`^error (${code.replaceAll(".", "\\.")}) `));
        }
    });

    test.each([
        ['$s = "x"\na = { ...$s }', "$s"],
        ["$c = 1\na = ($c => 1 | 2)", "$c"],
        ['$b = {}\na = "${$b}"', "${$b}"],
    ])("marks the value in %j", async (source, marked) => {
        const found = (await problems(source)).find((p) => p.startsWith("error"));
        expect(found?.endsWith(` ${marked}`) || found?.endsWith(` ...${marked}`)).toBe(true);
    });
});

describe("arguments of built-ins", () => {
    test.each([
        "env(1)",
        'env("A", 1)',
        'lt("a", 1)',
        "gt(1, null)",
        "not(1)",
        "all(1)",
        "some(null)",
        "contains(1, 1)",
        'contains("a", 1)',
        "len({})",
        "len(1)",
        "keys([])",
        "values(1)",
        'entries("")',
        "trim(1)",
        'trim("a", 1)',
        "lower(null)",
        "upper(1)",
        'min(1, "2")',
        "max(true)",
        'clamp(1, "a", 2)',
    ])("%s has the wrong type", async (expression) => {
        const found = await problems(`a = ${expression}`);
        expect(found).toHaveLength(1);
        expect(found[0]).toMatch(/^error eval\.type-mismatch /);
    });

    test.each([
        "env()",
        'env("a", "b", "c")',
        "string({})",
        "string([])",
        "number(null)",
        "number({})",
        "int(null)",
        "float([])",
        "bool({})",
        "string()",
        "string(1, 2)",
        "number()",
        'number(" 42 ")',
        'number("x")',
        'int("3.14")',
        'int("12px")',
        'float("3.14abc")',
        'bool("yes")',
        'bool("")',
        "eq(1)",
        "eq(1, 1, 1)",
        "lt(1)",
        "gt()",
        "not()",
        "all()",
        "some()",
        "coalesce()",
        "coalesce(null, null)",
        'contains("a")',
        "len()",
        "keys()",
        "keys({}, {})",
        "values()",
        "entries()",
        'trim("a", "all")',
        "trim()",
        "lower()",
        'upper("a", "b")',
        "min()",
        "max()",
        "clamp(1, 2)",
        "clamp(1, 2, 0)",
    ])("%s is not accepted", async (expression) => {
        const found = await problems(`a = ${expression}`);
        expect(found).toHaveLength(1);
        expect(found[0]).toMatch(/^error eval\.invalid-argument /);
    });

    test.each(["int(1e300)", 'int("9223372036854775808")', "int(-1e300)"])(
        "%s is out of range",
        async (expression) => {
            const found = await problems(`a = ${expression}`);
            expect(found).toHaveLength(1);
            expect(found[0]).toMatch(/^error /);
        },
    );

    test.each([
        ["eq(x(), 1, 1)", "eval.invalid-argument"],
        ["lt(x(), 'a')", "eval.type-mismatch"],
        ["len(x(), x())", "eval.invalid-argument"],
        ["not(string(x()))", "eval.type-mismatch"],
        ['keys(env("A"))', "eval.type-mismatch"],
        ["min(len(x()), 'a')", "eval.type-mismatch"],
    ])("reports the definite mistake in %s", async (expression, code) => {
        const found = (await problems(`a = ${expression}`)).filter((p) => p.startsWith("error"));
        expect(found).toHaveLength(1);
        expect(found[0]).toContain(code);
    });

    test.each(["ref(1)", "defined(1)"])("%s has the wrong type", async (expression) => {
        const found = await problems(`a = ${expression}`);
        expect(found).toEqual([expect.stringMatching(/^error eval\.type-mismatch /)]);
    });

    test.each(["ref()", 'ref("a", "b")', "defined()"])("%s is not accepted", async (expression) => {
        const found = await problems(`a = ${expression}`);
        expect(found).toEqual([expect.stringMatching(/^error eval\.invalid-argument /)]);
    });

    // These fail whatever the unknown argument is.
    test.each(["clamp(x(), 2, 1)", 'trim(env("A"), "all")'])(
        "reports the definite mistake in %s",
        async (expression) => {
            const found = (await problems(`a = ${expression}`)).filter((p) =>
                p.startsWith("error"),
            );
            expect(found).toEqual([expect.stringMatching(/^error eval\.invalid-argument /)]);
        },
    );

    test("marks the argument of the wrong type", async () => {
        expect(await problems('a = lt(1, "b")')).toEqual(['error eval.type-mismatch "b"']);
    });

    test("checks the items of a spread argument", async () => {
        const found = await problems('$a = [1, "b"]\nc = min(...$a)');
        expect(found).toHaveLength(1);
        expect(found[0]).toMatch(/^error eval\.type-mismatch /);
    });
});

describe("arguments of built-in directives", () => {
    test.each([
        ["a = @import", "eval.invalid-argument"],
        ["a = @import 1", "eval.type-mismatch"],
        ['a = @import "./x.bconf" 1', "eval.type-mismatch"],
        ['a = @import "./x.bconf" {} {}', "eval.invalid-argument"],
        ['a = @import "./x.bconf" { bad = 1 }', "eval.invalid-argument|eval.invalid-key"],
        ['a = @import "./x.bconf" { optional = 1 }', "eval.invalid-argument"],
        ['a = @import "ftp://example.com/a.bconf"', "eval.invalid-import"],
        ["@export", "eval.invalid-argument"],
        ["@export { a = 1 }", "eval.invalid-argument|eval.invalid-key"],
        ["$a = {}\n@export { $a.b }", "eval.invalid-argument|eval.invalid-key"],
        ["@export { $nope }", "eval.undefined-variable"],
        ["@bconf", "eval.invalid-argument"],
        ["@bconf 1", "eval.type-mismatch"],
        ["@bconf { foo = 1 }", "eval.invalid-argument|eval.invalid-key"],
        ["@bconf { version = 1 }", "eval.invalid-argument"],
        ['@bconf { version = "99.0" }', "eval.unsupported-version"],
        ['@bconf { version = "x" }', "eval.invalid-argument|eval.unsupported-version"],
        ['@import "./x.bconf"', "eval\\.[a-z-]+"],
    ])("reports %j", async (source, code) => {
        const found = (await problems(source, { "x.bconf": "" })).filter((p) =>
            p.startsWith("error"),
        );
        expect(found).toHaveLength(1);
        expect(found[0]).toMatch(new RegExp(`^error (${code}) `));
    });

    test.each([
        ['$o = { optional = true }\n...@import "./nope.bconf" $o', []],
        ['$o = { optional = false }\n...@import "./nope.bconf" $o', ["eval.file-load-failed"]],
        ['$o = { bad = true }\n...@import "./x.bconf" $o', ["eval.invalid-argument"]],
        ['...@import "./nope.bconf" x()', []],
        ['...@import "./nope.bconf" { optional = x() }', []],
        ['$o = { version = "99.0" }\n@bconf { ...$o }', ["eval.unsupported-version"]],
        ["@bconf x()", []],
    ])("reads the options in %j", async (source, codes) => {
        const { problems: found } = await analyze(source, { "x.bconf": "" });
        const errors = found.filter(isCertainError);
        expect(errors.map(({ code }) => code)).toEqual(codes);
    });

    test.each([
        "@bconf",
        "@bconf {} {}",
        "@bconf 1.0",
        "@bconf null",
        "@bconf foo",
        "@bconf { version = 1.5 }",
        '@bconf { version = "0.7"; other = 1 }',
        ...["0.6", "0.7", "0.7.0", "0.7.1", "0.7.2", "0.8", "1"].map(
            (version) => `@bconf { version = "${version}" }`,
        ),
        "a = @import",
        "a = @import foo",
        "a = @import [1]",
        'a = @import "./x.bconf" foo',
        'a = @import "./x.bconf" {} {}',
        'a = @import "./x.bconf" { optional = "yes" }',
        'a = @import "./x.bconf" { other = 1 }',
        'a = @import "ftp://example.com/a.bconf"',
        'a = @import "file://computer/a.bconf"',
        "@export",
        "@export {} {}",
        "@export foo",
        "@export 1.0",
        "@export null",
        "@export [1]",
        '@export "a"',
        "@export { a = 1 }",
        "@export { ...{} }",
        "$a = {}\n@export { $a.b }",
        "@export { $a = 1; $a.b = 2 }",
    ])("says the same as bconfjs about %s", async (source) => {
        const files = { "x.bconf": "" };
        const actual = await evaluate(source, files);
        const { problems: found } = await analyze(source, files);
        const errors = found.filter(isCertainError);
        // The messages and what they mark are our own.
        expect(errors.map(({ code }) => code)).toEqual(
            actual instanceof BconfError ? [actual.code] : [],
        );
    });

    const VERSIONS = 'Expected `"0.7" | "0.7.0" | "0.7.1"`';

    test.each([
        ["@bconf", "Expected 1 argument, found 0", "@bconf"],
        ["@bconf {} {}", "Expected 1 argument, found 2", "@bconf"],
        ["@bconf 1.0", "Expected `block`, found `1.0`", "1.0"],
        ["@bconf null", "Expected `block`, found `null`", "null"],
        ["@bconf foo", "Expected `block`, found `foo`", "foo"],
        ["@bconf { version = 1.5 }", "Expected `string`, found `1.5`", "1.5"],
        ['@bconf { version = "0.7"; other = 1 }', "Unknown option `other`", "other"],
        ['@bconf { version = "0.8" }', `${VERSIONS}, found \`"0.8"\``, '"0.8"'],
        ["a = @import", "Expected 1 or 2 arguments, found 0", "@import"],
        ["a = @import foo", "Expected `string`, found `foo`", "foo"],
        ["a = @import [1]", "Expected `string`, found `array`", "[1]"],
        ['a = @import "./x.bconf" foo', "Expected `block`, found `foo`", "foo"],
        ['a = @import "./x.bconf" {} {}', "Expected 1 or 2 arguments, found 3", "@import"],
        ['a = @import "./x.bconf" { optional = 1 }', "Expected `boolean`, found `1`", "1"],
        ['a = @import "./x.bconf" { other = 1 }', "Unknown option `other`", "other"],
        ["@export", "Expected 1 argument, found 0", "@export"],
        ["@export [1]", "Expected `block`, found `array`", "[1]"],
        ['@export "a"', 'Expected `block`, found `"a"`', '"a"'],
        ["@export { a = 1 }", "Only variables can be exported", "a = 1"],
        ["$a = {}\n@export { $a.b }", "Cannot export a part of a variable", "$a.b"],
    ])("says what is wrong with %s", async (source, reason, text) => {
        const { problems: found } = await analyze(source, { "x.bconf": "" });
        expect(
            found
                .filter(isCertainError)
                .map((problem) => [
                    problem.reason,
                    source.slice(problem.range.from, problem.range.to),
                ]),
        ).toEqual([[reason, text]]);
    });

    test("says what option was probably meant", async () => {
        const { problems: found } = await analyze('@bconf { versio = "0.7" }');
        expect(found.map(({ reason, advice }) => [reason, advice])).toEqual([
            ["Unknown option `versio`", "Did you mean `version`?"],
        ]);
    });

    test.each([
        ['$o = { other = env("A") }\n@bconf $o', "Unknown option `other`"],
        ['a = @import [env("A")]', "Expected `string`, found `array`"],
        ['...@import "./x.bconf" { optional = 1; ...x() }', undefined],
    ])("reports what is certain about %s", async (source, reason) => {
        const { problems: found } = await analyze(source, { "x.bconf": "" });
        const errors = found.filter(isCertainError);
        expect(errors.map((problem) => problem.reason)).toEqual(
            reason === undefined ? [] : [expect.stringContaining(reason)],
        );
    });

    test.each(["", " { optional }"])(
        "reports an import of a file that is not UTF-8, as bconfjs does%s",
        async (options) => {
            const source = `$x = @import "./x.bconf"${options}\na = $x.b`;
            // It starts like UTF-16, and has a byte that is never in UTF-8.
            const files = { "x.bconf": Uint8Array.of(0xff, 0xfe, 0x61, 0) };
            const actual = await evaluate(source, files);
            expect(actual).toMatchObject({ code: "syntax.unexpected", reason: "Invalid UTF-8" });
            const { problems: found, imports } = await analyze(source, files);
            expect(found.map(({ code, reason }) => [code, reason])).toEqual([
                ["syntax.unexpected", "File `./x.bconf` is not valid UTF-8"],
            ]);
            expect(imports.map(({ status }) => status)).toEqual(["invalid"]);
        },
    );

    test("decodes the bytes of an imported file", async () => {
        const bytes = new TextEncoder().encode('\ufeff$v = "é😀"\n@export { $v }');
        const { problems: found, root } = await analyze('$x = @import "./x.bconf"\na = $x.$v', {
            "x.bconf": bytes,
        });
        expect(found).toEqual([]);
        expect(root.get({ type: "key", name: "a" }).value).toMatchObject({ value: "é😀" });
    });

    test("never reads the environment, whatever the name is", async () => {
        const source = 'a = env("__proto__")\nb = env("NOPE")\nc = lower(env("toString"))';
        expect(await problems(source)).toEqual([]);
    });

    // The argument of @export has to be a literal block.
    test("reports @export with a variable", async () => {
        const found = await problems("$a = {}\n@export $a");
        expect(found).toEqual([expect.stringMatching(/^error eval\.type-mismatch /)]);
    });

    test.each([
        '@bconf { version = "0.7" }',
        '@bconf { version = "0.7.0" }',
        '@bconf { version = env("V") }',
        '...@import "./x.bconf" { optional = false }',
        "@export { $a = 1; $b = $a; $b.c ?= 1 }\n",
    ])("accepts %j", async (source) => {
        const found = await problems(source, { "x.bconf": "" });
        expect(found.filter((p) => p.startsWith("error"))).toEqual(
            source.includes("$b.c") ? [expect.stringContaining("eval.type-mismatch")] : [],
        );
    });
});

describe("imports", () => {
    test("reports a file that does not exist, at its path", async () => {
        const found = await problems('a = @import "./nope.bconf"');
        expect(found).toEqual(['error eval.file-load-failed "./nope.bconf"']);
    });

    test("does not report an optional one", async () => {
        const found = await problems('a = @import "./nope.bconf" { optional }\nb = $a');
        expect(found.filter((p) => p.startsWith("error"))).toEqual([
            "error eval.undefined-variable $a",
        ]);
        expect(await problems('...@import "./nope.bconf" { optional }')).not.toContainEqual(
            expect.stringMatching(/^error/),
        );
    });

    test("has no follow-up mistakes after a missing file", async () => {
        const source = '$x = @import "./nope.bconf"\na = $x.b\nc = $x.$d\ne = len($x.f)';
        const found = (await problems(source)).filter((p) => p.startsWith("error"));
        expect(found).toEqual(['error eval.file-load-failed "./nope.bconf"']);
    });

    test("does not report a file that needs permission as a mistake", async () => {
        const source = '$x = @import "https://example.com/a.bconf"\na = $x.b.c';
        const found = await problems(source);
        expect(found.filter((p) => p.startsWith("error"))).toEqual([]);
        expect(found).toContainEqual(expect.stringContaining("import.not-loaded"));
    });

    test("reports a file that imports itself", async () => {
        const files = { "x.bconf": '...@import "./app.bconf"' };
        const found = await problems('...@import "./app.bconf"', files);
        expect(found).toEqual(['error eval.circular-file "./app.bconf"']);
    });

    test("does not report a missing file in a branch that is not taken", async () => {
        const source = 'a = (false => @import "./nope.bconf" | 1)';
        expect(await problems(source)).toEqual([]);
    });
});

describe("unknown modifiers and directives", () => {
    test("are warnings at their name", async () => {
        expect(await problems("a = foo(1)\nb = @bar x")).toEqual([
            "warning eval.unknown-modifier foo",
            "warning eval.unknown-directive @bar",
        ]);
    });

    test("are not reported in a branch that is not taken", async () => {
        expect(await problems("a = (false => foo() | false => @bar | 1)")).toEqual([]);
        expect(await problems("a = 1\na ?= foo()")).toEqual([
            "warning lint.already-set a ?= foo()",
        ]);
    });

    test("are cleared by a declaration anywhere in the document", async () => {
        const source = "a = foo()\n@bar\nb = { @declare modifier foo\n@declare directive bar }";
        expect(await problems(source)).toEqual([]);
    });

    test("are cleared by a declaration in an imported file", async () => {
        const files = {
            "x.bconf": '...@import "./y.bconf"',
            "y.bconf": "@declare modifier foo\n@declare directive bar",
        };
        const source = '$x = @import "./x.bconf"\na = foo()\n@bar';
        expect(await problems(source, files)).toEqual([]);
    });

    test("are not cleared by a declaration of the other kind", async () => {
        const found = await problems("@declare directive foo\na = foo()");
        expect(found).toEqual(["warning eval.unknown-modifier foo"]);
    });

    test("are not cleared by a declaration that is never reached", async () => {
        const found = await problems(
            "$a = (false => @declare modifier foo | 1)\nb = $a\nc = foo()",
        );
        expect(found).toEqual(["warning eval.unknown-modifier foo"]);
    });
});

describe("what depends on something unknown", () => {
    test.each([
        "$a = x()\nb = $a.c",
        "$a = x()\nb = $a[0]",
        "$a = x()\nb = $a.$c",
        "$a = x()\n$a.b = 1",
        "$a = x()\n$a[0] = 1",
        "a = x()\na.b.c = 1",
        "a = x()\na[-1] = 1",
        "$a = x()\nb = { ...$a }",
        "$a = x()\nb = [...$a]",
        "$a = x()\nb = min(...$a)",
        "$a = x()\nb = ($a => 1 | 2)",
        '$a = x()\nb = "${$a}"',
        '$a = x()\n"${$a}" = 1',
        '"${env("K")}" = 1\nb = ref("anything")',
        '...x()\nb = ref("anything")',
        '...x()\n$b = ref("a.c")\nc = $b.d',
        "...x()\na.b = 1",
        "...x()\na[0] = 1",
        "a = [...x()]\na[5] = 1",
        "$a = [...x()]\nb = $a[5]",
        "$a = { ...x() }\nb = $a.c.d",
        "$a = [1, ...x()]\nb = $a[-3]",
        '$b = ref(env("P"))\nc = $b',
        'a = (eq(env("A"), "x") => 1)',
        "a = (x() => 1 | y() => 2)",
        '$a = len(env("A"))\nb = lt($a, 1)',
        "a = x()\nb = (x() => 1)",
        "$a = x()\nb = coalesce($a.b, 1)",
        "$a = (x() => { k = 1 } | {})\nb = $a.k",
        "$a = (x() => [1] | [])\nb = $a[0]",
        "$a = string(x())\nb = number($a)",
        "@foo\n$a = @bar\nb = $a.c",
        '$a = @import "https://example.com/a.bconf"\nb = lower($a.c)',
    ])("is not an error: %j", async (source) => {
        const found = await problems(source);
        expect(found.filter((p) => p.startsWith("error"))).toEqual([]);
    });
});

describe("what is known about something unknown", () => {
    test.each([
        ['$a = env("A")\nb = $a.c', "c"],
        ['a = (env("A") => 1 | 2)', "env"],
    ])("makes %j a definite mistake", async (source, marked) => {
        expect(await problems(source)).toEqual([`error eval.type-mismatch ${marked}`]);
    });
});

describe("parts that are never evaluated", () => {
    test.each([
        "a = 1\na ?= $nope",
        "$a = 1\n$a ?= $nope\nb = $a",
        "a = null\na ?= lower(1)",
        "a = (true => 1 | $nope)",
        "a = (false => $nope | 1)",
        "a = (1 | $nope => 2)",
        "a = (false => lower(1) | 1)",
        "a = (false => (false => $nope) | 1)",
        "a = (false => { b = $nope; ...$c } | 1)",
        "a = (false => @export { $nope } | 1)",
        "a = (false => { b.c = 1; b.c.d = 2 } | 1)",
    ])("have no problems: %j", async (source) => {
        const found = await problems(source);
        expect(found.filter((p) => p.startsWith("error"))).toEqual([]);
    });

    test("still have their syntax checked", async () => {
        const found = await problems("a = 1\na ?= 007");
        expect(found.filter((p) => p.startsWith("error"))).toHaveLength(1);
    });
});

test.each(["x = inject()", "@inject"])("%j may export any variable", async (source) => {
    const files = { "lib.bconf": source };
    const found = await problems('$l = @import "./lib.bconf"\nz = $l.$injected', files);
    expect(found.filter((problem) => problem.startsWith("error"))).toEqual([]);
});

test("a file that is only imported again under a condition is not a circular import", async () => {
    const files = {
        "b.bconf": 'k = 1\nz = (eq(env("A", "0"), "1") => @import "app.bconf" | 2)',
    };
    expect(await problems('$x = @import "b.bconf"\ny = $x.k', files)).toEqual([]);
});

describe("imports that cannot be used", () => {
    const FILES = {
        "bad.bconf": "a = $nope",
        "deep.bconf": '...@import "./bad.bconf"',
        "schema.bconf": '@schema { a = @type int }\na = "x"',
        "circular.bconf": '...@import "./app.bconf"',
    };

    async function find(source: string): Promise<string[]> {
        const { source: text, problems: found } = await analyze(source, FILES);
        return found
            .filter(({ code }) => code.includes("import") || code.includes("file"))
            .map(
                ({ severity, isConditional, code, range }) =>
                    `${severity}${isConditional ? "?" : ""} ${code} ${text.slice(range.from, range.to)}`,
            );
    }

    test("reports a file that may be needed", async () => {
        const missing = '@import "./nope.bconf"';
        const wrong = ['error? eval.file-load-failed "./nope.bconf"'];
        expect(await find(`a = (x() => ${missing} | {})`)).toEqual(wrong);
        expect(await find(`@run ${missing}`)).toEqual(wrong);
        expect(await find(`a = (true => {} | ${missing})`)).toEqual([]);
        expect(await find(`a = (x() => ${missing} { optional = true } | {})`)).toEqual([]);
        expect(await find('a = (x() => @import "./bad.bconf" | {})')).toEqual([
            'error? import.has-errors "./bad.bconf"',
        ]);
    });

    test("reports a file with an error, and says which one it is", async () => {
        const { problems: found } = await analyze('a = @import "./deep.bconf"', FILES);
        expect(found).toMatchObject([
            {
                severity: "error",
                code: "import.has-errors",
                reason: "File `./deep.bconf` has an error",
                related: [
                    {
                        file: "file:///bad.bconf",
                        reason: "Undefined variable `$nope`",
                        range: { from: 4, to: 9 },
                    },
                ],
            },
        ]);
    });

    test("leaves the application to decide about schemas", async () => {
        expect(await find('a = @import "./schema.bconf"')).toEqual([]);
    });

    test("only reports that files import each other as that", async () => {
        expect(await find('a = @import "./circular.bconf"')).toEqual([
            'error eval.circular-file "./circular.bconf"',
        ]);
    });

    test("says that a file without a location cannot find others", async () => {
        const workspace = new Workspace(createHost(FILES));
        workspace.open("untitled:Untitled-1", 'a = @import "./bad.bconf"');
        const analysis = await workspace.analyze("untitled:Untitled-1");
        expect(analysis?.problems).toMatchObject([
            { severity: "info", code: "import.not-loaded", range: { from: 12, to: 25 } },
        ]);
    });
});
