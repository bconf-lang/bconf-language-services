import { describe, expect, test } from "vitest";
import {
    FORMAT_OPTIONS,
    findFormatEdits,
    format,
    readFormatOptions,
    type FormatOptions,
} from "./formatter.ts";

type Row = [name: string, source: string, expected: string];

/** Formats documents that don't end with a line break, which only one test has to look at. */
function run(source: string, options?: FormatOptions): string | undefined {
    return format(source, options)?.replace(/\r?\n$/, "");
}

describe("by default", () => {
    test.each<Row>([
        ["operators", "a=1\nb?=2\nc  =  3", "a = 1\nb ?= 2\nc = 3"],
        ["aligned values", "a    = 1\nlong = 2", "a = 1\nlong = 2"],
        ["a block on one line", "a={b=1;c=2}", "a = { b = 1; c = 2 }"],
        ["an array", "a = [ 1,2 ,3 ]", "a = [1, 2, 3]"],
        ["a modifier", "a = f( 1,$b )", "a = f(1, $b)"],
        ["a resolver", "a = ( $p=>1|2 )", "a = ($p => 1 | 2)"],
        ["a pipe before the first branch", "a = (|1|2)", "a = (| 1 | 2)"],
        [
            "the arguments of a directive",
            "a = @type  int  :  {min=0}",
            "a = @type int : { min = 0 }",
        ],
        ["a directive before a separator", "a = [@x b ,1]", "a = [@x b, 1]"],
        ["paths", 'a."b c"[ 0 ].$d=$x[ -1 ].y', 'a."b c"[0].$d = $x[-1].y'],
        ["an array after a path", "@x $a [ 0 ] $a[ 0 ]", "@x $a [0] $a[0]"],
        ["floats", "a=1.5e3", "a = 1.5e3"],
        ["spreads", "...$a\nb=[ ...f( 1 ),...[ 2 ] ]", "...$a\nb = [...f(1), ...[2]]"],
        [
            "empty brackets",
            "a = { }\nb = [\n\n]\nc = f( )\nd = {;}",
            "a = {}\nb = []\nc = f()\nd = {}",
        ],
        ["indentation", "a = {\nb = [\n1,\n]\n  }", "a = {\n    b = [\n        1,\n    ]\n}"],
        ["brackets opened on one line", "a = f({\nb = 1\n})", "a = f({\n    b = 1\n})"],
        [
            "the end of two brackets",
            "a = [{\nb = 1\n}, {\nc = 1\n}]",
            "a = [{\n    b = 1\n}, {\n    c = 1\n}]",
        ],
        [
            "a value after an arrow",
            "a = (\n$p =>\n1\n| 2\n)",
            "a = (\n    $p =>\n        1\n    | 2\n)",
        ],
        ["blank lines", "\n\na = 1\n\n\n\nb = {\n\nc = 1\n\n}\n\n", "a = 1\n\nb = {\n    c = 1\n}"],
        ["spaces at the end of a line", "a = 1  \n  \n// b  \nc = 1", "a = 1\n\n// b\nc = 1"],
    ])("formats %s", (_name, source, expected) => {
        expect(run(source)).toBe(expected);
    });

    test.each([
        ["statements on one line", "a = 1; b = 2"],
        ["a long line", `a = [${"1, ".repeat(200)}1]`],
        ["a bracket on the line of its first item", "a = [1,\n    2]"],
        ["pipes at the end of lines", "a = (\n    1 |\n    2\n)"],
        ["the space before a comment", "a = 1   // b\ncd = 2\t// b"],
        ["the text in strings", `a = "{ b=1 }  \${ $x }"\nb = '  c  '\nc = "\${ f({a="}"}) }"`],
        ["the lines of a string", 'a = {\n    b = """\n  c\n\n\n        d  \n """\n}'],
        ["comments", "//a\n//  b {\na = [ // c\n    // d\n    1, // e\n]"],
    ])("keeps %s", (_name, source) => {
        expect(run(source)).toBe(source);
    });

    test("ends a document with one line break, unless it is empty", () => {
        expect(format("a = 1")).toBe("a = 1\n");
        expect(format("a = 1\n\n\n")).toBe("a = 1\n");
        expect(format("// a")).toBe("// a\n");
        expect(format("")).toBe("");
        expect(format(" \n\n ;")).toBe("");
    });

    test("keeps the line breaks and the byte order mark of the file", () => {
        expect(format("a=1\r\nb=2")).toBe("a = 1\r\nb = 2\r\n");
        expect(format("\ufeff\n a=1")).toBe("\ufeffa = 1\n");
    });
});

