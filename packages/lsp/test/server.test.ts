import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
    DidChangeConfigurationNotification,
    DidChangeTextDocumentNotification,
    DidChangeWatchedFilesNotification,
    DidCloseTextDocumentNotification,
    DidOpenTextDocumentNotification,
    DidSaveTextDocumentNotification,
    ExitNotification,
    FileChangeType,
    InitializeRequest,
    InitializedNotification,
    PublishDiagnosticsNotification,
    RegistrationRequest,
    ShutdownRequest,
    StreamMessageReader,
    StreamMessageWriter,
    createProtocolConnection,
    type Diagnostic,
    type InitializeResult,
    type ProtocolConnection,
    type PublishDiagnosticsParams,
    type RegistrationParams,
} from "vscode-languageserver/node";

// These run the real command, so that they also cover how an editor starts it.
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const uri = "file:///app.bconf";

let server: ChildProcess;
let connection: ProtocolConnection;
let initialized: InitializeResult;

/** Resolves with the next problems that the server sends for a document. Call it before the change. */
function nextDiagnostics(target = uri): Promise<PublishDiagnosticsParams> {
    return new Promise((resolve) => {
        const listener = connection.onNotification(
            PublishDiagnosticsNotification.type,
            (params) => {
                if (params.uri === target) {
                    listener.dispose();
                    resolve(params);
                }
            },
        );
    });
}

async function open(text: string, target = uri): Promise<PublishDiagnosticsParams> {
    const diagnostics = nextDiagnostics(target);
    await connection.sendNotification(DidOpenTextDocumentNotification.type, {
        textDocument: { uri: target, languageId: "bconf", version: 1, text },
    });
    return diagnostics;
}

function reasons({ diagnostics }: PublishDiagnosticsParams): Diagnostic["message"][] {
    return diagnostics.map(({ message }) => message);
}

/** The problems as `severity code tags`. */
function list({ diagnostics }: PublishDiagnosticsParams): string[] {
    return diagnostics.map(({ severity, code, tags = [] }) => `${severity} ${code} ${tags.join()}`);
}

