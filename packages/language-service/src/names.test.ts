import { describe, expect, test } from "vitest";
import { Workspace, type Analysis, type Occurrence } from "@bconf/language-service";
import { writeKeyPath } from "@bconf/language-service/utils";
import { APP, analyze, createHost, listProblems, readPath, show } from "../test/helpers.ts";

const LIB = "file:///lib.bconf";

/** The offset of `|`, and the source without it. */
function cursor(marked: string): [string, number] {
    return [marked.replace("|", ""), marked.indexOf("|")];
}

/**
 * Each occurrence as `role text`, followed by `@` and the position of its variable in `variables`
 * if it has one.
 */
function list({ source, variables }: Analysis, found: readonly Occurrence[]): string[] {
    return found.map(({ role, range, variable }) => {
        const text = `${role} ${source.slice(range.from, range.to)}`;
        return variable === undefined ? text : `${text}@${variables.indexOf(variable)}`;
    });
}

async function occurrences(source: string): Promise<string[]> {
    const analysis = await analyze(source);
    return list(analysis, analysis.occurrences);
}

/** The variables that can be used at `|`, with their values. */
async function visibleAt(marked: string): Promise<Record<string, unknown>> {
    const [source, offset] = cursor(marked);
    const found = (await analyze(source)).variablesAt(offset);
    return Object.fromEntries([...found].map(([name, { value }]) => [name, show(value)]));
}

