import { afterAll, beforeAll, expect, test } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
    DidChangeConfigurationNotification,
    DocumentFormattingRequest,
    DocumentRangeFormattingRequest,
    type Range,
} from "vscode-languageserver/node";
import { connection, initialized, open, startServer, stopServer } from "./client.ts";

beforeAll(() => startServer({ format: { splitStatements: "always", indentWidth: 8, nope: 1 } }));

afterAll(stopServer);

async function format(source: string, range?: Range, options = {}): Promise<string | null> {
    const { textDocument, document } = await open(source);
    const params = { textDocument, options: { tabSize: 2, insertSpaces: true, ...options } };
    const edits = await (range === undefined
        ? connection.sendRequest(DocumentFormattingRequest.type, params)
        : connection.sendRequest(DocumentRangeFormattingRequest.type, { ...params, range }));
    return edits && TextDocument.applyEdits(document, edits);
}

test("formats a document with the indentation of the editor", async () => {
    expect(initialized.capabilities).toMatchObject({
        documentFormattingProvider: true,
        documentRangeFormattingProvider: true,
    });
    expect(await format("a={\nb=1;c=2}")).toBe("a = {\n  b = 1\n  c = 2\n}\n");
    expect(await format("a={\nb=1}", undefined, { insertSpaces: false })).toBe(
        "a = {\n\tb = 1\n}\n",
    );
});

test("only formats the selected lines", async () => {
    const lines = "a = {\nb=1\nc=2\nd=3\n}\n";
    const selection = { start: { line: 2, character: 0 }, end: { line: 3, character: 0 } };
    expect(await format(lines, selection)).toBe("a = {\nb=1\n  c = 2\nd=3\n}\n");
});

test("does not format a document with a syntax error", async () => {
    expect(await format("a=1\nb=[1")).toBe("a=1\nb=[1");
});

test("uses the settings when they change", async () => {
    await connection.sendNotification(DidChangeConfigurationNotification.type, {
        settings: { bconf: { format: { blockSpacing: false } } },
    });
    expect(await format("a = { b = 1; c = 2 }\n")).toBe("a = {b = 1; c = 2}\n");
});
