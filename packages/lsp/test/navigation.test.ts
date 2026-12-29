import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { TextDocument } from "vscode-languageserver-textdocument";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
    DefinitionRequest,
    DidChangeTextDocumentNotification,
    DocumentHighlightRequest,
    DocumentLinkRequest,
    DocumentSymbolRequest,
    FoldingRangeRequest,
    HoverRequest,
    type DocumentSymbol,
    type Location,
    type MarkupContent,
    type Range,
} from "vscode-languageserver/node";
import {
    connection,
    documents,
    folder,
    initialized,
    open,
    startServer,
    stopServer,
} from "./client.ts";

beforeAll(() => startServer());
afterAll(stopServer);

/** @returns The text in a range, of an open document or of `base.bconf` */
async function textAt(uri: string, range: Range): Promise<string> {
    const document =
        documents.get(uri) ??
        TextDocument.create(uri, "bconf", 1, await readFile(new URL(uri), "utf8"));
    return document.getText(range);
}

async function hover(marked: string): Promise<string | undefined> {
    const { textDocument, position } = await open(marked);
    const result = await connection.sendRequest(HoverRequest.type, { textDocument, position });
    return result === null ? undefined : (result.contents as MarkupContent).value;
}

async function define(marked: string): Promise<string | null> {
    const { textDocument, position } = await open(marked);
    const result = (await connection.sendRequest(DefinitionRequest.type, {
        textDocument,
        position,
    })) as Location | null;
    if (result === null) {
        return null;
    }
    const { uri, range } = result;
    const name = uri === textDocument.uri ? "here" : uri.slice(uri.lastIndexOf("/") + 1);
    return `${name} ${range.start.line}:${range.start.character} ${await textAt(uri, range)}`.trim();
}

test("says what it can do", () => {
    expect(initialized.capabilities).toMatchObject({
        hoverProvider: true,
        definitionProvider: true,
        documentHighlightProvider: true,
        documentSymbolProvider: true,
        foldingRangeProvider: true,
        documentLinkProvider: {},
        completionProvider: { triggerCharacters: [".", "$", "@", '"', "'"] },
        signatureHelpProvider: { triggerCharacters: ["(", ",", " "] },
    });
});

describe("hover", () => {
    test("shows the value of a variable, and where it was set", async () => {
        const result = await hover("$port = 80\nport = $po|rt");
        expect(result).toContain("```bconf\n$port = 80\n```");
        expect(result).toContain("Set on [line 1](");
        expect(result).toContain(".bconf#L1)");
    });

    test("does not list the statement that it is in", async () => {
        expect(await hover("po|rt = 80")).toBe("```bconf\nport = 80\n```");
    });

    test("says in how many places a value is set", async () => {
        const source = '$a = 1\n$a = 2\n$a ?= 3\nb = $a\nc = ref("|b")';
        // Other editors than the extension cannot do anything with a link.
        expect(await hover(source)).toBe("```bconf\nb = 2\n```\n\nSet in 2 places");
    });

    test("follows a value into an imported file", async () => {
        const result = await hover('$base = @import "./base.bconf"\nx = $base.server.po|rt');
        expect(result).toContain("```bconf\n$base.server.port = 8080\n```");
        expect(result).toContain("Set in [base\\.bconf:1](");
    });

    test("writes blocks and arrays out", async () => {
        expect(await hover('a = { b = 1; "c d" = [1, 2] }\nx = ref("|a")')).toContain(
            '```bconf\na = {\n    b = 1\n    "c d" = [1, 2]\n}\n```',
        );
    });

    test("says that a value is unknown, and never shows an environment variable", async () => {
        const value = await hover('a = env("BCONF_SECRET")\nb = ref("|a")');
        expect(value).toContain("```bconf\na: string\n```");
        expect(value).not.toContain("do-not-show");
    });

    test("says when a value may not exist", async () => {
        const source = '$a = (bool(env("X")) => { b = 1 } | {})\nx = $a.‸b';
        expect(await hover(source)).toContain("$a.b?: any");
    });

    test("shows the signature of a built-in modifier", async () => {
        const result = await hover("a = cla|mp(1, 2, 3)");
        expect(result).toContain("clamp(value: int | float, min: int | float, max: int | float)");
        expect(result).toContain("`value`, but not below `min`");
        expect(await hover("a = nope|()")).toBeUndefined();
    });

    test("keeps text from a document in code", async () => {
        const text = "![x](http://localhost/a) ``` ````";
        const value = await hover(`$a = "${text}"\nb = |$a`);
        const fence = "`".repeat(5);
        expect(value).toContain(`${fence}bconf\n$a = "${text}"\n${fence}\n`);
    });

    test("has nothing for what has no value", async () => {
        expect(await hover("a = $nope|")).toBeUndefined();
        expect(await hover("// a com|ment")).toBeUndefined();
        expect(await hover("a = 1|0")).toBeUndefined();
    });
});

