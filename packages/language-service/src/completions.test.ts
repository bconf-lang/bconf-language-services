import { describe, expect, test } from "vitest";
import type { Analysis } from "@bconf/language-service";
import {
    findBracketPairs,
    findBuiltinTypeAt,
    findCallAt,
    findCompletionsAt,
    findFunctionAt,
    summarizeType,
    summarizeValue,
    writeEntry,
    writeSignature,
    writeType,
    writeValue,
    type Completion,
} from "@bconf/language-service/editor";
import { analyze, readPath } from "../test/helpers.ts";

/** Analyzes a document in which `‸` marks a position. */
async function at(marked: string): Promise<{ analysis: Analysis; offset: number }> {
    const offset = marked.indexOf("‸");
    return { analysis: await analyze(marked.replace("‸", "")), offset };
}

async function complete(marked: string): Promise<Completion[]> {
    const { analysis, offset } = await at(marked);
    return findCompletionsAt(analysis, offset);
}

const SCHEMA = `@schema {
    debug ?= @type boolean
    port = @type int : { desc = "Where it *listens*"; deprecated }
    "log level" = ("info" | "it's")
}
`;

describe("findCompletionsAt", () => {
    test("says what is known about a key, with the required ones first", async () => {
        const items = await complete(`${SCHEMA}‸`);
        const keys = items.filter(({ kind }) => kind === "key");
        expect(keys.map(({ name, isRequired }) => [name, isRequired])).toEqual([
            ["port", true],
            ["log level", true],
            ["debug", false],
        ]);
        expect(keys[0]).toMatchObject({
            insert: "port",
            range: { from: SCHEMA.length, to: SCHEMA.length },
            isExpected: true,
            isBuiltin: false,
            isDeprecated: true,
            description: "Where it *listens*",
        });
        expect(writeType(keys[0]!.type!)).toBe("int");
        expect(keys[1]?.insert).toBe('"log level"');
    });

    test.each([
        ['"log level" = ‸', ['"info"', '"it\'s"'], ['"info"', '"it\'s"']],
        ['"log level" = "in‸', ["info", "it's"], ["info", "it's"]],
        // A string in single quotes cannot have one in it.
        ['"log level" = \'in‸', ["info"], ["info"]],
    ])("has the values of a type in %j", async (source, names, inserts) => {
        const values = (await complete(SCHEMA + source)).filter(({ kind }) => kind === "value");
        expect(values.map(({ name }) => name)).toEqual(names);
        expect(values.map(({ insert }) => insert)).toEqual(inserts);
    });

    test("has the value of a key that is there, and not of one that only a type describes", async () => {
        const items = await complete(
            "@schema { a = { b = @type int; c = @type int } }\na = { b = 1 }\na.‸",
        );
        expect(items.map(({ name, isExpected, entry }) => [name, isExpected, entry])).toEqual([
            ["c", true, undefined],
            ["b", false, { exists: "yes", value: { kind: "int", value: 1 } }],
        ]);
    });

    test("has functions with their signatures", async () => {
        const items = await complete('@declare modifier up2 : { desc = "a *b*" }\nx = u‸');
        const find = (name: string): Completion | undefined =>
            items.find((item) => item.name === name);
        expect(find("upper")).toMatchObject({ kind: "modifier", isBuiltin: true, insert: "upper" });
        expect(find("up2")).toMatchObject({ isBuiltin: false, description: "a *b*" });
        const { name, signature } = find("upper")!;
        expect(writeSignature(name, signature!)).toEqual({
            text: "upper(arg: string): string",
            parameters: [{ from: 6, to: 17 }],
        });
        const directives = await complete("@im‸");
        expect(directives.find((item) => item.name === "@import")).toMatchObject({
            kind: "directive",
            range: { from: 0, to: 3 },
        });
    });
});

describe("statements in a block", () => {
    const DECLARED = `$v = 1
@declare modifier build : { params = [{ type = @type { fast = @type boolean } }] }
@declare directive go : { params = [{ type = @type { fast = @type boolean; sub = {} } }] }
`;

    /** The names of what is offered, with one word for all of the directives. */
    async function names(marked: string): Promise<string> {
        const items = await complete(DECLARED + marked);
        const found = items.map(({ kind, name }) => (kind === "directive" ? "@..." : name));
        return [...new Set(found)].join(" ");
    }

    test.each([
        ["@bconf { ‸ }", "version"],
        ["@bconf {\n    ‸", "version"],
        ['@bconf { version = "0.7"; ‸ }', ""],
        ['@import "./a.bconf" { ‸ }', "optional"],
        ["@declare modifier m : { params = [{ ‸ }] }", "name type optional"],
        ["@go { ‸ }", "fast sub"],
        ["x = build({ ‸ })", "fast"],
        ["x = @type { ‸ }", ""],
        ["@schema { a = { ‸ } }", ""],
        ["@export { ‸ }", "$v"],
    ])("are only the ones that it can have in %j", async (source, expected) => {
        expect(await names(source)).toBe(expected);
    });

    test.each(["‸", "s = { ‸ }", "@nope { ‸ }", "x = nope({ ‸ })", "@export { $a = { ‸ } }"])(
        "can be any in %j",
        async (source) => {
            expect(await names(source)).toBe("$v @...");
        },
    );

    test("has the versions of bconf that are supported", async () => {
        const versions = (await complete("@bconf { version = ‸ }")).filter(
            ({ isExpected }) => isExpected,
        );
        expect(versions.map(({ insert }) => insert)).toEqual(['"0.7"', '"0.7.0"', '"0.7.1"']);
        const quoted = await complete('@bconf { version = "0‸" }');
        expect(quoted.map(({ insert }) => insert)).toEqual(["0.7", "0.7.0", "0.7.1"]);
    });
});

