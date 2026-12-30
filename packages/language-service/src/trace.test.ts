import { describe, expect, test } from "vitest";
import type { Analysis, Trace } from "@bconf/language-service";
import {
    countValueChanges,
    listTraceStatements,
    listValueSources,
} from "@bconf/language-service/editor";
import { writeKeyPath } from "@bconf/language-service/utils";
import { analyze, readPath } from "../test/helpers.ts";

type Files = Record<string, string>;

async function traceValue(source: string, path: string, files?: Files): Promise<Trace> {
    return (await analyze(source, files)).trace(readPath(path));
}

/** Each step as `status source`, with ` < source` for the statements that it went through. */
async function trace(source: string, path: string, files?: Files): Promise<string[]> {
    return (await traceValue(source, path, files)).steps.map(({ status, location, through }) =>
        [`${status} ${location.source}`, ...through.map((via) => via.source)].join(" < "),
    );
}

function listVariables({ variables }: Analysis): [string | undefined, boolean][] {
    return variables.map(({ path, isExported }) => [path && writeKeyPath(path), isExported]);
}

/** The statements of a trace as `status source`. */
async function list(source: string, path: string): Promise<string[]> {
    return listTraceStatements((await traceValue(source, path)).steps).map(
        ({ location, status }) => `${status} ${location.source}`,
    );
}

async function count(source: string): Promise<number> {
    return countValueChanges((await traceValue(source, "$x")).steps);
}

