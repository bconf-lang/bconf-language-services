import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
    DidChangeTextDocumentNotification,
    DidCloseTextDocumentNotification,
    DidOpenTextDocumentNotification,
    ExitNotification,
    InitializeRequest,
    PublishDiagnosticsNotification,
    ShutdownRequest,
    StreamMessageReader,
    StreamMessageWriter,
    createProtocolConnection,
    type InitializeResult,
    type ProtocolConnection,
    type PublishDiagnosticsParams,
} from "vscode-languageserver/node";

// These run the real command, so that they also cover how an editor starts it.
const MAIN = fileURLToPath(new URL("../src/server/main.js", import.meta.url));
const uri = "file:///app.bconf";

let server: ChildProcess;
let connection: ProtocolConnection;
let initialized: InitializeResult;

/** Resolves with the next problems that the server sends. Call it before the change. */
function nextDiagnostics(): Promise<PublishDiagnosticsParams> {
    return new Promise((resolve) => {
        const listener = connection.onNotification(
            PublishDiagnosticsNotification.type,
            (params) => {
                listener.dispose();
                resolve(params);
            },
        );
    });
}

async function open(text: string): Promise<PublishDiagnosticsParams> {
    const diagnostics = nextDiagnostics();
    await connection.sendNotification(DidOpenTextDocumentNotification.type, {
        textDocument: { uri, languageId: "bconf", version: 1, text },
    });
    return diagnostics;
}

describe("the server", () => {
    beforeEach(async () => {
        server = spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "inherit"] });
        connection = createProtocolConnection(
            new StreamMessageReader(server.stdout!),
            new StreamMessageWriter(server.stdin!),
        );
        connection.listen();
        initialized = await connection.sendRequest(InitializeRequest.type, {
            processId: process.pid,
            rootUri: null,
            capabilities: {},
        });
    });

    afterEach(() => {
        connection.dispose();
        server.kill();
    });

    test("says what it is", () => {
        expect(initialized.serverInfo?.name).toBe("bconf-lsp");
    });

    test("reports problems with their range", async () => {
        const { diagnostics, version } = await open('name = "😀" ]\nport = 8080');
        expect(version).toBe(1);
        expect(diagnostics).toMatchObject([
            {
                severity: 1,
                source: "bconf",
                code: "syntax.unexpected",
                range: { start: { line: 0, character: 12 }, end: { line: 0, character: 13 } },
            },
        ]);
    });

    test("follows changes", async () => {
        expect((await open("port = \n")).diagnostics).toHaveLength(1);

        const fixed = nextDiagnostics();
        await connection.sendNotification(DidChangeTextDocumentNotification.type, {
            textDocument: { uri, version: 2 },
            contentChanges: [
                {
                    range: { start: { line: 0, character: 7 }, end: { line: 0, character: 7 } },
                    text: "8080",
                },
            ],
        });
        expect(await fixed).toEqual({ uri, version: 2, diagnostics: [] });
    });

    test("clears the problems of a closed document", async () => {
        expect((await open("port = ")).diagnostics).toHaveLength(1);

        const closed = nextDiagnostics();
        await connection.sendNotification(DidCloseTextDocumentNotification.type, {
            textDocument: { uri },
        });
        expect((await closed).diagnostics).toEqual([]);
    });

    test("stops when the editor asks it to", async () => {
        const exited = new Promise((resolve) => {
            server.once("exit", resolve);
        });
        await connection.sendRequest(ShutdownRequest.type);
        await connection.sendNotification(ExitNotification.type);
        expect(await exited).toBe(0);
    });
});

test("--version prints the version", () => {
    const { stdout } = spawnSync(process.execPath, [MAIN, "--version"], { encoding: "utf8" });
    expect(stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
});