describe("the server", () => {
    let registered: Promise<RegistrationParams>;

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
            capabilities: { workspace: { didChangeWatchedFiles: { dynamicRegistration: true } } },
        });
        registered = new Promise((resolve) => {
            connection.onRequest(RegistrationRequest.type, (params) => {
                resolve(params);
            });
        });
        await connection.sendNotification(InitializedNotification.type, {});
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

    test("marks an unused variable as unnecessary", async () => {
        expect((await open("$port = 8080")).diagnostics).toMatchObject([
            { severity: 2, code: "lint.unused-variable", tags: [1] },
        ]);
    });

    test("reports lint rules as the settings say", async () => {
        const text = "port = 80\nport = { http = 80 }\nport ?= {}\na = (1 | 2)\n$c = 1";
        const change = async (settings: object): Promise<string[]> => {
            const published = nextDiagnostics();
            await connection.sendNotification(DidChangeConfigurationNotification.type, {
                settings,
            });
            return list(await published);
        };

        expect(list(await open(text))).toEqual([
            "2 lint.already-set ",
            "2 lint.already-set 1",
            "2 lint.unreachable-branch 1",
            "2 lint.unused-variable 1",
        ]);
        const rules = {
            "lint.already-set": "error",
            "lint.unreachable-branch": "off",
            // These are ignored.
            "lint.unused-variable": "loud",
            "lint.nope": "off",
            constructor: "off",
        };
        expect(await change({ bconf: { lint: { rules } } })).toEqual([
            "1 lint.already-set ",
            "1 lint.already-set 1",
            "2 lint.unused-variable 1",
        ]);
        expect(
            await change({
                bconf: { lint: { rules: { all: "off", "lint.already-set": "info" } } },
            }),
        ).toEqual(["3 lint.already-set ", "3 lint.already-set 1"]);
        // Without `rules`, which is how version 0.1.0 had it.
        const old = { all: "off", "lint.already-set": "info" };
        expect(await change({ bconf: { lint: old } })).toHaveLength(2);
        expect(
            await change({ bconf: { lint: { ...old, rules: { "lint.already-set": "off" } } } }),
        ).toEqual([]);
        expect(await change({ bconf: { lint: "off" } })).toHaveLength(4);
    });

    test("checks a document again when an open one that it imports changes", async () => {
        const ports = "file:///ports.bconf";
        await open("@export { $http = 80 }", ports);
        const source = '$ports = @import "ports.bconf"\nport = $ports.$https';
        expect(reasons(await open(source))).toEqual([
            "Undefined variable `$https`. Did you mean `$http`?",
        ]);

        const checked = nextDiagnostics();
        await connection.sendNotification(DidChangeTextDocumentNotification.type, {
            textDocument: { uri: ports, version: 2 },
            contentChanges: [{ text: "@export { $https = 443 }" }],
        });
        expect((await checked).diagnostics).toEqual([]);
    });

    test("does not load a remote file", async () => {
        const { diagnostics } = await open('a = @import "https://example.com/a.bconf"');
        expect(diagnostics).toMatchObject([{ severity: 3, code: "import.not-loaded" }]);
    });

    test("does not look for the imports of a document that is not on the disk", async () => {
        const { diagnostics } = await open('a = @import "./b.bconf"', "git:/repo/a.bconf");
        expect(diagnostics).toMatchObject([{ severity: 3, code: "import.not-loaded" }]);
    });

    describe("with files on the disk", () => {
        let folder: string;
        let main: string;

        beforeEach(async () => {
            folder = await mkdtemp(join(tmpdir(), "bconf-lsp-"));
            // Editors escape more than they have to.
            main = pathToFileURL(join(folder, "main.bconf")).href.replaceAll("-", "%2D");
        });

        afterEach(async () => {
            await rm(folder, { recursive: true });
        });

        test("reads what a document imports", async () => {
            await writeFile(join(folder, "ports.bconf"), "http = 80");
            const source = '$ports = @import "ports.bconf"\na = $ports.http\nb = $ports.https';
            expect(reasons(await open(source, main))).toEqual([
                "Undefined key `https`. Did you mean `http`?",
            ]);
        });

        test("prefers the text of an open document, until it is closed", async () => {
            const ports = pathToFileURL(join(folder, "ports.bconf")).href;
            await writeFile(join(folder, "ports.bconf"), "http = 80");
            await open("https = 443", ports);
            const source = '$ports = @import "ports.bconf"\na = $ports.http';
            expect(reasons(await open(source, main))).toEqual([
                "Undefined key `http`. Did you mean `https`?",
            ]);

            const checked = nextDiagnostics(main);
            await connection.sendNotification(DidCloseTextDocumentNotification.type, {
                textDocument: { uri: ports },
            });
            expect((await checked).diagnostics).toEqual([]);
        });

        test("checks a document again when a file that it imports is created", async () => {
            expect(await registered).toMatchObject({
                registrations: [{ registerOptions: { watchers: [{ globPattern: "**/*.bconf" }] } }],
            });
            expect((await open('a = @import "new.bconf"', main)).diagnostics).toMatchObject([
                { severity: 1, code: "eval.file-load-failed" },
            ]);

            await writeFile(join(folder, "new.bconf"), "a = 1");
            const checked = nextDiagnostics(main);
            await connection.sendNotification(DidChangeWatchedFilesNotification.type, {
                changes: [
                    {
                        uri: pathToFileURL(join(folder, "new.bconf")).href,
                        type: FileChangeType.Created,
                    },
                ],
            });
            expect((await checked).diagnostics).toEqual([]);
        });

        test("reads files again when a document is saved", async () => {
            expect((await open('a = @import "new.bconf"', main)).diagnostics).toHaveLength(1);

            await writeFile(join(folder, "new.bconf"), "a = 1");
            const checked = nextDiagnostics(main);
            await connection.sendNotification(DidSaveTextDocumentNotification.type, {
                textDocument: { uri: main },
            });
            expect((await checked).diagnostics).toEqual([]);
        });

        test("reports an import of a file that is not UTF-8", async () => {
            await writeFile(join(folder, "latin.bconf"), Buffer.from('a = "\xe9"', "latin1"));
            const { diagnostics } = await open('a = @import "latin.bconf"', main);
            expect(diagnostics).toMatchObject([
                { severity: 1, message: "File `latin.bconf` is not valid UTF-8" },
            ]);
        });

        test("does not read a file that is far too large", async () => {
            await writeFile(join(folder, "large.bconf"), "a = 1\n".repeat(1_000_000));
            const { diagnostics } = await open('a = @import "large.bconf"', main);
            expect(diagnostics).toMatchObject([{ severity: 3, code: "import.not-loaded" }]);
        });

        test("does not read what is not a file", async () => {
            expect((await open('a = @import "."', main)).diagnostics).toMatchObject([
                { severity: 1, code: "eval.file-load-failed" },
            ]);
        });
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
