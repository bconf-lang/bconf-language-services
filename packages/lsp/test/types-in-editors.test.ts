// What an editor gets for types, schemas and declared functions.

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
    CompletionRequest,
    DiagnosticTag,
    HoverRequest,
    PublishDiagnosticsNotification,
    SignatureHelpRequest,
    type CompletionItem,
    type Diagnostic,
    type MarkupContent,
    type SignatureHelp,
} from "vscode-languageserver/node";
import { connection, documents, open, startServer, stopServer } from "./client.ts";

const published = new Map<string, Diagnostic[]>();

async function diagnose(marked: string): Promise<Diagnostic[]> {
    const { textDocument } = await open(marked);
    return vi.waitUntil(() => published.get(textDocument.uri));
}

beforeAll(async () => {
    await startServer();
    connection.onNotification(PublishDiagnosticsNotification.type, ({ uri, diagnostics }) => {
        published.set(uri, diagnostics);
    });
});
afterAll(stopServer);

const TYPES = `@schema {
    mode = ("dev" | "prod")
    server ?= { port = @type int : { desc = "The *port*" }; old ?= @type string : { deprecated } }
    level ?= (1 | 2 | null)
    debug ?= @type boolean
}
@declare modifier build : {
    desc = "Builds <it>"
    params = [{ name = "options"; type = @type { fast = @type boolean : { desc = "Faster" } } }]
    returns = @type int : { min = 0 }
}
@declare directive log : { deprecated; params = [{ name = "when"; type = @type word }] }
`;

async function complete(marked: string): Promise<CompletionItem[]> {
    const { textDocument, position } = await open(TYPES + marked);
    const result = await connection.sendRequest(CompletionRequest.type, { textDocument, position });
    return result as CompletionItem[];
}

/** The items that come from types, in the order in which editors show them. */
async function labels(marked: string): Promise<string[]> {
    return (await complete(marked))
        .filter(({ sortText }) => sortText !== undefined)
        .toSorted((a, b) => (a.sortText! < b.sortText! ? -1 : 1))
        .map(({ label }) => label);
}

async function hover(marked: string): Promise<string | undefined> {
    const { textDocument, position } = await open(TYPES + marked);
    const result = await connection.sendRequest(HoverRequest.type, { textDocument, position });
    return result === null ? undefined : (result.contents as MarkupContent).value;
}

async function help(marked: string): Promise<SignatureHelp | null> {
    const { textDocument, position } = await open(TYPES + marked);
    return connection.sendRequest(SignatureHelpRequest.type, { textDocument, position });
}

describe("completion", () => {
    test.each([
        ["the keys of the schema, with the required ones first", "‸", "mode debug level server"],
        ["a key that is being written", "mo‸", "mode debug level server"],
        ["the keys that are not set yet", 'mode = "dev"; ‸', "debug level server"],
        ["the keys of a nested block", "server = { ‸ }", "port old"],
        ["the keys after a dot", "server.‸", "port old"],
        ["the keys after a dot that are not set yet", "server.port = 1; server.‸", "old"],
        ["the keys of an argument", "x = build({ ‸ })", "fast"],
        ["the values of a union", "mode = ‸", '"dev" "prod"'],
        ["numbers and null", "level = ‸", "1 2 null"],
        ["booleans", "debug = ‸", "false true"],
        ["nothing where any string can be", "server = { old = ‸ }", ""],
        ["no keys that nothing describes", "x = { ‸ }", ""],
    ])("has %s", async (_name, marked, expected) => {
        expect((await labels(marked)).join(" ")).toBe(expected);
    });

    test.each(['mode = "‸"', 'mode = "d‸"', "mode = '‸'", 'mode = "‸'])(
        "has the allowed strings in %j",
        async (marked) => {
            expect((await complete(marked)).map(({ label }) => label)).toEqual(["dev", "prod"]);
        },
    );

    test("replaces what is written of a key", async () => {
        const items = await complete("server = { po‸ }");
        expect(items.find(({ label }) => label === "port")).toMatchObject({
            detail: "int",
            documentation: "The *port*",
            textEdit: { newText: "port", range: { start: { character: 11 } } },
        });
        expect(items.find(({ label }) => label === "old")).toMatchObject({
            detail: "string (optional)",
            tags: [1],
        });
    });

    test.each(["$t = @type ‸", "$t = @type in‸", "$t = @type array :: ‸", "@schema (int | ‸)"])(
        "has the names of types in %j",
        async (marked) => {
            expect(await labels(marked)).toEqual(expect.arrayContaining(["int", "block", "self"]));
        },
    );

    test("has the details of a type", async () => {
        const found = await complete("$t = @type int : { mi‸ }");
        expect(found.map(({ label }) => label)).toContain("max");
        expect(await complete("$t = @type int ‸")).toEqual([]);
    });

    test("has declared functions, and what can be declared", async () => {
        const modifiers = await complete("x = ‸");
        expect(modifiers.find(({ label }) => label === "build")).toMatchObject({
            detail: "build(options: block): int : { min = 0 }",
            documentation: { value: "Builds \\<it\\>" },
            textEdit: { newText: "build($0)" },
        });
        const directives = await complete("@‸");
        expect(directives.find(({ label }) => label === "@log")).toMatchObject({ tags: [1] });
        const kinds = await complete("@declare ‸");
        expect(kinds.map(({ label }) => label)).toEqual(["modifier", "directive"]);
    });
});

