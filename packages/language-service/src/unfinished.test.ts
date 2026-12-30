import { describe, expect, test } from "vitest";
import type { Analysis, Range } from "@bconf/language-service";
import { writeKeyPath } from "@bconf/language-service/utils";
import { analyze, listProblems, readPath, show } from "../test/helpers.ts";

const FILES = {
    "base.bconf": '$host = "h"\nport = 1\n@export { $host }',
};

const DOCUMENTS: Record<string, string> = {
    variables: '$name = "app"\n$port = 8080\nserver = { id = "${$name}-${$port}"; port = $port }',
    blocks: "$cfg = {\n    $v = 1\n    a.b = [1, 2]\n    a.b[0] = $v\n}\nc = $cfg.a.b[-1]\nd = $cfg.$v",
    modifiers:
        '$list = [env("A", "b"), "c"]\nn = len($list)\nk = keys({ x = 1 })\nu = upper($list[1])',
    resolvers:
        '$env = env("E")\n$prod = eq($env, "prod")\nport = ($prod => 443 | 8080)\nm ?= (false => 1 | 2)',
    spreads:
        '$base = { a = 1 }\n$more = [1, 2]\nx = { ...$base; b = [...$more, 3] }\ny = ref("x.b")',
    imports: '$b = @import "./base.bconf"\nhost = $b.$host\n...$b\n@export { $b; $h = $b.port }',
    directives:
        '@bconf { version = "0.7" }\n@declare modifier f\n$a = f(1)\nb = $a\n@export {\n    $c = $a\n}',
    dynamic: '$k = "key"\n"${$k}" = 1\n"${$k}_2".c = 2\nv = ref("key")\nw = defined("key_2.c")',
    strings: "a = '''\n    raw\n    '''\nb = \"\"\"\n    ${true} text\n    \"\"\"\nc = 'q'",
};

type UndefinedName = { code: string; range: Range; name: string };

