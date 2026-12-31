import { afterAll, beforeAll, expect, test } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
    CodeActionRequest,
    DidChangeConfigurationNotification,
    PublishDiagnosticsNotification,
    type CodeAction,
    type Diagnostic,
} from "vscode-languageserver/node";
import { connection, initialized, open, startServer, stopServer, type Opened } from "./client.ts";

const problems = new Map<string, Diagnostic[]>();

async function start(initializationOptions?: object): Promise<void> {
    await startServer(initializationOptions);
    connection.onNotification(PublishDiagnosticsNotification.type, ({ uri, diagnostics }) => {
        problems.set(uri, diagnostics);
    });
}

beforeAll(() => start());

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

test("only looks for lint problems while the linter is turned on", async () => {
    await stopServer();
    const rules = { "lint.unknown-function": "info" };
    await start({ lint: { rules, enabled: false } });
    const opened = await open("$port = 1\na = $prot\nb = lowr('x')\nc = [1");
    const { uri } = opened.textDocument;
    const codes = (): unknown => problems.get(uri)?.map(({ code }) => code);
    const change = (lint: object): Promise<void> =>
        connection.sendNotification(DidChangeConfigurationNotification.type, {
            settings: { bconf: { lint: { rules, ...lint } } },
        });

    const others = ["eval.undefined-variable", "syntax.unclosed"];
    const all = ["eval.undefined-variable", "lint.unknown-function", "syntax.unclosed"];
    await expect.poll(codes).toEqual(others);
    await change({ enabled: true });
    await expect.poll(codes).toEqual(all);
    const reported = problems.get(uri)!;
    // The levels of the rules are still the ones from before.
    expect(reported[1]).toMatchObject({ severity: 3 });
    expect(await actions(opened, reported)).toHaveLength(4);

    await change({ enabled: false });
    await expect.poll(codes).toEqual(others);
    // An editor can still ask about the problems from before.
    expect(await actions(opened, reported)).toMatchObject([{ title: "Change to $port" }]);
    // It is on unless somebody turns it off.
    await change({});
    await expect.poll(codes).toEqual(all);
});