describe("hover", () => {
    test("shows the type of a key and what it is for", async () => {
        expect(await hover("server = { po‸rt = 1 }")).toBe(
            "```bconf\nport = 1\n```\n\n```bconf\n@type int\n```\n\nThe \\*port\\*",
        );
        expect(await hover('server.ol‸d = ""')).toContain("**Deprecated**");
    });

    test("shows a type the way it is written", async () => {
        const value = await hover('$‸t = @type { a = @type int; b ?= 5 } : { desc = "![x](y)" }');
        expect(value).toBe(
            "```bconf\n$t = @type {\n    a = @type int\n    b ?= 5\n}\n```\n\n\\!\\[x\\]\\(y\\)",
        );
    });

    test("explains the name of a type", async () => {
        expect(await hover("$t = @type array :: in‸t")).toContain("An integer");
        expect(await hover("@log in‸t")).toBeUndefined();
    });

    test("shows what a declared function takes and returns", async () => {
        expect(await hover("x = bu‸ild({ fast = true })")).toBe(
            "```bconf\nbuild(options: block): int : { min = 0 }\n```\n\nBuilds \\<it\\>",
        );
        expect(await hover("@l‸og now")).toContain("@log(when: word)");
        expect(await hover("$‸n = build({ fast = true })")).toContain("@type int : { min = 0 }");
    });
});

describe("argument help", () => {
    test("has the parameters of declared functions", async () => {
        expect(await help("x = build(‸)")).toMatchObject({
            activeParameter: 0,
            signatures: [{ label: "build(options: block): int : { min = 0 }" }],
        });
        expect(await help("@log ‸")).toMatchObject({
            activeParameter: 0,
            signatures: [{ documentation: { value: "**Deprecated**" } }],
        });
        expect(await help("@nope ‸")).toBeNull();
    });
});

test("marks what is deprecated, and what does not match in another file", async () => {
    const first = await diagnose(
        `${TYPES}mode = "dev"\nserver.port = 1\nserver.old = "x"\n@log now‸`,
    );
    expect(first.map(({ tags, code }) => [tags, code])).toEqual([
        [[DiagnosticTag.Deprecated], "lint.deprecated"],
        [[DiagnosticTag.Deprecated], "lint.deprecated"],
    ]);

    const second = await diagnose(
        '@schema { server = { port = @type string; host = @type string } }\n...@import "./base.bconf"',
    );
    expect(second).toHaveLength(1);
    const [place] = second[0]?.relatedInformation ?? [];
    expect(place?.location.uri).toMatch(/\/base\.bconf$/);
    expect(place?.location.range).toEqual({
        start: { line: 2, character: 4 },
        end: { line: 2, character: 16 },
    });
    expect(documents.has(place!.location.uri)).toBe(false);
});
