import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
    DidChangeWorkspaceFoldersNotification,
    DidOpenTextDocumentNotification,
    InitializeRequest,
    InitializedNotification,
    PrepareRenameRequest,
    ReferencesRequest,
    RenameRequest,
    StreamMessageReader,
    StreamMessageWriter,
    createProtocolConnection,
    type InitializeResult,
    type ProtocolConnection,
    type TextDocumentPositionParams,
    type WorkspaceEdit,
} from "vscode-languageserver/node";

// A project on the disk, because most of its files are not open.
const MAIN = fileURLToPath(new URL("../src/server/main.ts", import.meta.url));
const FILES: Record<string, string> = {
    "app/lib.bconf": '$host = "a"\nport = 1\n@export { $host }',
    "app/sub dir/main.bconf": '$l = @import "../lib.bconf"\nx = $l.$host\ny = $l.port',
    "app/node_modules/dep/dep.bconf": '$l = @import "../../lib.bconf"\nx = $l.$host',
    "app/.hidden/hidden.bconf": '$l = @import "../lib.bconf"\nx = $l.$host',
    "outside.bconf": '$l = @import "./app/lib.bconf"\nx = $l.$host',
};

let root: string;
let server: ChildProcess;
let connection: ProtocolConnection;

const uriOf = (name: string): string => pathToFileURL(join(root, name)).href;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bconf-project-"));
    for (const [name, text] of Object.entries(FILES)) {
        // oxlint-disable-next-line no-await-in-loop
        await mkdir(dirname(join(root, name)), { recursive: true });
        // oxlint-disable-next-line no-await-in-loop
        await writeFile(join(root, name), text);
    }
});

afterEach(async () => {
    connection.dispose();
    server.kill();
    await rm(root, { recursive: true });
});

async function start(folders: string[], documentChanges = true): Promise<InitializeResult> {
    server = spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "inherit"] });
    connection = createProtocolConnection(
        new StreamMessageReader(server.stdout!),
        new StreamMessageWriter(server.stdin!),
    );
    connection.listen();
    const result = await connection.sendRequest(InitializeRequest.type, {
        processId: process.pid,
        rootUri: null,
        workspaceFolders: folders.map((name) => ({ uri: uriOf(name), name })),
        capabilities: {
            workspace: { workspaceFolders: true, workspaceEdit: { documentChanges } },
            textDocument: { rename: { prepareSupport: true } },
        },
    });
    await connection.sendNotification(InitializedNotification.type, {});
    return result;
}

/** Opens a file, and returns the position of a text in it. */
async function open(name: string, at: string): Promise<TextDocumentPositionParams> {
    const uri = uriOf(name);
    const text = FILES[name]!;
    await connection.sendNotification(DidOpenTextDocumentNotification.type, {
        textDocument: { uri, languageId: "bconf", version: 7, text },
    });
    const document = TextDocument.create(uri, "bconf", 7, text);
    return { textDocument: { uri }, position: document.positionAt(text.indexOf(at)) };
}

