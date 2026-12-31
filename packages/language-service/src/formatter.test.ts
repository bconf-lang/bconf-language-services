import { describe, expect, test } from "vitest";
import {
    FORMAT_OPTIONS,
    Formatter,
    format,
    readFormatOptions,
    type FormatEdit,
    type FormatOptions,
} from "./formatter.ts";
import { applyEdits } from "./syntax.ts";
import type { Range } from "./types.ts";

type Row = [name: string, source: string, expected: string];

function write(source: string, options?: FormatOptions): string | undefined {
    const result = format(source, options);
    return result.status === "success" ? result.text : undefined;
}

function findEdits(source: string, options?: FormatOptions, range?: Range): readonly FormatEdit[] {
    const result = new Formatter(options).format(source, range);
    return result.status === "success" ? result.edits : [];
}

/** Without the line break at the end, which only one test has to look at. */
function run(source: string, options?: FormatOptions): string | undefined {
    return write(source, options)?.replace(/\r?\n$/, "");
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
        expect(write("a = 1")).toBe("a = 1\n");
        expect(write("a = 1\n\n\n")).toBe("a = 1\n");
        expect(write("// a")).toBe("// a\n");
        expect(write("")).toBe("");
        expect(write(" \n\n ;")).toBe("");
    });

    test("keeps the line breaks and the byte order mark of the file", () => {
        expect(write("a=1\r\nb=2")).toBe("a = 1\r\nb = 2\r\n");
        expect(write("\ufeff\n a=1")).toBe("\ufeffa = 1\n");
    });
});

test.each(["a = ", "a = [1", "a = 'b", "a = {{}", "= 1", `a = ${"[".repeat(1000)}`])(
    "does not format %j, and says what is wrong",
    (source) => {
        const result = format(source);
        expect(result).toEqual({
            status: "error",
            problems: expect.arrayContaining([
                expect.objectContaining({ severity: "error" }),
            ]) as unknown,
        });
        expect(new Formatter().format(source)).toEqual(result);
    },
);

test("formats a document that only means something wrong", () => {
    expect(format("a=$nope\na=nope()\n")).toEqual({
        status: "success",
        text: "a = $nope\na = nope()\n",
    });
});

test("only has edits for what changes", () => {
    expect(findEdits("a = 1\nb=2\n")).toEqual([
        { kind: "spacing", range: { from: 7, to: 7 }, text: " " },
        { kind: "spacing", range: { from: 8, to: 8 }, text: " " },
    ]);
    expect(findEdits("a = 1\n")).toEqual([]);
});

test.each<[string, string, FormatOptions, string[]]>([
    ["spaces in a line", "a =  1\n", {}, ["spacing"]],
    ["spaces at the end of a line", "a = 1  \nb = 2\n", {}, ["spacing"]],
    ["the start of a line", "a = {\n  b = 1 \n}\n", {}, ["indentation", "spacing"]],
    ["blank lines", "a = 1\n\n\nb = 2\n", {}, ["line-breaks"]],
    ["the end of the document", "a = 1", {}, ["line-breaks"]],
    ["a comma", "a = [\n  1\n]\n", { indentWidth: 2 }, ["punctuation"]],
    ["a semicolon", "a = 1;\n", {}, ["punctuation"]],
    [
        "a semicolon for a line break",
        "a = 1; b = 2\n",
        { splitStatements: "always" },
        ["punctuation"],
    ],
    ["a pipe", "a = (\n    | 1 | 2\n)\n", { leadingPipes: "never" }, ["punctuation"]],
])("an edit says that it changes %s", (_name, source, options, kinds) => {
    expect(findEdits(source, options).map(({ kind }) => kind)).toEqual(kinds);
});

test.each([
    ["the lines that are in it", { from: 6, to: 15 }, "a = {\n    b = 1\n    c = 2\n  d=3\n}"],
    ["a line that is in it in part", { from: 13, to: 13 }, "a = {\n  b=1\n    c = 2\n  d=3\n}"],
    ["not a line that it ends before", { from: 6, to: 12 }, "a = {\n    b = 1\n  c=2\n  d=3\n}"],
])("a range formats %s", (_name, range, expected) => {
    const source = "a = {\n  b=1\n  c=2\n  d=3\n}";
    expect(applyEdits(source, findEdits(source, {}, range))).toBe(expected);
    expect(new Formatter().format(source, range)).toMatchObject({ text: expected });
});

test("a formatter can format several documents", () => {
    const formatter = new Formatter({ semicolons: "always" });
    const texts = ["a=1\n", "a = [", "b=2\n"].map((source) => {
        const result = formatter.format(source);
        return result.status === "success" ? result.text : result.status;
    });
    expect(texts).toEqual(["a = 1;\n", "error", "b = 2;\n"]);
});

test("everything is plain data, which any tool can read", () => {
    const data = [FORMAT_OPTIONS, new Formatter().format("a=1"), format("a=1"), format("a = [")];
    expect(JSON.parse(JSON.stringify(data))).toEqual(data);
});

test("an option that is undefined has its default", () => {
    // Not every project checks its types like this one does.
    const options = {
        indentWidth: undefined,
        trailingCommas: undefined,
    } as unknown as FormatOptions;
    expect(run("a = [\n1\n]", options)).toBe("a = [\n    1,\n]");
});

const STATEMENTS = "a = 1; b = { c = 1; d = 2 }\ne = {\nf = 1; g = 2 }";
const ITEMS = "a = [1, 2]\nb = [1, 2,\n[3, 4]]";
const ARGUMENTS = "a = f(1, 2)\nb = f(1, 2,\n[3, 4])";
const BRANCHES = "a = ($p => 1 | 2)\nb = ($p => 1 | 2\n| 3)";

describe("options", () => {
    test.each<[options: FormatOptions, source: string, expected: string]>([
        [{ indentWidth: 2 }, "a = {\nb = 1\n}", "a = {\n  b = 1\n}"],
        [{ useTabs: true }, "a = {\nb = 1\n}", "a = {\n\tb = 1\n}"],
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
        [
            { alignComments: "never", commentSpacing: 2 },
            "a = 1 // b\nc = 1;// d",
            "a = 1  // b\nc = 1  // d",
        ],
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
        expect(run(source, { alignComments: "always" })).toBe(expected);
    });

    test("have the space of the longest line, after what is added to it", () => {
        const options: FormatOptions = {
            alignComments: "always",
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
        useTabs: true,
        indentWidth: 2,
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
    "indentWidth",
    [],
    { nope: 1, toString: 1 },
    { indentWidth: 0 },
    { indentWidth: 1.5 },
    { indentWidth: "4" },
    { indentWidth: 1e9 },
    { maxConsecutiveBlankLines: -1 },
    { splitStatements: true },
    { semicolons: "multiline" },
    { blockSpacing: "true" },
    { blockSpacing: null },
])("leaves out options that are not valid in %j", (value) => {
    expect(readFormatOptions(value)).toEqual({});
});
