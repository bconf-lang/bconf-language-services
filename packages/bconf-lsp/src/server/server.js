/**
 * @import {
 *   Connection,
 *   Diagnostic,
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
    TextDocumentSyncKind,
    TextDocuments,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { findSyntaxProblems } from "../service/index.js";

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

    connection.onInitialize(
        /** @returns {InitializeResult} */ () => ({
            capabilities: { textDocumentSync: TextDocumentSyncKind.Incremental },
            serverInfo: { name: "bconf-lsp", version },
        }),
    );

    documents.onDidChangeContent(async ({ document }) => {
        await connection.sendDiagnostics({
            uri: document.uri,
            version: document.version,
            diagnostics: findSyntaxProblems(document.getText()).map((problem) =>
                toDiagnostic(problem, document),
            ),
        });
    });

    // Editors keep showing problems until they are told that there are none.
    documents.onDidClose(async ({ document }) => {
        await connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
    });

    documents.listen(connection);
    connection.listen();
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