describe("functions", () => {
    test.each([
        ["x = clamp(1, ‸)", "clamp", 1, 1],
        ["x = max(1, 2, ‸)", "max", 2, 0],
        ["x = upper(1, ‸)", "upper", 1, undefined],
        ["x = nope(‸)", "nope", 0, undefined],
        ["x = max(min(1), ‸)", "max", 1, 0],
    ])("finds the call and the parameter in %j", async (source, name, argument, parameter) => {
        const { analysis, offset } = await at(source);
        expect(findCallAt(analysis, offset)).toMatchObject({ name, argument });
        expect(findCallAt(analysis, offset)?.parameter).toBe(parameter);
    });

    test("finds the call of a directive", async () => {
        const { analysis, offset } = await at("@declare directive log : { deprecated }\n@log ‸");
        expect(findCallAt(analysis, offset)).toMatchObject({
            type: "directive",
            name: "@log",
            argument: 0,
            signature: { isDeprecated: true },
        });
    });

    test("finds what is at an offset", async () => {
        const { analysis, offset } = await at('$v = @import "./a.bconf"\nx = up‸per("a")');
        expect(findFunctionAt(analysis, offset)).toMatchObject({
            name: "upper",
            range: { from: 29, to: 34 },
            isBuiltin: true,
        });
        expect(findFunctionAt(analysis, offset + 5)).toBeUndefined();
        expect(findFunctionAt(analysis, 6)).toMatchObject({
            name: "@import",
            signature: undefined,
        });
        expect(analysis.importAt(16)?.file).toBe("file:///a.bconf");
        expect(analysis.importAt(offset)).toBeUndefined();

        const typed = await at("x = @type in‸t");
        expect(findBuiltinTypeAt(typed.analysis, typed.offset)).toMatchObject({
            name: "int",
            range: { from: 10, to: 13 },
        });
        expect(findBuiltinTypeAt(typed.analysis, 6)).toBeUndefined();
    });
});

describe("the path of `ref()`", () => {
    const KEYS = '"a b" = { c = 1 }\n"a\\tb" = { d = 1 }\n"it\'s" = { e = 1 }\n';

    test.each([
        [`x = ref('"a b".‸')`, ["c"]],
        [`x = ref("'a b'.‸")`, ["c"]],
        [`x = ref("\\"a b\\".‸")`, ["c"]],
        [`x = ref('"a\\tb".‸')`, ["d"]],
        [`x = ref("\\"a\\\\tb\\".‸")`, ["d"]],
        ['x = ref("\\"it\'s\\".‸")', ["e"]],
        [`x = ref("\${1}.‸")`, []],
    ])("has the keys after a name in quotes in %s", async (source, expected) => {
        const items = await complete(KEYS + source);
        expect(items.map(({ name }) => name)).toEqual(expected);
    });

    test.each(['"', "'"])("can go on after a key that was completed in %s", async (quote) => {
        const keys = `${KEYS}"f\\\${" = { g = 1 }\n`;
        const path = (text: string): string => `${keys}x = ref(${quote}${text}‸${quote})`;
        const items = await complete(path(""));
        for (const { insert } of items.slice(0, 4)) {
            // oxlint-disable-next-line no-await-in-loop
            expect(await complete(path(`${insert}.`)), insert).toHaveLength(1);
        }
    });
});

test.each(["\u007F", "\u0085", "\u2028", "\n", "\t", '"', "${"])(
    "a key with %j can be read again after it was completed",
    async (char) => {
        const name = `a${char}b`;
        const escaped = Array.from(name, (letter) =>
            /\w/.test(letter) ? letter : `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ).join("");
        const [item] = await complete(`@schema { "${escaped}" = @type int }\n‸`);
        const { problems, root } = await analyze(`${item!.insert} = 1`);
        expect(problems).toEqual([]);
        expect(root.keys()).toEqual([name]);
    },
);

test("writes values and types", async () => {
    const analysis = await analyze('a = { b = [1, 2.0]; c = env("X") }\nt = @type array :: string');
    expect(writeValue(analysis.root)).toBe(
        [
            "{",
            "    a = {",
            "        b = [ ... ]",
            "        c: string",
            "    }",
            "    t = @type array :: string",
            "}",
        ].join("\n"),
    );
    const { value } = analysis.get([{ type: "key", name: "a" }]);
    expect(summarizeValue(value)).toBe("block");
    const type = analysis.get([{ type: "key", name: "t" }]).value;
    expect(summarizeValue(type)).toBe("@type array :: string");
    expect(type.kind === "block" && type.type && summarizeType(type.type)).toBe("array :: string");
});

test("writes what is not known", async () => {
    const analysis = await analyze(
        'a = { ...x(); b = 1 }\nc = [env("X"), 2]\nd = x()\n$e = (x() => { f = 1 } | {})',
    );
    expect(writeValue(analysis.root)).toBe(
        [
            "{",
            "    a = {",
            "        b = 1",
            "        ...",
            "    }",
            "    c = [<string>, 2]",
            "    d: unknown",
            "    $e:",
            "        | { // if x()",
            "            f = 1",
            "        }",
            "        | {} // otherwise",
            "}",
        ].join("\n"),
    );
    expect(writeEntry("$e.f", { exists: "maybe", value: analysis.get(readPath("d")).value })).toBe(
        "$e.f?: unknown",
    );
});

test("finds the pairs of brackets", async () => {
    const { tokens } = await analyze('a = { b = ["x"] }\nc = (');
    expect(findBracketPairs(tokens).map(({ open, close }) => [open.offset, close.offset])).toEqual([
        [11, 13],
        [10, 14],
        [4, 16],
    ]);
});