test.each(["a = ", "a = [1", "a = 'b", "a = {{}", "= 1", `a = ${"[".repeat(1000)}`])(
    "does not format %j, which is not valid",
    (source) => {
        expect(format(source)).toBeUndefined();
        expect(findFormatEdits(source)).toBeUndefined();
    },
);

test("only has edits for what changes", () => {
    expect(findFormatEdits("a = 1\nb=2\n")).toEqual([
        { range: { from: 7, to: 7 }, text: " " },
        { range: { from: 8, to: 8 }, text: " " },
    ]);
    expect(findFormatEdits("a = 1\nb = 2\n")).toEqual([]);
});

const STATEMENTS = "a = 1; b = { c = 1; d = 2 }\ne = {\nf = 1; g = 2 }";
const ITEMS = "a = [1, 2]\nb = [1, 2,\n[3, 4]]";
const ARGUMENTS = "a = f(1, 2)\nb = f(1, 2,\n[3, 4])";
const BRANCHES = "a = ($p => 1 | 2)\nb = ($p => 1 | 2\n| 3)";

describe("options", () => {
    test.each<[options: FormatOptions, source: string, expected: string]>([
        [{ indent: 2 }, "a = {\nb = 1\n}", "a = {\n  b = 1\n}"],
        [{ indent: "tab" }, "a = {\nb = 1\n}", "a = {\n\tb = 1\n}"],
        [{ maxConsecutiveBlankLines: 0 }, "a = 1\n\n\n\nb = 2", "a = 1\nb = 2"],
        [{ maxConsecutiveBlankLines: 2 }, "a = 1\n\n\n\nb = 2", "a = 1\n\n\nb = 2"],

        [
            { splitStatements: "multiline" },
            STATEMENTS,
            "a = 1\nb = { c = 1; d = 2 }\ne = {\n    f = 1\n    g = 2\n}",
        ],
        [
            { splitStatements: "always" },
            STATEMENTS,
            "a = 1\nb = {\n    c = 1\n    d = 2\n}\ne = {\n    f = 1\n    g = 2\n}",
        ],
        [{ splitStatements: "always" }, "a = f({ b = 1 }, 2)", "a = f({ b = 1 }, 2)"],
        [{ splitStatements: "always" }, "a = 1; b = 2 // c", "a = 1\nb = 2 // c"],
        [
            { splitStatements: "always", semicolons: "preserve" },
            "a = 1; b = 2\n; c = 3; d = 4",
            "a = 1;\nb = 2\n; c = 3;\nd = 4",
        ],

        [
            { splitArrayItems: "multiline" },
            ITEMS,
            "a = [1, 2]\nb = [\n    1,\n    2,\n    [3, 4],\n]",
        ],
        [
            { splitArrayItems: "always" },
            ITEMS,
            "a = [\n    1,\n    2,\n]\nb = [\n    1,\n    2,\n    [\n        3,\n        4,\n    ],\n]",
        ],
        [{ splitArrayItems: "always" }, ARGUMENTS.split("\n", 1)[0]!, "a = f(1, 2)"],
        [
            { splitArguments: "multiline" },
            ARGUMENTS,
            "a = f(1, 2)\nb = f(\n    1,\n    2,\n    [3, 4],\n)",
        ],
        [
            { splitArguments: "always" },
            "a = f(1, 2)\nb = f(1)",
            "a = f(\n    1,\n    2,\n)\nb = f(1)",
        ],
        [
            { splitBranches: "multiline" },
            BRANCHES,
            "a = ($p => 1 | 2)\nb = (\n    $p => 1\n    | 2\n    | 3\n)",
        ],
        [{ splitBranches: "always" }, "a = (|1|2)", "a = (\n    | 1\n    | 2\n)"],
        [{ splitBranches: "always" }, "a = (1 |\n2 | 3)", "a = (\n    1 |\n    2 |\n    3\n)"],

        [{}, "a = 1;\nb = { c = 1; };;\n;;\nd = 1; // e", "a = 1\nb = { c = 1 }\nd = 1 // e"],
        [
            { semicolons: "always" },
            "a = 1\nb = { c = 1; }\nd = {\n; e = 1;; f = 2 // g\n}",
            "a = 1;\nb = { c = 1 };\nd = {\n    e = 1; f = 2; // g\n};",
        ],
        [{ semicolons: "preserve" }, "a = 1 ;\n;;\nb = 2", "a = 1;\n;;\nb = 2"],

        [{}, "a = [1,]\nb = f(1,)", "a = [1]\nb = f(1)"],
        [{}, "a = [\n1,\n2 // b\n]", "a = [\n    1,\n    2, // b\n]"],
        [{}, "a = [\n1 // b\n,\n]", "a = [\n    1 // b\n    ,\n]"],
        [{}, "$a[\n0\n] = 1", "$a[\n    0\n] = 1"],
        [{ trailingCommas: "never" }, "a = [\n1,\n]", "a = [\n    1\n]"],
        [{ trailingCommas: "preserve" }, "a = [1,]\nb = [\n1\n]", "a = [1,]\nb = [\n    1\n]"],

        [{ leadingPipes: "multiline" }, "a = (\n1\n| 2\n)", "a = (\n    | 1\n    | 2\n)"],
        [{ leadingPipes: "multiline" }, "a = (| 1 | 2)", "a = (1 | 2)"],
        [{ leadingPipes: "multiline" }, "a = (\n1 |\n2\n)", "a = (\n    1 |\n    2\n)"],
        [{ leadingPipes: "multiline" }, "a = (\n1\n)", "a = (\n    1\n)"],
        [
            { leadingPipes: "multiline", splitBranches: "always" },
            "a = (1 | 2)",
            "a = (\n    | 1\n    | 2\n)",
        ],
        [{ leadingPipes: "never" }, "a = (\n| 1\n| 2\n)", "a = (\n    1\n    | 2\n)"],

        [{ blockSpacing: false }, "a = { b = 1 }", "a = {b = 1}"],
        [{ arraySpacing: true }, "a = [1, $b[0], []]", "a = [ 1, $b[0], [] ]"],
        [{ commentSpacing: 2 }, "a = 1 // b\nc = 1;// d", "a = 1  // b\nc = 1  // d"],
    ])("%j formats %j", (options, source, expected) => {
        expect(run(source, options)).toBe(expected);
    });
});

