import { afterAll, beforeAll, expect, test } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
    DidChangeConfigurationNotification,
    DocumentFormattingRequest,
    DocumentRangeFormattingRequest,
    RegistrationRequest,
    UnregistrationRequest,
    type Range,
} from "vscode-languageserver/node";
import { connection, initialized, open, startServer, stopServer } from "./client.ts";

beforeAll(() =>
    startServer({ format: { options: { splitStatements: "always", indentWidth: 8, nope: 1 } } }),
);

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
    expect(await format("a = [1")).toBeNull();
});

function change(settings: object): Promise<void> {
    return connection.sendNotification(DidChangeConfigurationNotification.type, {
        settings: { bconf: settings },
    });
}

test("uses the settings when they change", async () => {
    await change({ format: { options: { blockSpacing: false } } });
    expect(await format("a = { b = 1; c = 2 }\n")).toBe("a = {b = 1; c = 2}\n");
});

test("does not format while it is turned off", async () => {
    await change({ format: { enabled: false } });
    expect(await format("a=1\n")).toBeNull();
    await change({ format: { enabled: true } });
    expect(await format("a=1\n")).toBe("a = 1\n");
    await change({ format: { enabled: false } });
    // It is on unless somebody turns it off.
    await change({});
    expect(await format("a=1\n")).toBe("a = 1\n");
});

test("only offers to format while it is turned on, so that another formatter can", async () => {
    const dynamic = { dynamicRegistration: true };
    await stopServer();
    await startServer(
        { format: { enabled: false } },
        { formatting: dynamic, rangeFormatting: dynamic },
    );
    expect(initialized.capabilities).toMatchObject({
        documentFormattingProvider: false,
        documentRangeFormattingProvider: false,
    });

    const offered = new Map<string, string>();
    connection.onRequest(RegistrationRequest.type, ({ registrations }) => {
        registrations.forEach(({ id, method }) => offered.set(id, method));
    });
    connection.onRequest(UnregistrationRequest.type, ({ unregisterations }) => {
        unregisterations.forEach(({ id }) => offered.delete(id));
    });
    const both = ["textDocument/formatting", "textDocument/rangeFormatting"];
    await change({ format: { enabled: true } });
    await expect.poll(() => [...offered.values()]).toEqual(both);
    await change({ format: { enabled: false } });
    await expect.poll(() => [...offered.values()]).toEqual([]);
    // Somebody can also change it faster than the editor answers.
    await Promise.all([true, false, true].map((enabled) => change({ format: { enabled } })));
    await expect.poll(() => [...offered.values()]).toEqual(both);
});
