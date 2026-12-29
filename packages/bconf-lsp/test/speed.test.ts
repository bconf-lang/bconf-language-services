import { describe, expect, test } from "vitest";
import { analyze, readPath } from "./helpers.ts";

const repeat = (count: number, write: (index: number) => string): string =>
    Array.from({ length: count }, (_, index) => write(index)).join("\n");

/** A path in each document, and which value it has. */
const DOCUMENTS: [name: string, path: string, value: unknown, source: string][] = [
    ["many keys", "k9999", 9999, repeat(10_000, (i) => `$v${i} = ${i}\nk${i} = $v${i}`)],
    [
        "a long chain of variables",
        "$v10000",
        1,
        `$v0 = 1\n${repeat(10_000, (i) => `$v${i + 1} = $v${i}`)}`,
    ],
    [
        "a long chain of references",
        "a10000",
        1,
        `a0 = 1\n${repeat(10_000, (i) => `a${i + 1} = ref("a${i}")`)}`,
    ],
    [
        "a long chain of spreads",
        "$v500.a",
        1,
        `$v0 = { a = 1 }\n${repeat(500, (i) => `$v${i + 1} = { ...$v${i}; k${i} = ${i} }`)}`,
    ],
    [
        "a variable that is spread into itself",
        "$x.a",
        1,
        `$x = { a = 1 }\n${repeat(500, (i) => `$x = { ...$x; k${i} = ${i} }`)}`,
    ],
    [
        "values that double in size",
        `$v100${".a".repeat(100)}`,
        1,
        `$v0 = 1\n${repeat(100, (i) => `$v${i + 1} = { a = $v${i}; b = $v${i} }`)}`,
    ],
];

// Each of these takes far less than a second. The limit is only high enough for slow machines.
describe("is fast for", () => {
    test.each(DOCUMENTS)("%s", { timeout: 5000 }, async (_name, path, value, source) => {
        const analysis = await analyze(source);
        expect(analysis.get(readPath(path)).value).toMatchObject({ value });
        expect(analysis.trace(readPath(path)).steps.length).toBeGreaterThan(0);
        expect(analysis.occurrences.map(({ entry }) => entry.exists)).not.toContain("no");
    });

    test.each([
        [
            "copies of a large block",
            `$b = { ${repeat(3000, (i) => `k${i} = ${i}`)} }\n${repeat(3000, (i) => `a${i} = values($b)`)}`,
        ],
        [
            "searches in a large array",
            `$a = [${repeat(3000, (i) => `${i},`)}]\n${repeat(17, () => "$a = [...$a]")}\n${repeat(5000, (i) => `a${i} = contains($a, -1)`)}`,
        ],
        [
            "directives with a large argument",
            `$a = [1]\n${repeat(16, () => "$a = [...$a, ...$a]")}\n${repeat(3000, (i) => `a${i} = @import $a`)}`,
        ],
        [
            "changes to a long string",
            `$s = "x"\n${repeat(19, () => `$s = "\${$s}\${$s}"`)}\n${repeat(6000, (i) => `a${i} = upper($s)`)}`,
        ],
        ["a deeply nested value", `$a = [1]\n${repeat(5000, () => "$a = [$a]")}\n@bconf $a`],
    ])("%s", { timeout: 5000 }, async (_name, source) => {
        expect((await analyze(source)).root.kind).toBe("block");
    });

    test("arrays and strings that would not fit in memory", { timeout: 5000 }, async () => {
        const { problems } = await analyze(
            `$a0 = [1, 2]\n$s0 = "ab"\n${repeat(
                60,
                (i) => `$a${i + 1} = [...$a${i}, ...$a${i}]\n$s${i + 1} = "\${$s${i}}\${$s${i}}"`,
            )}\na = $a60\ns = $s60`,
        );
        expect(problems).toEqual([]);
    });
});