describe("aligned comments", () => {
    test.each<Row>([
        [
            "lines that follow each other",
            "a = 1 // b\nlong = 2   // c",
            "a = 1    // b\nlong = 2 // c",
        ],
        [
            "not lines with something in between",
            "a = 1 // b\n\nlong = 2 // c\nd = 1\ne = 100 // f\n// g\nh = 1 // i",
            "a = 1 // b\n\nlong = 2 // c\nd = 1\ne = 100 // f\n// g\nh = 1 // i",
        ],
        [
            "not lines with another indentation",
            "abc = { // d\ne = 1 // f\ngh = 1 // i\n} // j\nk = 1 // l",
            "abc = { // d\n    e = 1  // f\n    gh = 1 // i\n}     // j\nk = 1 // l",
        ],
        [
            "not the last line of a string",
            'a = 1 // b\nc = """\n    d""" // e\nf = 1 // g',
            'a = 1 // b\nc = """\n    d""" // e\nf = 1 // g',
        ],
        [
            "characters that have several code points",
            'a = "e\u0301\u{1F468}\u200D\u{1F4BB}" // b\nc = "def" // f',
            'a = "e\u0301\u{1F468}\u200D\u{1F4BB}"  // b\nc = "def" // f',
        ],
    ])("%s", (_name, source, expected) => {
        expect(run(source, { alignComments: true })).toBe(expected);
    });

    test("have the space of the longest line, after what is added to it", () => {
        const options: FormatOptions = {
            alignComments: true,
            commentSpacing: 2,
            leadingPipes: "multiline",
            semicolons: "always",
        };
        expect(run("a = (\n1 // b\n| 200 // c\n) // d\ne = 1 // f", options)).toBe(
            "a = (\n    | 1    // b\n    | 200  // c\n);      // d\ne = 1;  // f",
        );
    });
});

test("reads options that are valid", () => {
    const options = {
        indent: "tab",
        maxConsecutiveBlankLines: 0,
        splitStatements: "always",
        blockSpacing: false,
        commentSpacing: 2,
    };
    expect(readFormatOptions(options)).toEqual(options);
    const defaults = Object.fromEntries(
        Object.entries(FORMAT_OPTIONS).map(([name, option]) => [name, option.default]),
    );
    expect(readFormatOptions(defaults)).toEqual(defaults);
});

test.each<unknown>([
    undefined,
    null,
    1,
    "indent",
    [],
    { nope: 1, toString: "tab" },
    { indent: 0 },
    { indent: 1.5 },
    { indent: "4" },
    { indent: 1e9 },
    { maxConsecutiveBlankLines: -1 },
    { splitStatements: true },
    { semicolons: "multiline" },
    { blockSpacing: "true" },
    { blockSpacing: null },
])("leaves out options that are not valid in %j", (value) => {
    expect(readFormatOptions(value)).toEqual({});
});