describe("occurrences", () => {
    test("says whether a statement declares, writes or reads", async () => {
        const source = "$a = 1\n$a = 2\nb.c = $a\nb.d = 3";
        expect(await occurrences(source)).toEqual([
            "declare $a@0",
            "write $a@0",
            "declare b",
            "declare c",
            "read $a@0",
            "write b",
            "declare d",
        ]);
    });

    test("has one for every part of a path", async () => {
        const source = "$c = { d = { e = 1 } }\nf = $c.d.e";
        expect((await occurrences(source)).slice(-3)).toEqual(["read $c@0", "read d", "read e"]);
    });

    test("a variable of an inner block is a different one", async () => {
        const source =
            "$a = 1\nb = {\n    $a = 2\n    c = { $a = 3; d = $a }\n    e = $a\n}\nf = $a";
        expect((await occurrences(source)).filter((text) => text.includes("$a"))).toEqual([
            "declare $a@0",
            "declare $a@1",
            "declare $a@2",
            "read $a@2",
            "read $a@1",
            "read $a@0",
        ]);
    });

    test("means the outer variable until the inner one is declared", async () => {
        const source = "$a = [1]\nb = {\n    c = $a\n    $a = [...$a, 2]\n    d = $a\n}";
        const analysis = await analyze(source);
        expect(list(analysis, analysis.occurrences)).toEqual([
            "declare $a@0",
            "declare b",
            "declare c",
            "read $a@0",
            "declare $a@1",
            "read $a@0",
            "declare d",
            "read $a@1",
        ]);
        expect(show(analysis.root.get({ type: "key", name: "b" }).value)).toMatchObject({
            c: [1],
            d: [1, 2],
        });
    });

    test("writing a part of an outer variable declares a new one", async () => {
        const source = "$x = { a = 1 }\nb = {\n    $x.c = 2\n    d = $x\n}\ne = $x";
        const analysis = await analyze(source);
        expect(analysis.variables.map(({ path }) => path && writeKeyPath(path))).toEqual([
            "$x",
            "b.$x",
        ]);
        expect(show(analysis.get(readPath("b.d")).value)).toEqual({ c: 2 });
        expect(show(analysis.get(readPath("e")).value)).toEqual({ a: 1 });
    });

    test.each([
        ["an array", "b = [$a, [$a]]", 2],
        ["a modifier argument", "b = string($a)", 1],
        ["a spread argument", "$l = [$a]\nb = coalesce(...$l, $a)", 2],
        ["a condition and a branch", "b = (eq($a, 1) => $a | 2)", 2],
        ["a branch that is never reached", "b = (true => 1 | $a)", 1],
        ["a value that ?= skips", "b = 1\nb ?= $a", 1],
        ["a string", 'b = "x ${$a} y ${$a}"', 2],
        ["a quoted key", '"${$a}_b" = 1', 1],
        ["a multi-line string", 'b = """\n    ${\n    $a\n    }\n    """', 1],
        ["an index block", "b = [{ c = $a }]", 1],
    ])("finds a variable that is read in %s", async (_, rest, reads) => {
        const found = await occurrences(`$a = 1\n${rest}`);
        expect(found.filter((text) => text === "read $a@0")).toHaveLength(reads);
    });

    test("finds a variable in the argument of a directive", async () => {
        const source = '$p = "./lib.bconf"\na = @import $p';
        const analysis = await analyze(source, { "lib.bconf": "b = 1" });
        expect(list(analysis, analysis.occurrences)).toContain("read $p@0");
        expect(show(analysis.get(readPath("a")).value)).toEqual({ b: 1 });
    });

    test("tells a standalone export apart from an assignment in @export", async () => {
        const source = "$a = 1\n@export { $a; $b = $a; $c = $b }";
        const analysis = await analyze(source);
        expect(list(analysis, analysis.occurrences)).toEqual([
            "declare $a@0",
            "export $a@0",
            "declare $b@1",
            "read $a@0",
            "declare $c@2",
            "read $b@1",
        ]);
        expect(analysis.variables.map(({ name, isExported }) => [name, isExported])).toEqual([
            ["$a", true],
            ["$b", true],
            ["$c", true],
        ]);
        expect([...analysis.exports.keys()]).toEqual(["$a", "$b", "$c"]);
    });

    test("exports the variable of the block that has the @export", async () => {
        const source = "$a = 1\nb = {\n    $a = 2\n    @export { $a }\n}";
        const analysis = await analyze(source);
        expect(analysis.variables.map(({ isExported }) => isExported)).toEqual([false, true]);
        expect(show(analysis.exports.get("$a")!.value)).toBe(2);
    });

    test("an export has the value that the variable had then", async () => {
        const analysis = await analyze("$a = 1\n@export { $a }\n$a = 2");
        expect(show(analysis.exports.get("$a")!.value)).toBe(1);
    });

    test("a variable in the middle of a path belongs to the block before it", async () => {
        const source = '$c = { a = { $b = 1 } }\nx = $c.a.$b\n$c.a.$b = 2\nserver.$name = "api"';
        const analysis = await analyze(source);
        expect(list(analysis, analysis.occurrences)).toEqual([
            "declare $c@1",
            "declare a",
            "declare $b@0",
            "declare x",
            "read $c@1",
            "read a",
            "read $b@0",
            "write $c@1",
            "write a",
            "write $b@0",
            "declare server",
            "declare $name@2",
        ]);
        expect(analysis.variables.map(({ path }) => path && writeKeyPath(path))).toEqual([
            "$c.a.$b",
            "$c",
            "server.$name",
        ]);
        expect(show(analysis.get(readPath("server")).value)).toEqual({ $name: "api" });
    });

    test("a copy of a block does not have its variables", async () => {
        const source = '$base = { $name = "b"; host = 1 }\n$copy = $base\na = $copy.$name';
        const analysis = await analyze(source);
        const last = analysis.occurrenceAt(source.length)!;
        expect(last.variable).toBeUndefined();
        expect(last.entry.exists).toBe("no");
        expect(listProblems(analysis).some((problem) => problem.startsWith("error"))).toBe(true);
        const copy = analysis.get(readPath("$copy")).value;
        expect(copy.kind === "block" && copy.variables()).toEqual([]);
        const base = analysis.get(readPath("$base")).value;
        expect(base.kind === "block" && base.variables()).toEqual(["$name"]);
    });

    test("a spread does not add variables", async () => {
        const analysis = await analyze("a = { ...{ $b = 1; c = $b } }");
        expect(show(analysis.root)).toEqual({ a: { c: 1 } });
    });

    test("an occurrence has the value at its own time", async () => {
        const source = "$a = 1\nb = $a\n$a = 2";
        const found = (await analyze(source)).occurrences;
        expect(found.map(({ entry }) => show(entry.value))).toEqual([1, 1, 1, 2]);
    });
});