describe("trace", () => {
    test("lists every assignment, and which ones were replaced", async () => {
        expect(await trace("a = 1\nb = 2\na = 3", "a")).toEqual(["replaced a = 1", "used a = 3"]);
    });

    test("includes changes to a part of the value", async () => {
        const source = "a = { b = 1 }\na.b = 2\na.c = 3";
        expect(await trace(source, "a")).toEqual([
            "used a = { b = 1 }",
            "used a.b = 2",
            "used a.c = 3",
        ]);
        expect(await trace(source, "a.b")).toEqual(["replaced b = 1", "used a.b = 2"]);
    });

    test("knows when ?= is skipped", async () => {
        expect(await trace("a = 1\na ?= 2", "a")).toEqual(["used a = 1", "skipped a ?= 2"]);
        expect(await trace("a ?= 2", "a")).toEqual(["used a ?= 2"]);
        expect(await trace("a = {}\na ?= { b = 1 }\na.b = 2", "a.b")).toEqual([
            "skipped b = 1",
            "used a.b = 2",
        ]);
    });

    test("starts again when the block around it is replaced", async () => {
        expect(await trace("a.b = 1\na = {}\na.b = 2", "a.b")).toEqual([
            "replaced a.b = 1",
            "used a.b = 2",
        ]);
    });

    test("follows spreads and variables", async () => {
        const source = "$base = { port = 1; host = 2 }\nserver = {\n    ...$base\n    port = 3\n}";
        expect(await trace(source, "server.port")).toEqual([
            "replaced port = 1 < ...$base",
            "used port = 3",
        ]);
        expect(await trace(source, "server.host")).toEqual(["used host = 2 < ...$base"]);
    });

    test("only uses what a variable had when it was read", async () => {
        expect(await trace("$a = 1\nb = $a\n$a = 2", "b")).toEqual(["used $a = 1 < b = $a"]);
    });

    test("finds variables like the evaluation does", async () => {
        const source = "$a = 1\nb = {\n    c = $a\n    $a = 2\n    d = $a\n}\ne = $a";
        expect(await trace(source, "b.c")).toEqual(["used $a = 1 < c = $a"]);
        expect(await trace(source, "b.d")).toEqual(["used $a = 2 < d = $a"]);
        expect(await trace(source, "e")).toEqual(["used $a = 1 < e = $a"]);
    });

    test("follows imports and exports", async () => {
        const files = {
            "x.bconf": '$v = 1\nport = 2\n@export { $v; $w = { z = 3 } }\n...@import "./y.bconf"',
            "y.bconf": "deep = 4",
        };
        const load = '$x = @import "./x.bconf"';
        const source = `${load}\na = $x.port\nb = $x.$v\nc = $x.$w.z\n...$x`;
        expect(await trace(source, "a", files)).toEqual([`used port = 2 < ${load} < a = $x.port`]);
        expect(await trace(source, "b", files)).toEqual([`used $v = 1 < ${load} < b = $x.$v`]);
        expect(await trace(source, "c", files)).toEqual([`used z = 3 < ${load} < c = $x.$w.z`]);
        expect(await trace(source, "deep", files)).toEqual([
            `used deep = 4 < ...@import "./y.bconf" < ${load} < ...$x`,
        ]);
    });

    test("follows the items of an array", async () => {
        const source = "a = [{ b = 1 }, { b = 2 }]\na[1].b = 3";
        expect(await trace(source, "a.0.b")).toEqual(["used b = 1"]);
        expect(await trace(source, "a.1.b")).toEqual(["replaced b = 2", "used a[1].b = 3"]);
        expect(await trace(source, "a.-1.b")).toEqual(["replaced b = 2", "used a[1].b = 3"]);
        expect(await trace("$x = [1]\na = [...$x, 2]", "a.0")).toEqual([
            "used $x = [1] < a = [...$x, 2]",
        ]);
        expect(await trace("$x = [1]\na = [...$x, 2]", "a.1")).toEqual(["used a = [...$x, 2]"]);
        // The positions after a spread of an unknown array are not known.
        expect(await trace("a = [...x(), 2]", "a.1")).toEqual(["possible a = [...x(), 2]"]);
    });

    test("follows the branch of a resolver that is used", async () => {
        const source = "$on = true\na = ($on => { b = 1 } | { b = 2 })";
        expect(await trace(source, "a.b")).toEqual(["used b = 1"]);
        expect(await trace("$x = 1\na = (false => 2 | $x)", "a")).toEqual([
            "used $x = 1 < a = (false => 2 | $x)",
        ]);
    });

    test("follows what modifiers return without changing it", async () => {
        expect(await trace('a.b = 1\nc = ref("a")', "c.b")).toEqual([
            'used a.b = 1 < c = ref("a")',
        ]);
        expect(await trace("$x = 1\na = coalesce(null, $x)", "a")).toEqual([
            "used $x = 1 < a = coalesce(null, $x)",
        ]);
        expect(await trace("$x = { b = 1 }\na = values($x)", "a.0")).toEqual([
            "used b = 1 < a = values($x)",
        ]);
    });

    test("goes on after a copy was changed", async () => {
        const source = "$x = { a = 1; b = 2 }\n$y = $x\n$y.a = 3\nz = $y";
        expect(await trace(source, "z.a")).toEqual([
            "replaced a = 1 < $y = $x < z = $y",
            "used $y.a = 3 < z = $y",
        ]);
        expect(await trace(source, "z.b")).toEqual(["used b = 2 < $y = $x < z = $y"]);
        expect(await trace(source, "$x.a")).toEqual(["used a = 1"]);
    });

    test("does not guess what only an evaluation can tell", async () => {
        expect(await trace('a = 1\n...ref("b")', "a")).toEqual([
            "used a = 1",
            'possible ...ref("b")',
        ]);
        expect(await trace('"${$x}" = 1', "a")).toEqual(['possible "${$x}" = 1']);
        expect(await trace("a = (x() => { b = 1 } | {})", "a.b")).toEqual(["possible b = 1"]);
        expect(await trace("a = (x() => { b = 1 } | y())", "a.b")).toEqual([
            "possible b = 1",
            "possible a = (x() => { b = 1 } | y())",
        ]);
        expect(await trace("...x()\na ?= 1", "a")).toEqual(["possible ...x()", "possible a ?= 1"]);
        expect(await trace("a = x()\na.b = 1", "a.b")).toEqual([
            "replaced a = x()",
            "used a.b = 1",
        ]);
        expect(await trace("a = x()\na.b = 1", "a.c")).toEqual(["possible a = x()"]);
    });

    test("has every place that a value can come from after a conditional spread", async () => {
        expect(
            await trace("b = 1\n$p = { b = 2 }\n$q = { b = 3 }\n...(x() => $p | $q)", "b"),
        ).toEqual([
            "replaced b = 1",
            "possible b = 2 < ...(x() => $p | $q)",
            "possible b = 3 < ...(x() => $p | $q)",
        ]);
        expect(await trace("b = 1\n$p = { b = 2 }\n...(x() => $p | {})", "b")).toEqual([
            "used b = 1",
            "possible b = 2 < ...(x() => $p | {})",
        ]);
    });

    test("returns nothing for a value that does not exist", async () => {
        expect(await traceValue("a = 1", "b")).toEqual({ steps: [], isComplete: true });
        expect(await trace("a = 1", "a.b")).toEqual([]);
        expect((await analyze("a = 1")).trace([])).toEqual({ steps: [], isComplete: true });
    });

    test("starts from any part of a path in the document", async () => {
        const source = "$a = { b = 1 }\nx = $a.b\n$a.b = 2";
        const analysis = await analyze(source);
        const occurrence = analysis.occurrenceAt(source.indexOf("$a.b") + 3);
        const { steps } = analysis.trace(occurrence!);
        expect(steps.map(({ location }) => location.source)).toEqual(["b = 1"]);
    });

    test("says where the key of a statement is", async () => {
        const source = "a.b = { c = 1 }";
        const [step] = (await traceValue(source, "a.b")).steps;
        expect(step?.location).toEqual({
            file: "file:///app.bconf",
            range: { from: 0, to: source.length },
            source,
            target: { from: 0, to: 3 },
        });
    });

    test("stops when there is too much to follow", async () => {
        // Each value has two possible sources, and each of those has two again.
        const lines = Array.from(
            { length: 40 },
            (_, index) =>
                `$x${index + 1} = { ...x(); a = $x${index}.a; ...x(); a ?= $x${index}.a }`,
        );
        const analysis = await analyze(["$x0 = { a = 1 }", ...lines].join("\n"));
        const { steps, isComplete } = analysis.trace(readPath("$x40.a"));
        expect(isComplete).toBe(false);
        expect(steps.length).toBeLessThanOrEqual(500);
    });
});