const NAME_CHARACTER = /[^\s"#$'(),./:;<=>?@[\\\]`{|}]/;

/** Checks that the ranges of everything that is reported are in the source. */
function expectRanges({ source, problems, occurrences, variables, imports }: Analysis): void {
    const ranges = [
        ...problems.flatMap(({ range, related }) => [range, ...related.map((r) => r.range)]),
        ...occurrences.map(({ range }) => range),
        ...variables.map(({ range }) => range),
        ...imports.flatMap(({ range, path }) => [range, path]),
    ];
    const outside = ranges.filter(
        ({ from, to }) => !(from >= 0 && from <= to && to <= source.length),
    );
    expect(outside, JSON.stringify(source)).toEqual([]);
}

/** Uses the parts of the API that an editor asks for while someone types. */
function query(analysis: Analysis): void {
    const { length } = analysis.source;
    for (const offset of [0, Math.floor(length / 2), length]) {
        analysis.variablesAt(offset);
        analysis.nodesAt(offset);
        analysis.occurrenceAt(offset);
        show(analysis.rootAt(offset));
    }
    show(analysis.root);
    for (const { path } of analysis.variables) {
        if (path !== undefined) {
            analysis.trace(path);
            writeKeyPath(path);
        }
    }
    for (const name of analysis.root.keys()) {
        analysis.trace([{ type: "key", name }]);
    }
}

function undefinedNames({ problems, source }: Analysis): UndefinedName[] {
    return problems
        .filter(({ code }) => code.startsWith("eval.undefined-"))
        .map(({ code, range }) => ({ code, range, name: source.slice(range.from, range.to) }));
}

/* oxlint-disable no-await-in-loop -- there are too many documents for one time */
describe("unfinished documents", () => {
    test.each(Object.entries(DOCUMENTS))("has no errors for %s", async (_, source) => {
        const found = listProblems(await analyze(source, FILES));
        expect(found.filter((problem) => problem.startsWith("error "))).toEqual([]);
    });

    test.each(Object.entries(DOCUMENTS))("analyzes every prefix of %s", async (_, document) => {
        const wrong: string[] = [];
        for (let end = 0; end <= document.length; end++) {
            const source = document.slice(0, end);
            const analysis = await analyze(source, FILES);
            expectRanges(analysis);
            query(analysis);
            for (const { range, name } of undefinedNames(analysis)) {
                // A name that is only half written may well not exist.
                if (!NAME_CHARACTER.test(document[range.to] ?? " ")) {
                    wrong.push(`${name} in ${JSON.stringify(source)}`);
                }
            }
        }
        expect(wrong).toEqual([]);
    });

    test.each(Object.entries(DOCUMENTS))(
        "analyzes %s with a character inserted or removed",
        async (_, document) => {
            const wrong: string[] = [];
            const edits = ["{", "}", "[", "]", "(", ")", '"', "'", "="];
            for (let at = 0; at <= document.length; at++) {
                const sources = edits.map((c) => document.slice(0, at) + c + document.slice(at));
                if (edits.includes(document[at]!)) {
                    sources.push(document.slice(0, at) + document.slice(at + 1));
                }
                for (const source of sources) {
                    const analysis = await analyze(source, FILES);
                    expectRanges(analysis);
                    query(analysis);
                    // The names that the edited document still declares.
                    const declared = new Set(source.match(/(?<=^\s*)\$[\w-]+(?=\s*=)/gm));
                    for (const { code, name } of undefinedNames(analysis)) {
                        if (code === "eval.undefined-variable" && declared.has(name)) {
                            wrong.push(`${name} in ${JSON.stringify(source)}`);
                        }
                    }
                }
            }
            expect(wrong.slice(0, 5)).toEqual([]);
        },
    );

    test.each([
        ["a = 1\nb = \nc = 3", { a: 1, c: 3 }],
        ["a = 1\n= 2\nc = 3", { a: 1, c: 3 }],
        ["a = 1\nb = }\nc = 3", { a: 1, c: 3 }],
        ["a = 1\nb = ]\nc = 3", { a: 1, c: 3 }],
        ["a = 1\nb = 007\nc = 3", { a: 1, c: 3 }],
        ["a = 1\nb = env(\nc = 3", { a: 1 }],
        ["a = 1\nb = [1,\n", { a: 1 }],
        ["a = 1\nb = {", { a: 1 }],
        ["a = {\n    b = \n    c = 2\n}\nd = 4", { a: { c: 2 }, d: 4 }],
        ["a = [1, , 2]\nc = 3", { c: 3 }],
    ])("keeps the other values of %j", async (source, expected) => {
        const analysis = await analyze(source);
        expect(show(analysis.root)).toMatchObject(expected);
        expect(listProblems(analysis).some((p) => p.startsWith("error syntax."))).toBe(true);
    });

    // A string ends with its line at the latest, so the next line is a statement again.
    // The parser takes everything up to the next quote as a part of the string.
    test("does not miss what is in a string that is not closed", async () => {
        const analysis = await analyze('$a = 1\nb = "x\n$c = 3\nd = [$a, $c]');
        expect(show(analysis.root)).toEqual({ $a: 1, $c: 3, b: "?", d: [1, 3] });
        expect(listProblems(analysis).filter((problem) => !problem.includes("syntax."))).toEqual(
            [],
        );
    });

    test.each([
        "$x = \ny = $x",
        "$x = ]\ny = $x.a",
        '$x = "abc\ny = $x',
        "$x = lower(\ny = $x",
        "$x = { a = \n}\ny = $x.a",
        "$x = { a = 1\ny = $x.a",
        "$x. = 1\ny = $x",
        'x.y = \nz = ref("x.y")',
        "$x = @import\ny = $x.a",
        '$x = @import "./base.bconf\ny = $x.port',
        "@export { $x = \n}\n",
        "$x = (true => \ny = $x",
    ])("does not report what a broken statement declares: %j", async (source) => {
        const analysis = await analyze(source, FILES);
        expect(undefinedNames(analysis)).toEqual([]);
    });

    // These are what is in the editor right after typing `ref(`, if it closes the bracket.
    test.each(["a = ref()", "a = defined()"])("does not throw on %j", async (source) => {
        await expect(analyze(source)).resolves.toBeDefined();
    });

    test("has an unknown value for a key that is not finished", async () => {
        const analysis = await analyze("a = \nb = 2");
        expect(analysis.get(readPath("a")).value.kind).toBe("unknown");
        expect(show(analysis.get(readPath("b")).value)).toBe(2);
    });
});