describe("variables across files", () => {
    const lib = '$port = 80\n$other = $port\n@export { $port; $host = "h" }';
    const main = '$x = @import "./lib.bconf"\na = $x.$port\nb = $x.$host';

    test("knows the file that declares an imported variable", async () => {
        const analysis = await analyze(main, { "lib.bconf": lib });
        const found = analysis.occurrences.filter(({ segment }) => segment.type === "variable");
        const port = found[2]!.variable!;
        expect(port).toMatchObject({
            name: "$port",
            file: LIB,
            isExported: true,
            range: { from: 0, to: 5 },
        });
        expect(found[4]!.variable).toMatchObject({ name: "$host", file: LIB, isExported: true });
    });

    test("finds the occurrences of a variable in both files", async () => {
        const workspace = new Workspace(createHost({ "lib.bconf": lib }));
        workspace.open("file:///app.bconf", main);
        const app = (await workspace.analyze("file:///app.bconf"))!;
        const imported = (await workspace.analyze(LIB))!;
        const port = imported.variables.find(({ name }) => name === "$port")!;

        expect(imported.occurrencesOf(port).map(({ role }) => role)).toEqual([
            "declare",
            "read",
            "export",
        ]);
        expect(app.occurrencesOf(port).map(({ range }) => range.from)).toEqual([
            main.indexOf("$port"),
        ]);
    });

    test("a copy of an imported block does not have its variables", async () => {
        const source = '$x = @import "./lib.bconf"\n$y = $x\na = $x.$port\nb = $y.$port';
        const analysis = await analyze(source, { "lib.bconf": lib });
        expect(show(analysis.get(readPath("a")).value)).toBe(80);
        expect(analysis.occurrenceAt(source.length)!.variable).toBeUndefined();
    });
});

