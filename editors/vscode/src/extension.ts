import * as vscode from "vscode";
import {
    DidChangeConfigurationNotification,
    LanguageClient,
    State,
    TransportKind,
    type Location,
    type Position,
    type ServerOptions,
} from "vscode-languageclient/node";
import { allowImport, allowedImports, watchPermissions } from "./permissions.ts";
import { showPlaces } from "./places.ts";

// Everything about the language comes from the server, which tells the client what it can do. New
// features of the server therefore work here without changes.

/** The only command that a hover can link to. */
const SHOW_PLACES = "bconf.showPlaces";

let client: LanguageClient | undefined;

/** Starting and stopping happen one at a time, so that there is never more than one server. */
let queue = Promise.resolve();

export function activate(context: vscode.ExtensionContext): Promise<void> {
    // One output for every server that this starts, which keeps its log level.
    const output = vscode.window.createOutputChannel("bconf", { log: true });

    const restart = (): Promise<void> =>
        enqueue(async () => {
            await stop();
            client = createClient(context, output);
            await client.start();
        });

    context.subscriptions.push(
        output,
        vscode.commands.registerCommand("bconf.restartServer", restart),
        vscode.commands.registerCommand("bconf.allowImport", (entry: unknown) =>
            allowImport(vscode, entry),
        ),
        vscode.commands.registerCommand(
            SHOW_PLACES,
            (uri: string, position: Position, locations: Location[]) =>
                showPlaces(vscode, uri, position, locations),
        ),
        ...watchPermissions(vscode, sendSettings),
        vscode.workspace.onDidChangeConfiguration(async (event) => {
            if (event.affectsConfiguration("bconf.server.path")) {
                await restart();
            }
            if (
                event.affectsConfiguration("bconf.lint") ||
                event.affectsConfiguration("bconf.format") ||
                event.affectsConfiguration("bconf.formatter")
            ) {
                await sendSettings();
            }
        }),
    );

    return restart();
}

export function deactivate(): Promise<void> {
    return enqueue(stop);
}

function enqueue(task: () => Promise<void>): Promise<void> {
    // The client has already told the user about a server that failed, and the next task has to run.
    queue = queue.then(task).catch(() => {});
    return queue;
}

/** What the server is told, when it starts and whenever it changes. */
function serverSettings(): object {
    const settings = vscode.workspace.getConfiguration("bconf");
    return {
        allowedImports: allowedImports(vscode),
        lint: settings.get("lint"),
        format: settings.get("format"),
        formatter: settings.get("formatter"),
    };
}

function sendSettings(): Promise<void> {
    return enqueue(async () => {
        // A server that is restarted after a crash may have been told the settings from before.
        if (client?.state === State.Starting) {
            await client.start();
        }
        if (client?.isRunning()) {
            await client.sendNotification(DidChangeConfigurationNotification.type, {
                settings: { bconf: serverSettings() },
            });
        }
    });
}

async function stop(): Promise<void> {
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

function createClient(
    context: vscode.ExtensionContext,
    outputChannel: vscode.LogOutputChannel,
): LanguageClient {
    // The id is also the section of the `trace.server` setting.
    return new LanguageClient("bconf", "bconf", serverOptions(context), {
        documentSelector: [
            { scheme: "file", language: "bconf" },
            { scheme: "untitled", language: "bconf" },
        ],
        outputChannel,
        markdown: { isTrusted: { enabledCommands: [SHOW_PLACES] } },
        // Read again every time the server starts.
        initializationOptions: () => ({
            ...serverSettings(),
            canAllowImports: true,
            canShowPlaces: true,
        }),
    });
}

function serverOptions(context: vscode.ExtensionContext): ServerOptions {
    const path = vscode.workspace.getConfiguration("bconf").get("server.path", "").trim();
    if (path === "") {
        const module = context.asAbsolutePath("dist/server/src/main.js");
        return { module, transport: TransportKind.ipc };
    }
    if (/\.[cm]?js$/.test(path)) {
        return { module: path, transport: TransportKind.stdio };
    }
    return { command: path, transport: TransportKind.stdio };
}
