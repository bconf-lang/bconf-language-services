import { describe, expect, test } from "vitest";
import { problemsOf, reason, report } from "../../test/helpers.ts";

const MISSING = "lint.possibly-missing";
const A = 'eq(env("A"), "1")';
const B = 'eq(env("B"), "1")';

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
    ])("is reported for %s", async (_, statements, marked, expected) => {
        expect(await report(MISSING, TLS + statements)).toEqual([marked]);
        expect(await reason(MISSING, TLS + statements)).toBe(expected);
    });

    test("names the place that does not have it", async () => {
        const source = TLS.replace("$maybe =", "maybe =");
        expect(await problemsOf(`${source}a = $config.tls`)).toMatchObject([
            {
                severity: "warning",
                code: MISSING,
                related: [{ reason: "It does not exist here" }],
                fixes: [`Ignore this ${MISSING} problem`],
            },
        ]);
        expect(await problemsOf(`${source}a = [$config, ref("maybe.p")]`)).toMatchObject([
            { related: [{ reason: "It has no keys here" }] },
        ]);
    });

    test("is not reported where the condition is met", async () => {
        expect(await report(MISSING, `${TLS}a = ($prod => $config.tls | 0)`)).toEqual([]);
    });
});
