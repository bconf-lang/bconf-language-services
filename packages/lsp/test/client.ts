// Talks to the real command the way an editor does.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
    DidOpenTextDocumentNotification,
    InitializeRequest,
    InitializedNotification,
    StreamMessageReader,
    StreamMessageWriter,
    createProtocolConnection,
    type InitializeResult,
    type Position,
    type ProtocolConnection,
    type TextDocumentClientCapabilities,
} from "vscode-languageserver/node";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** A file that every document can import. */
const BASE =
    '$port = 8080\nserver = {\n    port = $port\n    host = "localhost"\n}\n@export { $port }\n';

let server: ChildProcess;
let count = 0;

export let connection: ProtocolConnection;
export let initialized: InitializeResult;
/** Has `base.bconf`, and is where the documents are. */
export let folder: string;
/** The open documents by their URI. */
export const documents = new Map<string, TextDocument>();

/** @param textDocument What else the editor can do with documents */
export async function startServer(
    initializationOptions?: object,
    textDocument?: TextDocumentClientCapabilities,
): Promise<void> {
    folder = await mkdtemp(join(tmpdir(), "bconf-lsp-"));
    await writeFile(join(folder, "base.bconf"), BASE);
    server = spawn(process.execPath, [MAIN], {
        stdio: ["pipe", "pipe", "inherit"],
        env: { ...process.env, BCONF_SECRET: "do-not-show" },
    });
    connection = createProtocolConnection(
        new StreamMessageReader(server.stdout!),
        new StreamMessageWriter(server.stdin!),
    );
    connection.listen();
    initialized = await connection.sendRequest(InitializeRequest.type, {
        processId: process.pid,
        initializationOptions,
        rootUri: null,
        capabilities: {
            textDocument: {
                completion: { completionItem: { snippetSupport: true } },
                ...textDocument,
            },
        },
    });
    await connection.sendNotification(InitializedNotification.type, {});
}

export async function stopServer(): Promise<void> {
    connection.dispose();
    server.kill();
    await rm(folder, { recursive: true });
}

export type Opened = { textDocument: { uri: string }; position: Position; document: TextDocument };

/**
 * Opens a document next to `base.bconf`. The position is where `|` is in the text, or `‸` for text
 * that has a `|` of its own.
 */
export async function open(marked: string, name?: string): Promise<Opened> {
    const offset = marked.indexOf(marked.includes("‸") ? "‸" : "|");
    const text = offset === -1 ? marked : marked.slice(0, offset) + marked.slice(offset + 1);
    count += 1;
    const uri = pathToFileURL(join(folder, name ?? `test${count}.bconf`)).href;
    const document = TextDocument.create(uri, "bconf", 1, text);
    documents.set(uri, document);
    await connection.sendNotification(DidOpenTextDocumentNotification.type, {
        textDocument: { uri, languageId: "bconf", version: 1, text },
    });
    return { textDocument: { uri }, position: document.positionAt(Math.max(0, offset)), document };
}
