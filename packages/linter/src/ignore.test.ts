import { describe, expect, test } from "vitest";
import { findIgnoreComments } from "@bconf/linter";
import { analyze } from "../../language-service/test/helpers.ts";
import { check } from "../test/helpers.ts";

const UNUSED = "lint.unused-variable";
const SET = "lint.already-set";
const TEXT = "lint.variable-in-text";

/** The problems as `code line`. */
async function lines(source: string): Promise<string[]> {
    const problems = await check(source);
    return problems.map(
        ({ code, range }) => `${code} ${source.slice(0, range.from).split("\n").length}`,
    );
}

describe("a comment that turns off rules", () => {
    const WRONG = "a = 1\n%\na = {}\nb = 1\nb = {}";
    const BOTH = [`${SET} 3`, `${SET} 5`];

    test.each([
        ["// bconf-ignore", [`${SET} 5`]],
        ["//bconf-ignore", [`${SET} 5`]],
        [`// bconf-ignore ${SET}`, [`${SET} 5`]],
        [`// bconf-ignore ${UNUSED}, ${SET}`, [`${SET} 5`]],
        [`// bconf-ignore ${UNUSED} ${SET}: both are needed`, [`${SET} 5`]],
        ["// bconf-ignore: both are needed", [`${SET} 5`]],
        [`// bconf-ignore ${UNUSED}`, BOTH],
        [`// bconf-ignore ${UNUSED} instead of ${SET}`, BOTH],
        ["// bconf-ignored", BOTH],
        ["// use bconf-ignore", BOTH],
        ["// bconf-ignore-file", []],
        [`// bconf-ignore-file ${SET}`, []],
        [`// bconf-ignore-file ${UNUSED}`, BOTH],
    ])("%s", async (comment, left) => {
        expect(await lines(WRONG.replace("%", comment))).toEqual(left);
    });

    test("is for its own line if something else is on it", async () => {
        expect(await lines("a = 1 // bconf-ignore\na = {} // bconf-ignore\nb = 1\nb = {}")).toEqual(
            [`${SET} 4`],
        );
        expect(await lines("a = 1 // bconf-ignore\na = {}")).toEqual([`${SET} 2`]);
    });

    test("can have other comments and empty lines after it", async () => {
        const comments = `// bconf-ignore ${SET}\n\n// Really\n// bconf-ignore ${UNUSED}`;
        expect(await lines(`a = 1\n${comments}\na = {}; $b = 1\n$c = 1`)).toEqual([`${UNUSED} 7`]);
    });

    test("is for all of a string with several lines, but only the first line of a block", async () => {
        const text = '$n = 1\nb = $n\n// bconf-ignore\na = """\n$n\n"""';
        expect(await lines(text)).toEqual([]);
        expect(await lines(`${text}\nc = "$n"`)).toEqual([`${TEXT} 7`]);
        expect(await lines('$n = 1\nb = $n\na = """\n$n\n""" // bconf-ignore')).toEqual([]);
        expect(await lines("// bconf-ignore\na = {\n  b = 1\n  b = 2\n}")).toEqual([`${SET} 4`]);
    });

    test("does nothing at the end of a file or in a string", async () => {
        expect(await lines("a = 1\na = 2\n// bconf-ignore")).toEqual([`${SET} 2`]);
        expect(await lines("a = 1\nb = '// bconf-ignore-file'\na = 2")).toEqual([`${SET} 3`]);
    });

    test("can be read by other tools", async () => {
        const text = "a = 1 // bconf-ignore my.rule because";
        expect(findIgnoreComments(await analyze(text))).toEqual([
            {
                range: { from: 6, to: text.length },
                rules: ["my.rule"],
                target: { from: 0, to: text.length },
                isForFile: false,
            },
        ]);
    });
});
