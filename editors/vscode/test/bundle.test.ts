import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "rolldown";
import { afterAll, beforeAll, expect, test } from "vitest";
import config from "../rolldown.config.ts";

const fromRoot = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));

let server: ChildProcess | undefined;
let folder: string | undefined;

beforeAll(async () => {
    await build(config);
}, 30_000);

afterAll(() => {
    server?.kill();
    if (folder !== undefined) {
        rmSync(folder, { recursive: true });
    }
});

/** Resolves with the next message from the server that matches. */
function next(matches: (message: Message) => boolean): Promise<Message> {
    return new Promise((resolve) => {
        const listener = (message: Message): void => {
            if (matches(message)) {
                server?.off("message", listener);
                resolve(message);
            }
        };
        server?.on("message", listener);
    });
}

interface Message {
    id?: number;
    method?: string;
    params?: unknown;
    result?: unknown;
}

test("the bundled server reports problems, also about imported files", async () => {
    folder = mkdtempSync(join(tmpdir(), "bconf-"));
    writeFileSync(join(folder, "ports.bconf"), "http = 80\n");

    // The extension starts the server like this, and talks to it over the channel of Node.js.
    server = fork(fromRoot("dist/server/src/main.js"), ["--node-ipc"]);
    const initialized = next((message) => message.id === 1);
    server.send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { processId: process.pid, rootUri: null, capabilities: {} },
    });
    const { version } = JSON.parse(
        readFileSync(fromRoot("../../packages/lsp/package.json"), "utf8"),
    ) as { version: string };
    expect((await initialized).result).toMatchObject({
        serverInfo: { name: "bconf-lsp", version },
    });

    const published = next((message) => message.method === "textDocument/publishDiagnostics");
    server.send({ jsonrpc: "2.0", method: "initialized", params: {} });
    server.send({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: {
            textDocument: {
                uri: pathToFileURL(join(folder, "app.bconf")).href,
                languageId: "bconf",
                version: 1,
                text: '$ports = @import "./ports.bconf"\ntls = $ports.https\nport = ]',
            },
        },
    });
    expect((await published).params).toMatchObject({
        diagnostics: [
            { source: "bconf", message: "Undefined key `https`. Did you mean `http`?" },
            { source: "bconf", code: "syntax.unexpected" },
        ],
    });
});
