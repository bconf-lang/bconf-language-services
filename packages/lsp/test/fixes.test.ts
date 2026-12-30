import { afterAll, beforeAll, expect, test } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
    CodeActionRequest,
    PublishDiagnosticsNotification,
    type CodeAction,
    type Diagnostic,
} from "vscode-languageserver/node";
import { connection, initialized, open, startServer, stopServer, type Opened } from "./client.ts";

const problems = new Map<string, Diagnostic[]>();

beforeAll(async () => {
    await startServer();
    connection.onNotification(PublishDiagnosticsNotification.type, ({ uri, diagnostics }) => {
        problems.set(uri, diagnostics);
    });
});

afterAll(stopServer);

async function actions(
    { textDocument, position }: Opened,
    diagnostics: Diagnostic[],
    only?: string[],
): Promise<CodeAction[]> {
    const found = await connection.sendRequest(CodeActionRequest.type, {
        textDocument,
        range: { start: position, end: position },
        context: { diagnostics, ...(only && { only }) },
    });
    return found as CodeAction[];
}

test("offers what could be written instead", async () => {
    const opened = await open("$port = 1\na = $prot\nb = lowr('x')");
    const { uri } = opened.textDocument;
    await expect.poll(() => problems.get(uri)).toHaveLength(2);
    const [name, unknown] = problems.get(uri)!;

    const [fix, ...others] = await actions(opened, [name!]);
    expect(others).toEqual([]);
    expect(fix).toMatchObject({ title: "Change to $port", kind: "quickfix", diagnostics: [name] });
    expect(TextDocument.applyEdits(opened.document, fix!.edit!.changes![uri]!)).toBe(
        "$port = 1\na = $port\nb = lowr('x')",
    );

    const titles = (await actions(opened, [name!, unknown!])).map(({ title }) => title);
    expect(titles).toEqual([
        "Change to $port",
        "Change to lower",
        "Declare lowr",
        "Ignore this lint.unknown-function problem",
    ]);
    expect(initialized.capabilities.codeActionProvider).toEqual({ codeActionKinds: ["quickfix"] });
});

test("offers nothing for other problems, or if something else is asked for", async () => {
    const opened = await open("$port = 1\na = $prot");
    const { uri } = opened.textDocument;
    await expect.poll(() => problems.get(uri)).toHaveLength(1);
    const [name] = problems.get(uri)!;
    expect(await actions(opened, [])).toEqual([]);
    expect(await actions(opened, [{ ...name!, source: "other" }])).toEqual([]);
    expect(await actions(opened, [{ ...name!, code: "eval.undefined-key" }])).toEqual([]);
    expect(await actions(opened, [name!], ["refactor"])).toEqual([]);
    expect(await actions(opened, [name!], ["quickfix"])).toHaveLength(1);
});