async function findReferences(
    params: TextDocumentPositionParams,
    includeDeclaration = true,
): Promise<string[]> {
    const found = await connection.sendRequest(ReferencesRequest.type, {
        ...params,
        context: { includeDeclaration },
    });
    return (found ?? []).map(({ uri, range: { start: from } }) => {
        const name = decodeURIComponent(uri.slice(uriOf("").length)).replace(/^\//, "");
        return `${name}:${from.line + 1}:${from.character + 1}`;
    });
}

/** @returns The files after an edit, only the ones that it changes */
function apply({ documentChanges, changes }: WorkspaceEdit): Record<string, string> {
    const edits = documentChanges
        ? documentChanges.flatMap((change) =>
              "textDocument" in change ? [[change.textDocument.uri, change.edits] as const] : [],
          )
        : Object.entries(changes ?? {});
    return Object.fromEntries(
        edits.map(([uri, textEdits]) => {
            const name = Object.keys(FILES).find((file) => uriOf(file) === uri)!;
            const document = TextDocument.create(uri, "bconf", 0, FILES[name]!);
            return [name, TextDocument.applyEdits(document, textEdits as never)];
        }),
    );
}

const RENAMED = {
    "app/lib.bconf": '$name = "a"\nport = 1\n@export { $name }',
    "app/sub dir/main.bconf": '$l = @import "../lib.bconf"\nx = $l.$name\ny = $l.port',
};

test("says what it can do", async () => {
    expect((await start(["app"])).capabilities).toMatchObject({
        referencesProvider: true,
        renameProvider: { prepareProvider: true },
        workspace: { workspaceFolders: { supported: true } },
    });
});

describe("references", () => {
    test("finds uses in files that are not open", async () => {
        await start(["app"]);
        const at = await open("app/lib.bconf", "$host");
        expect(await findReferences(at)).toEqual([
            "app/lib.bconf:1:1",
            "app/lib.bconf:3:11",
            "app/sub dir/main.bconf:2:8",
        ]);
        expect(await findReferences(at, false)).toEqual([
            "app/lib.bconf:3:11",
            "app/sub dir/main.bconf:2:8",
        ]);
    });

    test("looks in folders that are added later", async () => {
        await start([]);
        const at = await open("app/lib.bconf", "port");
        expect(await findReferences(at)).toEqual(["app/lib.bconf:2:1"]);
        await connection.sendNotification(DidChangeWorkspaceFoldersNotification.type, {
            event: { added: [{ uri: uriOf("app"), name: "app" }], removed: [] },
        });
        expect(await findReferences(at)).toEqual([
            "app/lib.bconf:2:1",
            "app/sub dir/main.bconf:3:8",
        ]);
    });
});

describe("rename", () => {
    test("shows the name that is renamed", async () => {
        await start(["app"]);
        const at = await open("app/lib.bconf", "$host");
        expect(await connection.sendRequest(PrepareRenameRequest.type, at)).toEqual({
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            placeholder: "$host",
        });
        const position = { line: 0, character: 9 };
        expect(await connection.sendRequest(PrepareRenameRequest.type, { ...at, position })).toBe(
            null,
        );
    });

    test("changes the files of the project, and says which version of the open ones", async () => {
        await start(["app"]);
        const at = await open("app/lib.bconf", "$host");
        const edit = await connection.sendRequest(RenameRequest.type, { ...at, newName: "name" });
        expect(apply(edit!)).toEqual(RENAMED);
        expect(edit?.documentChanges).toMatchObject([
            { textDocument: { uri: uriOf("app/lib.bconf"), version: 7 } },
            { textDocument: { uri: uriOf("app/sub dir/main.bconf"), version: null } },
        ]);
    });

    test("works in an editor that does not know versions", async () => {
        await start(["app"], false);
        const at = await open("app/lib.bconf", "$host");
        const edit = await connection.sendRequest(RenameRequest.type, { ...at, newName: "name" });
        expect(edit?.documentChanges).toBeUndefined();
        expect(apply(edit!)).toEqual(RENAMED);
    });

    test("does not change files outside of the folder", async () => {
        await start(["app/sub dir"]);
        const at = await open("app/sub dir/main.bconf", "$host");
        await open("outside.bconf", "$host");
        const edit = await connection.sendRequest(RenameRequest.type, { ...at, newName: "name" });
        expect(Object.keys(apply(edit!))).toEqual(["app/sub dir/main.bconf"]);
    });

    test("says why it is refused", async () => {
        await start(["app"]);
        const at = await open("app/sub dir/main.bconf", "x");
        await expect(
            connection.sendRequest(RenameRequest.type, { ...at, newName: "y" }),
        ).rejects.toThrow("`y` is already used here: main.bconf, line 3");
    });
});
