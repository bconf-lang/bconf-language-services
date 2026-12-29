/**
 * @import {
 *   Connection,
 *   Diagnostic,
 *   InitializeParams,
 *   InitializeResult,
 *   Range
 * } from "vscode-languageserver/node"
 * @import {
 *   Problem,
 *   Range as ServiceRange
 * } from "../service/index.js"
 */

import {
    DiagnosticSeverity,
    DiagnosticTag,
    DidChangeWatchedFilesNotification,
    TextDocumentSyncKind,
    TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { Workspace } from "../service/index.js";
import { DISK, toFile } from "./files.js";

const SEVERITIES = {
    error: DiagnosticSeverity.Error,
    warning: DiagnosticSeverity.Warning,
    info: DiagnosticSeverity.Information,
    hint: DiagnosticSeverity.Hint,
};

/**
 * Answers an editor with what the service finds. Everything about bconf itself belongs in the
 * service, so that other tools have it too.
 *
 * @param {Connection} connection
 * @param {{ version: string }} opts
 * @returns {void}
 */
export function startServer(connection, { version }) {
    const documents = new TextDocuments(TextDocument);
    const workspace = new Workspace(DISK);
    let canWatchFiles = false;

    connection.onInitialize(
        /**
         * @param {InitializeParams} params
         * @returns {InitializeResult}
         */
        ({ capabilities }) => {
            canWatchFiles =
                capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration ?? false;
            return {
                capabilities: {
                    textDocumentSync: {
                        openClose: true,
                        change: TextDocumentSyncKind.Incremental,
                        save: true,
                    },
                },
                serverInfo: { name: "bconf-lsp", version },
            };
        },
    );

    connection.onInitialized(async () => {
        if (canWatchFiles) {
            await connection.client.register(DidChangeWatchedFilesNotification.type, {
                watchers: [{ globPattern: "**/*.bconf" }],
            });
        }
    });

    /**
     * Sends the problems of a document, unless it changes before they are found.
     *
     * @param {TextDocument} document
     * @returns {Promise<void>}
     */
    async function check(document) {
        try {
            const analysis = await workspace.analyze(toFile(document.uri));
            if (
                analysis?.source === document.getText() &&
                documents.get(document.uri) === document
            ) {
                await connection.sendDiagnostics({
                    uri: document.uri,
                    version: document.version,
                    diagnostics: analysis.problems.map((problem) =>
                        toDiagnostic(problem, document),
                    ),
                });
            }
        } catch (error) {
            connection.console.error(`Could not check ${document.uri}: ${describe(error)}`);
        }
    }

    /**
     * @param {readonly string[]} files
     * @returns {Promise<void>}
     */
    async function checkOpen(files) {
        const affected = new Set(files);
        await Promise.all(
            documents
                .all()
                .filter(({ uri }) => affected.has(toFile(uri)))
                .map(check),
        );
    }

    documents.onDidChangeContent(({ document }) =>
        checkOpen(workspace.open(toFile(document.uri), document.getText())),
    );

    documents.onDidClose(async ({ document }) => {
        const affected = workspace.close(toFile(document.uri));
        // Editors keep showing problems until they are told that there are none.
        await connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
        await checkOpen(affected);
    });

    // Not every editor can watch files, and none of them watches the ones outside of its folders.
    documents.onDidSave(() => checkOpen(workspace.refresh()));

    connection.onDidChangeWatchedFiles(({ changes }) =>
        checkOpen(changes.flatMap(({ uri }) => workspace.refresh(toFile(uri)))),
    );

    documents.listen(connection);
    connection.listen();
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function describe(error) {
    return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/**
 * @param {Problem} problem
 * @param {TextDocument} document
 * @returns {Diagnostic}
 */
function toDiagnostic({ severity, code, reason, range, related }, document) {
    return {
        severity: SEVERITIES[severity],
        source: "bconf",
        code,
        message: reason,
        range: toRange(range, document),
        ...(code === "lint.unused-variable" && { tags: [DiagnosticTag.Unnecessary] }),
        relatedInformation: related.map((place) => ({
            message: place.reason,
            location: { uri: document.uri, range: toRange(place.range, document) },
        })),
    };
}

/**
 * @param {ServiceRange} range
 * @param {TextDocument} document
 * @returns {Range}
 */
function toRange({ from, to }, document) {
    return { start: document.positionAt(from), end: document.positionAt(to) };
}