describe("positions", () => {
    test.each([
        ["at its start", "$abc = 1\nb = |$abc"],
        ["inside it", "$abc = 1\nb = $a|bc"],
        ["just after it", "$abc = 1\nb = $abc|"],
        ["before the newline", "$abc = 1\nb = $abc|\n"],
        ["in an embedded value", '$abc = 1\nb = "${$abc|}"'],
    ])("finds a name with the offset %s", async (_, marked) => {
        const [source, offset] = cursor(marked);
        const found = (await analyze(source)).occurrenceAt(offset);
        expect([found?.role, found?.segment]).toEqual(["read", { type: "variable", name: "$abc" }]);
    });

    test("finds the part of a path that the offset is in", async () => {
        const source = "$a = { bb = 1 }\nc = $a.bb";
        const analysis = await analyze(source);
        const at = (offset: number): Occurrence["segment"] | undefined =>
            analysis.occurrenceAt(offset)?.segment;
        const start = source.lastIndexOf("$a");
        expect(at(start + 2)).toEqual({ type: "variable", name: "$a" });
        expect(at(start + 3)).toEqual({ type: "key", name: "bb" });
        expect(at(source.length)).toEqual({ type: "key", name: "bb" });
        expect(at(start - 1)).toBeUndefined();
    });

    test.each([
        ["after a statement", "$a = 1\n|", { $a: 1 }],
        ["before a declaration", "|\n$a = 1", {}],
        ["in its own value", "$a = |1", {}],
        ["in the value that reassigns it", "$a = 1\n$a = |2", { $a: 1 }],
        ["between two assignments", "$a = 1\n|\n$a = 2", { $a: 1 }],
        ["in a block before it is shadowed", "$a = 1\nb = {\n    |\n    $a = 2\n}", { $a: 1 }],
        ["in the value that shadows it", "$a = 1\nb = {\n    $a = |2\n}", { $a: 1 }],
        ["in a block after it is shadowed", "$a = 1\nb = {\n    $a = 2\n    |\n}", { $a: 2 }],
        ["after that block", "$a = 1\nb = {\n    $a = 2\n}\n|", { $a: 1 }],
        ["just before a closing brace", "a = { $b = 1; |}", { $b: 1 }],
        ["just after a closing brace", "a = { $b = 1 }|", {}],
        ["in an array in a block", "a = { $b = 1; c = [|] }", { $b: 1 }],
        ["in a block that is assigned to a variable", "$a = { b = | }", {}],
        ["in @export after an inline variable", "@export { $a = 1; b|", { $a: 1 }],
        ["after @export with an inline variable", "@export { $a = 1 }\n|", {}],
    ])("has the variables that can be used %s", async (_, marked, expected) => {
        expect(await visibleAt(marked)).toEqual(expected);
    });

    test.each([
        ["without a value", "$a = 1\n$x = |", { $a: 1 }],
        ["after a lone $", "$a = 1\nb = $|", { $a: 1 }],
        ["in an open array", "$a = 1\nb = [$a, |", { $a: 1 }],
        ["in an open array in an open block", "c = {\n    $a = 1\n    b = [|", { $a: 1 }],
        ["in open arguments", "$a = 1\nb = string($a, |", { $a: 1 }],
        ["in an open resolver", "$a = 1\nb = (true => |", { $a: 1 }],
        ["in an unclosed string", '$a = 1\nb = "x |', { $a: 1 }],
        ["in an unclosed embedded value", '$a = 1\nb = "x ${|', { $a: 1 }],
        ["after a missing bracket", "$a = 1\nb = [1\n$c = 2\n|", { $a: 1 }],
        ["in an empty document", "|", {}],
    ])("has variables %s", async (_, marked, expected) => {
        expect(await visibleAt(marked)).toMatchObject(expected);
    });

    // What a block that is never closed sets is not certain, so only the names are checked.
    test.each([
        ["in an open block", "$a = 1\nb = {\n    $c = 2\n    |"],
        ["after the last line of an open block", "$a = 1\nb = {\n    $c = 2\n|"],
    ])("has the names of the variables %s", async (_, marked) => {
        expect(Object.keys(await visibleAt(marked)).toSorted()).toEqual(["$a", "$c"]);
    });

    test.each([
        ["an open array", "$a = 1\nb = [$a"],
        ["open arguments", "$a = 1\nb = string($a"],
        ["an open block", "$a = 1\nb = { c = $a"],
        ["a missing closing bracket before it", "$a = 1\nb = [1\nc = $a"],
    ])("finds a name in %s", async (_, source) => {
        const analysis = await analyze(source);
        expect(list(analysis, [analysis.occurrenceAt(source.length)!])).toEqual(["read $a@0"]);
    });

    test("has nothing in an empty document", async () => {
        const analysis = await analyze("");
        expect(analysis.occurrences).toEqual([]);
        expect(analysis.variables).toEqual([]);
        expect(analysis.occurrenceAt(0)).toBeUndefined();
        expect(analysis.variablesAt(0)).toEqual(new Map());
        expect(analysis.rootAt(0).keys()).toEqual([]);
        expect(analysis.nodesAt(0).map(({ type }) => type)).toEqual(["doc"]);
    });

    test.each([
        "a = {",
        "$x = ",
        "a = $",
        "a = $x.",
        "a.",
        "a[",
        "a = [1,",
        "a = x(",
        "a = (true =>",
        'a = "abc',
        'a = "${',
        'a = """',
        "a = { b = [1 }\nc = 2",
        "@",
        "@export {",
        "@import ",
        "...",
        "}\n]\n)",
    ])("answers at every offset of %j", async (source) => {
        const analysis = await analyze(source);
        for (let offset = 0; offset <= source.length; offset += 1) {
            expect(analysis.nodesAt(offset)[0]).toBe(analysis.document);
            expect(() => {
                analysis.occurrenceAt(offset);
                show(analysis.rootAt(offset));
                analysis.variablesAt(offset);
            }).not.toThrow();
        }
    });

    test("reads the document like ref() at an offset", async () => {
        const marked = "a = 1\nb = {\n    c = 2\n    d = |3\n}\ne = 4";
        const [source, offset] = cursor(marked);
        const analysis = await analyze(`${source}\n`);
        expect(show(analysis.rootAt(offset))).toEqual({ a: 1 });
        expect(show(analysis.rootAt(source.length + 1))).toEqual({ a: 1, b: { c: 2, d: 3 }, e: 4 });
        expect(show(analysis.rootAt(0))).toEqual({});
    });

    test("has the value that a key had at an offset", async () => {
        const [source, offset] = cursor("a = 1\nb = |2\na = 3");
        expect(show((await analyze(source)).rootAt(offset))).toEqual({ a: 1 });
    });

    test("lists the nodes from the document to the innermost one", async () => {
        const [source, offset] = cursor('a = { b = ["x ${$c|}"] }');
        const types = (await analyze(source)).nodesAt(offset).map(({ type }) => type);
        expect(types.slice(0, 5)).toEqual(["doc", "keyValue", "block", "keyValue", "array"]);
        expect(types.slice(5, 8)).toEqual(["string", "embeddedValueChunk", "variable"]);
    });

    test("has the value of every expression", async () => {
        const source = '$x = 2\na = [1, 1.5, null, true, "${$x}", $x, { b = $x }]';
        const analysis = await analyze(source);
        const [, statement] = analysis.document.body;
        if (statement?.type !== "keyValue" || statement.value?.type !== "array") {
            throw new Error("Expected an array");
        }
        expect(statement.value.values.map((node) => show(analysis.valueOf(node)!))).toEqual([
            1,
            "1.5",
            null,
            true,
            "2",
            2,
            { b: 2 },
        ]);
        expect(show(analysis.valueOf(statement.value)!)).toHaveLength(7);
    });

    test("has no value for a node of another document", async () => {
        const [statement] = (await analyze("a = [1, x()]")).document.body;
        const other = await analyze("a = 1");
        if (statement?.type !== "keyValue" || statement.value === null) {
            throw new Error("Expected a value");
        }
        expect(other.valueOf(statement.value)).toBeUndefined();
    });
});