describe("go to definition", () => {
    test("goes to where a variable and a key are first written", async () => {
        expect(await define("$a = 1\n$a = 2\nb = $|a")).toBe("here 0:0 $a");
        expect(await define('a = { b = 1 }\nc = ref("a.|b")')).toBe("here 0:6 b");
    });

    test("goes into an imported file", async () => {
        const source = '...@import "./base.bconf"\nx = ref("server.|port")';
        expect(await define(source)).toBe("base.bconf 2:4 port");
    });

    test("goes to the file of an import path", async () => {
        expect(await define('a = @import "./ba|se.bconf"')).toBe("base.bconf 0:0");
        expect(await define('a = @import "./base.bconf|"')).toBe("base.bconf 0:0");
        expect(await define('a = @import "./no|pe.bconf"')).toBeNull();
    });
});

test("highlights every use of a variable and of a key", async () => {
    const { textDocument, position, document } = await open(
        "$a = 1\n$a = 2\nb = { c = $a }\nd = $|a",
    );
    const found = await connection.sendRequest(DocumentHighlightRequest.type, {
        textDocument,
        position,
    });
    expect(found?.map(({ range, kind }) => `${document.offsetAt(range.start)} ${kind}`)).toEqual([
        "0 3",
        "7 3",
        "24 2",
        "33 2",
    ]);
});

test("has an outline", async () => {
    const { textDocument } = await open(
        '$port = 80\nserver = {\n  hosts = [{ name = "a" }]\n}\n@export { $port }',
    );
    const symbols = (await connection.sendRequest(DocumentSymbolRequest.type, {
        textDocument,
    })) as DocumentSymbol[];
    const show = (list: DocumentSymbol[]): unknown[] =>
        list.map(({ name, detail, children = [] }) =>
            children.length > 0 ? [name, show(children)] : `${name} ${detail}`,
        );
    expect(show(symbols)).toEqual([
        "$port 80",
        ["server", [["hosts", [["[0]", ['name "a"']]]]]],
        ["@export", ["$port undefined"]],
    ]);
});

test("folds brackets, comments and long strings", async () => {
    const { textDocument } = await open(
        '// one\n// two\na = {\n  b = [\n    1,\n  ]\n}\nc = """\n  text\n  """\nd = { e = 1 }\nf = max(\n  1,\n)',
    );
    const ranges = await connection.sendRequest(FoldingRangeRequest.type, { textDocument });
    expect(ranges?.map(({ startLine, endLine }) => `${startLine}-${endLine}`)).toEqual([
        "0-1",
        "2-5",
        "3-4",
        "7-8",
        "11-12",
    ]);
});

test("links the paths of imports to their files", async () => {
    const { textDocument, document } = await open(
        'a = @import "./base.bconf"\nb = @import "./nope.bconf"\n$n = "base"\nc = @import "./${$n}.bconf"',
    );
    const links = await connection.sendRequest(DocumentLinkRequest.type, { textDocument });
    const base = pathToFileURL(join(folder, "base.bconf")).href;
    expect(links?.map(({ range, target }) => [document.getText(range), target])).toEqual([
        ["./base.bconf", base],
        ['"./${$n}.bconf"', base],
    ]);
});

test("answers about the text that the document has now", async () => {
    const { textDocument } = await open("$a = 1\nx = $a");
    const position = { line: 1, character: 5 };
    void connection.sendNotification(DidChangeTextDocumentNotification.type, {
        textDocument: { ...textDocument, version: 2 },
        contentChanges: [{ text: "$a = 2\nx = $a" }],
    });
    const result = await connection.sendRequest(HoverRequest.type, { textDocument, position });
    const { value } = result!.contents as MarkupContent;
    expect(value).toContain("$a = 2");
});
