import { describe, expect, test } from "vitest";
import { LINT_RULES, readLintOptions, type LintCode, type LintOptions } from "@bconf/linter";
import { check } from "../test/helpers.ts";

const UNUSED = "lint.unused-variable";
const SET = "lint.already-set";

describe("the options", () => {
    const source = `$u = 1
a = { $b = 1; c = $b }
@declare modifier f : { deprecated = true }
f = f()
g = 1
g = 2
$v = 1
h = { i = "$v"; $v = 2 }
@export { $v }
$v = 3
j = (eq(1, "x") => 1 | 2 | 3)
m = (eq(env("K"), "1") => { l = 1 } | {})
n = ref("m.l")
o = upprr("x")
k = (eq(env("A"), "1") => 1)`;
    /** The problems as `severity code`. */
    const list = async (options?: LintOptions): Promise<string[]> =>
        (await check(source, {}, options)).map(({ severity, code }) => `${severity} ${code}`);

    test("have a default for each rule", async () => {
        expect((await list()).toSorted()).toEqual(
            [
                "warning lint.unused-variable",
                "warning lint.unused-variable",
                ...Object.entries(LINT_RULES)
                    .filter(([code]) => code !== UNUSED)
                    .map(([code, { severity }]) => `${severity} ${code}`),
            ].toSorted(),
        );
    });

    test.each(Object.keys(LINT_RULES) as LintCode[])("turn off %s", async (code) => {
        const all = await list();
        const others = await list({ [code]: "off" });
        expect(all.join()).toContain(code);
        expect(others).toEqual(all.filter((line) => !line.endsWith(code)));
    });

    test("have a level for all rules that are not listed", async () => {
        expect(await list({ all: "off" })).toEqual([]);
        expect(await list({ all: "off", [SET]: "error" })).toEqual([`error ${SET}`]);
        const found = await list({ all: "info", [SET]: "off" });
        expect(new Set(found.map((line) => line.split(" ")[0]))).toEqual(new Set(["info"]));
        expect(found.join()).not.toContain(SET);
    });

    test("change what a rule reports its problems as", async () => {
        const found = await list({ [SET]: "error" });
        expect(found).toContain(`error ${SET}`);
        expect(found).not.toContain(`warning ${SET}`);
    });
});

test("options are read from settings, without what is not valid", () => {
    expect(
        readLintOptions({
            all: "hint",
            [SET]: "off",
            [UNUSED]: "loud",
            "lint.nope": "off",
            constructor: "off",
        }),
    ).toEqual({ all: "hint", [SET]: "off" });
    for (const value of [undefined, null, "off", 1, ["off"]]) {
        expect(readLintOptions(value)).toEqual({});
    }
});

describe("types", () => {
    test.each([
        "$T = @type { a = 1; a = 'x'; b ?= (1 | 2); c = { d = {} } }\ne = $T",
        "@schema { a = @type { b = @type int }; a = @type int }\na = 1",
        "@declare modifier f : { params = [{ name = 'a'; type = @type { x = 1; x = {} } }] }",
        "a = @type int : { min = 1; min = 2; desc = 'x' }",
        "$T = @type { a = @type int; ...{} }\nb = $T",
        "@declare directive d : { returns = @type { $x = @type int; y = $x } }",
        "@schema { $x = @type int; a ?= $x; b ?= { $y = $x; c = $y } }",
    ])("are left alone in %j", async (source) => {
        expect(await check(source)).toEqual([]);
    });
});