/** Where each occurrence of a key is defined, as `file:text@offset`. */
async function definitions(
    source: string,
    name: string,
    files: Record<string, string> = {},
): Promise<(string | undefined)[]> {
    const analysis = await analyze(source, files);
    return analysis.occurrences
        .filter(({ segment }) => segment.type !== "index" && segment.name === name)
        .map(({ definition }) => definition && `${definition.file}@${definition.range.from}`);
}

describe("definitions", () => {
    test("keys with the same name in different blocks are different", async () => {
        const source = "a.port = 1\nb.port = 2\na.port = 3";
        const [first, second, third] = await definitions(source, "port");
        expect(first).toBe(`${APP}@2`);
        expect(second).not.toBe(first);
        expect(third).toBe(first);
    });

    test.each([
        ["a copy", "$a = { port = 1 }\n$b = $a\nc = $b.port"],
        ["a changed copy", "$a = { port = 1 }\n$b = $a\n$b.port = 2\nc = $b.port"],
        ["a spread", "$a = { port = 1 }\n$b = { ...$a }\nc = $b.port"],
        ["ref()", '$a = { port = 1 }\nc = ref("$a.port")'],
    ])("a key stays the same in %s", async (_, source) => {
        const found = await definitions(source, "port");
        expect(found.length).toBeGreaterThan(1);
        expect(new Set(found)).toEqual(new Set([`${APP}@7`]));
    });

    test("a key of an imported file is defined there", async () => {
        const source = '$l = @import "./lib.bconf"\na = $l.port\n...$l\nb = ref("port")';
        const files = { "lib.bconf": "x = 1\nport = 2" };
        expect(await definitions(source, "port", files)).toEqual([`${LIB}@6`, `${LIB}@6`]);
    });

    test("finds every use in the file that has the key", async () => {
        const host = createHost({ "lib.bconf": "port = 2\nport = 3" });
        const workspace = new Workspace(host);
        workspace.open(APP, '$l = @import "./lib.bconf"\na = $l.port');
        const app = (await workspace.analyze(APP))!;
        const lib = (await workspace.analyze(LIB))!;
        const definition = app.occurrences.at(-1)?.definition;
        expect(list(app, app.occurrencesOf(definition!))).toEqual(["read port"]);
        expect(list(lib, lib.occurrencesOf(definition!))).toEqual(["declare port", "write port"]);
        expect(workspace.importersOf(LIB)).toEqual([APP]);
    });

    test("says when a reference is not written in the document", async () => {
        expect((await analyze('a = ref("a")')).hasUnknownReads).toBe(false);
        expect((await analyze('a = defined(env("A"))')).hasUnknownReads).toBe(true);
    });
});

test("a path is written so that it can be read again", async () => {
    const path = [
        { type: "key" as const, name: 'a${x} "b"' },
        { type: "key" as const, name: "c.d" },
    ];
    const analysis = await analyze(`${writeKeyPath(path)} = 1`);
    expect(show(analysis.get(path).value)).toBe(1);
});
