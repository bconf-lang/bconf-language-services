import { fork, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";
import { afterAll, beforeAll, expect, test } from "vitest";
import config from "../rolldown.config.js";

const fromRoot = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));

let server: ChildProcess | undefined;

beforeAll(async () => {
    await build(config);
}, 30_000);

afterAll(() => {
    server?.kill();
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

test("the bundled server reports problems", async () => {
    // The extension starts the server like this, and talks to it over the channel of Node.js.
    server = fork(fromRoot("dist/bconf-lsp/src/server/main.js"), ["--node-ipc"]);
    const initialized = next((message) => message.id === 1);
    server.send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { processId: process.pid, rootUri: null, capabilities: {} },
    });
    const { version } = JSON.parse(
        readFileSync(fromRoot("../../packages/bconf-lsp/package.json"), "utf8"),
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
                uri: "file:///app.bconf",
                languageId: "bconf",
                version: 1,
                text: "port = ]",
            },
        },
    });
    expect((await published).params).toMatchObject({
        diagnostics: [{ source: "bconf", code: "syntax.unexpected" }],
    });
});
