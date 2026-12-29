import { TextDocument } from "vscode-languageserver-textdocument";
import {
    DiagnosticSeverity,
    DiagnosticTag,
    DidChangeWatchedFilesNotification,
    TextDocumentSyncKind,
    TextDocuments,
    type Connection,
    type Diagnostic,
    type InitializeParams,
    type InitializeResult,
    type Range,
} from "vscode-languageserver/node";
import {
    Workspace,
    type Analysis,
    type Problem,
    type Range as ServiceRange,
} from "../service/index.ts";
import { complete } from "./completion.ts";
import { DISK, toFile } from "./files.ts";
import { signatureHelp } from "./signature.ts";

const SEVERITIES = {
    error: DiagnosticSeverity.Error,
    warning: DiagnosticSeverity.Warning,
    info: DiagnosticSeverity.Information,
    hint: DiagnosticSeverity.Hint,
};

/**
 * Answers an editor with what the service finds. Everything about bconf itself belongs in the
 * service, so that other tools have it too.
 */
export function startServer(connection: Connection, { version }: { version: string }): void {
    const documents = new TextDocuments(TextDocument);
    const workspace = new Workspace(DISK);
    let canWatchFiles = false;
    let hasSnippets = false;

    connection.onInitialize(({ capabilities }: InitializeParams): InitializeResult => {
        canWatchFiles = capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration ?? false;
        hasSnippets =
            capabilities.textDocument?.completion?.completionItem?.snippetSupport ?? false;
        return {
            capabilities: {
                textDocumentSync: {
                    openClose: true,
                    change: TextDocumentSyncKind.Incremental,
                    save: true,
                },
                completionProvider: { triggerCharacters: [".", "$", "@", '"', "'"] },
                signatureHelpProvider: { triggerCharacters: ["(", ","] },
            },
            serverInfo: { name: "bconf-lsp", version },
        };
    });

    connection.onInitialized(async () => {
        if (canWatchFiles) {
            await connection.client.register(DidChangeWatchedFilesNotification.type, {
                watchers: [{ globPattern: "**/*.bconf" }],
            });
        }
    });

    /** Sends the problems of a document, unless it changes before they are found. */
    async function check(document: TextDocument): Promise<void> {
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

    async function checkOpen(files: readonly string[]): Promise<void> {
        const affected = new Set(files);
        await Promise.all(
            documents
                .all()
                .filter(({ uri }) => affected.has(toFile(uri)))
                .map(check),
        );
    }

    /**
     * Answers a request about a document with what is known about the text that it has now. The
     * answer is `null` if it changes in the meantime, because the positions would not fit anymore.
     */
    async function answer<T>(
        uri: string,
        produce: (analysis: Analysis, document: TextDocument) => T | Promise<T>,
    ): Promise<T | null> {
        const document = documents.get(uri);
        if (document === undefined) {
            return null;
        }
        const asked = document.version;
        const analysis = await workspace.analyze(toFile(uri));
        if (analysis?.source !== document.getText() || document.version !== asked) {
            return null;
        }
        const result = await produce(analysis, document);
        return document.version === asked ? result : null;
    }

    connection.onCompletion(({ textDocument, position }) =>
        answer(textDocument.uri, (analysis, document) =>
            complete({ analysis, document, offset: document.offsetAt(position), hasSnippets }),
        ),
    );

    connection.onSignatureHelp(({ textDocument, position }) =>
        answer(textDocument.uri, (analysis, document) =>
            signatureHelp(analysis, document, document.offsetAt(position)),
        ),
    );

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

function describe(error: unknown): string {
    return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function toDiagnostic(
    { severity, code, reason, range, related }: Problem,
    document: TextDocument,
): Diagnostic {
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

function toRange({ from, to }: ServiceRange, document: TextDocument): Range {
    return { start: document.positionAt(from), end: document.positionAt(to) };
}
