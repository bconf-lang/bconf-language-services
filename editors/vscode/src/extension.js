/** @import {ServerOptions} from "vscode-languageclient/node" */

import * as vscode from "vscode";
import { LanguageClient, State, TransportKind } from "vscode-languageclient/node";

// Everything about the language comes from the server, which tells the client what it can do. New
// features of the server therefore work here without changes.

/** @type {LanguageClient | undefined} */
let client;

/** Starting and stopping happen one at a time, so that there is never more than one server. */
let queue = Promise.resolve();

/**
 * @param {vscode.ExtensionContext} context
 * @returns {Promise<void>}
 */
export function activate(context) {
    // One output for every server that this starts, which keeps its log level.
    const output = vscode.window.createOutputChannel("bconf", { log: true });

    const restart = () =>
        enqueue(async () => {
            await stop();
            client = createClient(context, output);
            await client.start();
        });

    context.subscriptions.push(
        output,
        vscode.commands.registerCommand("bconf.restartServer", restart),
        vscode.workspace.onDidChangeConfiguration(async (event) => {
            if (event.affectsConfiguration("bconf.server.path")) {
                await restart();
            }
        }),
    );

    return restart();
}

/** @returns {Promise<void>} */
export function deactivate() {
    return enqueue(stop);
}

/**
 * @param {() => Promise<void>} task
 * @returns {Promise<void>}
 */
function enqueue(task) {
    // The client has already told the user about a server that failed, and the next task has to run.
    queue = queue.then(task).catch(() => {});
    return queue;
}

/** @returns {Promise<void>} */
async function stop() {
    const previous = client;
    client = undefined;
    // The client restarts a server that crashed, and it can't be stopped while it does.
    if (previous?.state === State.Starting) {
        await previous.start();
    }
    // Only a running client can be stopped.
    if (previous?.isRunning()) {
        await previous.dispose();
    }
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {vscode.LogOutputChannel} outputChannel
 * @returns {LanguageClient}
 */
function createClient(context, outputChannel) {
    // The id is also the section of the `trace.server` setting.
    return new LanguageClient("bconf", "bconf", serverOptions(context), {
        documentSelector: [
            { scheme: "file", language: "bconf" },
            { scheme: "untitled", language: "bconf" },
        ],
        outputChannel,
    });
}

/**
 * @param {vscode.ExtensionContext} context
 * @returns {ServerOptions}
 */
function serverOptions(context) {
    const path = vscode.workspace.getConfiguration("bconf").get("server.path", "").trim();
    if (path === "") {
        const module = context.asAbsolutePath("dist/bconf-lsp/src/server/main.js");
        return { module, transport: TransportKind.ipc };
    }
    if (/\.[cm]?js$/.test(path)) {
        return { module: path, transport: TransportKind.stdio };
    }
    return { command: path, transport: TransportKind.stdio };
}
