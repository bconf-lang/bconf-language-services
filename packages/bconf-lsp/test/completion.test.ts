import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
    CompletionRequest,
    SignatureHelpRequest,
    type CompletionItem,
} from "vscode-languageserver/node";
import { connection, open, startServer, stopServer } from "./client.ts";

beforeAll(() => startServer());
afterAll(stopServer);

async function complete(marked: string): Promise<CompletionItem[]> {
    const { textDocument, position } = await open(marked);
    const result = await connection.sendRequest(CompletionRequest.type, { textDocument, position });
    return result as CompletionItem[];
}

async function labels(marked: string): Promise<string[]> {
    return (await complete(marked)).map(({ label }) => label);
}

describe("completion", () => {
    test("has the variables that can be used", async () => {
        const items = await complete('$a = 1\n$b = {\n  $c = "x"\n  d = $|\n}\n$later = 2');
        expect(items.map(({ label, detail }) => `${label} ${detail}`)).toEqual(['$c "x"', "$a 1"]);
    });

    test("replaces what is written of the name", async () => {
        const [item] = await complete("$abc = 1\nx = $ab|");
        expect(item?.textEdit).toMatchObject({
            newText: "$abc",
            range: { start: { line: 1, character: 4 }, end: { line: 1, character: 7 } },
        });
    });

    test.each([
        "$c = { a = 1; $v = 2 }\nx = $c.|",
        "$c = { a = 1; $v = 2 }\nx = $c.a|",
        "$c = { a = 1; $v = 2 }\n$c.|",
        '$c = { a = 1; $v = 2 }\nx = "${$c.|}"',
        "$c = [{ a = 1; $v = 2 }]\nx = $c[0].|",
        's = { c = { a = 1; $v = 2 } }\nx = ref("s.c.|")',
        "s = { c = { a = 1; $v = 2 } }\nx = defined('s.c.a|')",
    ])("has the keys and variables after a dot in %j", async (source) => {
        expect(await labels(source)).toEqual(["a", "$v"]);
    });

    test("has the keys of a block in an imported file", async () => {
        expect(await labels('$base = @import "./base.bconf"\nx = $base.server.|')).toEqual([
            "port",
            "host",
        ]);
        expect(await labels('...@import "./base.bconf"\nx = ref("server.|")')).toEqual([
            "port",
            "host",
        ]);
    });

    test("has the keys and variables of the document in ref()", async () => {
        expect(await labels('$v = 1\na = 2\nx = ref("|")\nlater = 3')).toEqual(["a", "$v"]);
    });

    test("quotes keys that cannot be written as they are", async () => {
        const [plain] = await complete('$a = { "b c" = 1 }\nx = $a.|');
        expect(plain?.textEdit).toMatchObject({ newText: '"b c"' });
        const [quoted] = await complete('a = { "b c" = 1 }\nx = ref("a.|")');
        expect(quoted?.textEdit).toMatchObject({ newText: '\\"b c\\"' });
    });

    test("has the built-in modifiers where a value starts", async () => {
        const sources = ["a = |", "a = up|", "a = [1, |]", "a = max(1,\n  |)", "a = (| | 1)"];
        const found = await Promise.all(sources.map(labels));
        expect(found.map((names) => names.includes("upper"))).toEqual(sources.map(() => true));
        const items = await complete("a = up|");
        expect(items.find(({ label }) => label === "upper")).toMatchObject({
            detail: "upper(arg: string): string",
            insertTextFormat: 2,
            textEdit: { newText: "upper($0)" },
        });
        const named = await complete("a = up|(1)");
        expect(named.find(({ label }) => label === "upper")?.textEdit).toMatchObject({
            newText: "upper",
        });
    });

    test.each(["@|", "a = @im|", "...@|"])(
        "has the directives after an @ in %j",
        async (source) => {
            expect(await labels(source)).toContain("@import");
        },
    );

    test.each([
        "// $|",
        '$a = 1\nx = "$|"',
        'x = "a.|"',
        "x = 1.|",
        "x = 1 |",
        "po|",
        "s { x = 1 }\n{ a|",
        "x = $nope.|",
        'x = env("X").|',
        'x = @import "|"',
    ])("has nothing in %j", async (source) => {
        expect(await labels(source)).toEqual([]);
    });
});

/** @returns The signature that is shown, and the argument that is marked in it */
async function help(marked: string): Promise<string | null> {
    const { textDocument, position } = await open(marked);
    const result = await connection.sendRequest(SignatureHelpRequest.type, {
        textDocument,
        position,
    });
    const signature = result?.signatures[0];
    if (signature === undefined) {
        return null;
    }
    const active = signature.parameters![result!.activeParameter ?? 0]?.label;
    const [from, to] = Array.isArray(active) ? active : [0, 0];
    return `${signature.label} @ ${signature.label.slice(from, to)}`;
}

describe("argument help", () => {
    test("marks the argument that the position is in", async () => {
        const clamp = "clamp(value: int | float, min: int | float, max: int | float): int | float";
        expect(await help("a = clamp(|")).toBe(`${clamp} @ value: int | float`);
        expect(await help("a = clamp(1, |)")).toBe(`${clamp} @ min: int | float`);
        expect(await help('a = clamp(1, len("a,b"), |)')).toBe(`${clamp} @ max: int | float`);
        expect(await help("a = env(|")).toBe(
            "env(name: string, fallback?: string): string @ name: string",
        );
    });

    test("keeps to the last argument of one that takes any number", async () => {
        expect(await help("a = max(1, 2, 3, |")).toBe(
            "max(...args: int | float): int | float @ ...args: int | float",
        );
    });

    test("is about the innermost call", async () => {
        expect(await help("a = max(min(|), 2)")).toContain("min(");
        expect(await help("a = max(min(1), |)")).toContain("max(");
        expect(await help("a = max(1)|")).toBeNull();
        expect(await help("a = nope(|")).toBeNull();
    });
});