describe("variables", () => {
    test("has the variables of every block", async () => {
        const source =
            "$a = 1\n$a.b = 2\nc = { $d = 1 }\ne = [{ $f = 1 }]\n@export { $a; $g = 1 }\n@x { $h = 1 }";
        expect(listVariables(await analyze(source))).toEqual([
            ["$a", true],
            ["c.$d", false],
            ["e[0].$f", false],
            [undefined, true],
            [undefined, false],
        ]);
    });
});

describe("calls", () => {
    test("have the name of what they are assigned to", async () => {
        const source =
            "$a = @type int\nb = { c = @type int }\n@schema @type int\nd = [@type int]\n$e = @type { f = @type int }";
        const { calls } = await analyze(source);
        const types = calls.filter(({ node }) => node.name === "@type");
        expect(types.map(({ name }) => name)).toEqual(["$a", "b.c", "@schema", "d", "$e", "$e.f"]);
    });
});

describe("listTraceStatements", () => {
    test("has a statement that several steps went through once, after them", async () => {
        expect(await list("$a = { x = 1 }\n$a.x = 2\n$b = $a\nc = $b", "c")).toEqual([
            "used $a = { x = 1 }",
            "used $a.x = 2",
            "through $b = $a",
            "through c = $b",
        ]);
    });

    test("keeps the order of changes", async () => {
        expect(await list("$a = 1\nb = $a\nb = 2\nb ?= 3", "b")).toEqual([
            "replaced $a = 1",
            "through b = $a",
            "used b = 2",
            "skipped b ?= 3",
        ]);
    });

    test.each([
        ["point = @type [@type int, @type float]", "point.items.0.kind"],
        ["ports = [...[8080, 8443], 9000]", "ports.1"],
        ["server = @type { port ?= @type int }", "server.keys.port.kind"],
    ])("has a statement that wrote the value and passed it on once in %j", async (source, path) => {
        const statements = await list(source, path);
        expect(new Set(statements.map((text) => text.replace(/^\w+ /, ""))).size).toBe(
            statements.length,
        );
        expect(statements.at(-1)).toContain(source);
    });
});

test("listValueSources has what set the value, and not what passed it on", async () => {
    const { steps } = await traceValue("$a = 1\nb = $a\nb = 2\nb ?= 3", "b");
    expect(listValueSources(steps).map(({ source }) => source)).toEqual(["$a = 1", "b = 2"]);
});

describe("countValueChanges", () => {
    test("counts the statements after the first one that had an effect", async () => {
        expect(await count("$x = 1")).toBe(0);
        expect(await count("$x = 1\n$x = 2\n$x ?= 3")).toBe(1);
        expect(await count("$y = { a = 1 }\n$y.a = 2\n$x = $y")).toBe(0);
    });
});
