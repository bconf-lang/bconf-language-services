import { TextDocument } from "vscode-languageserver-textdocument";
import {
    CodeActionKind,
    CodeLensRefreshRequest,
    DiagnosticSeverity,
    DiagnosticTag,
    DidChangeWatchedFilesNotification,
    TextDocumentSyncKind,
    TextDocuments,
    type Connection,
    type Diagnostic,
    type InitializeParams,
    type InitializeResult,
} from "vscode-languageserver/node";
import {
    LINT_RULES,
    RemoteFiles,
    Workspace,
    type Analysis,
    type FileResult,
    type LintCode,
    type LintOptions,
    type Problem,
} from "@bconf/language-service";
import { RELOAD_COMMAND, codeActions, codeLenses, explainProblem } from "./allow.ts";
import { complete } from "./completion.ts";
import { DISK, Folders, toFile } from "./files.ts";
import { hover, type Load } from "./hover.ts";
import { definition, documentLinks, highlights, toRange } from "./navigation.ts";
import { fixActions, wantsFixes } from "./fixes.ts";
import { prepareRename, toLocations, toWorkspaceEdit } from "./rename.ts";
import { signatureHelp } from "./signature.ts";
import { documentSymbols, foldingRanges } from "./structure.ts";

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
    const remote = new RemoteFiles({ userAgent: "bconf-lsp" });
    const folders = new Folders();
    const workspace = new Workspace({
        read: (file): FileResult | Promise<FileResult> =>
            /^https?:/i.test(file) ? remote.read(file) : DISK.read(file),
        list: (): Promise<string[]> => folders.list(),
        // Without a folder, the project is what is open.
        isInProject: (file): boolean =>
            folders.isEmpty ? findOpen(file) !== undefined : folders.has(file),
    });
    let canChangeFolders = false;
    let hasDocumentChanges = false;
    let canWatchFiles = false;
    let hasSnippets = false;
    let canRefreshLenses = false;
    /** Whether the editor can keep what the user allows. */
    let canAllowImports = false;
    let canShowPlaces = false;

    connection.onInitialize((params: InitializeParams): InitializeResult => {
        const { capabilities } = params;
        const options = params.initializationOptions as InitializationOptions | undefined;
        remote.allow(toStrings(options?.allowedImports));
        workspace.setLint(toLintOptions(options?.lint));
        canAllowImports = options?.canAllowImports === true;
        canShowPlaces = options?.canShowPlaces === true;
        canRefreshLenses = capabilities.workspace?.codeLens?.refreshSupport ?? false;
        canWatchFiles = capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration ?? false;
        canChangeFolders = capabilities.workspace?.workspaceFolders ?? false;
        hasDocumentChanges = capabilities.workspace?.workspaceEdit?.documentChanges ?? false;
        // Some editors only send the older `rootUri`.
        const root = params.rootUri === null ? [] : [params.rootUri];
        for (const uri of params.workspaceFolders?.map((folder) => folder.uri) ?? root) {
            folders.add(uri);
        }
        hasSnippets =
            capabilities.textDocument?.completion?.completionItem?.snippetSupport ?? false;
        return {
            capabilities: {
                textDocumentSync: {
                    openClose: true,
                    change: TextDocumentSyncKind.Incremental,
                    save: true,
                },
                hoverProvider: true,
                definitionProvider: true,
                documentHighlightProvider: true,
                referencesProvider: true,
                renameProvider:
                    capabilities.textDocument?.rename?.prepareSupport === true
                        ? { prepareProvider: true }
                        : true,
                documentSymbolProvider: true,
                foldingRangeProvider: true,
                documentLinkProvider: {},
                completionProvider: { triggerCharacters: [".", "$", "@", '"', "'"] },
                signatureHelpProvider: { triggerCharacters: ["(", ",", " "] },
                codeLensProvider: {},
                codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
                executeCommandProvider: { commands: [RELOAD_COMMAND] },
                workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
            },
            serverInfo: { name: "bconf-lsp", version },
        };
    });

    connection.onInitialized(async () => {
        if (canChangeFolders) {
            connection.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
                removed.forEach(({ uri }) => folders.delete(uri));
                added.forEach(({ uri }) => folders.add(uri));
            });
        }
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
                const { version: checked } = document;
                const diagnostics = await Promise.all(
                    analysis.problems.map((problem) =>
                        toDiagnostic(
                            { ...problem, reason: explainProblem(analysis, problem, remote) },
                            document,
                            load,
                        ),
                    ),
                );
                if (document.version === checked) {
                    await connection.sendDiagnostics({
                        uri: document.uri,
                        version: checked,
                        diagnostics,
                    });
                }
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

    /** Checks everything again after what can be downloaded changed. */
    async function refresh(): Promise<void> {
        await checkOpen(workspace.refresh());
        if (canRefreshLenses) {
            await connection.sendRequest(CodeLensRefreshRequest.type);
        }
    }

    connection.onDidChangeConfiguration(async ({ settings }) => {
        const bconf = (settings as { bconf?: InitializationOptions } | null)?.bconf;
        // Some editors send this about other things, or without the settings.
        if (bconf !== undefined) {
            remote.allow(toStrings(bconf.allowedImports));
            workspace.setLint(toLintOptions(bconf.lint));
            await refresh();
        }
    });

    connection.onExecuteCommand(async ({ command }) => {
        if (command === RELOAD_COMMAND) {
            remote.reload();
            await refresh();
        }
    });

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

    /** @returns The document that the editor has open for a file */
    function findOpen(file: string): TextDocument | undefined {
        return documents.all().find(({ uri }) => toFile(uri) === file);
    }

    /** @returns The address that the editor knows a file by */
    function toUri(file: string): string {
        return findOpen(file)?.uri ?? file;
    }

    const load: Load = async (file) => {
        const uri = toUri(file);
        const source = documents.get(uri)?.getText() ?? (await workspace.analyze(file))?.source;
        return source === undefined ? undefined : TextDocument.create(uri, "bconf", 0, source);
    };

    connection.onHover(({ textDocument, position }) =>
        answer(textDocument.uri, (analysis, document) =>
            hover({
                analysis,
                document,
                offset: document.offsetAt(position),
                load,
                canShowPlaces,
            }),
        ),
    );

    connection.onDefinition(({ textDocument, position }) =>
        answer(textDocument.uri, (analysis, document) =>
            definition(analysis, document.offsetAt(position), load),
        ),
    );

    connection.onDocumentHighlight(({ textDocument, position }) =>
        answer(textDocument.uri, (analysis, document) =>
            highlights(analysis, document, document.offsetAt(position)),
        ),
    );

    connection.onReferences(({ textDocument, position, context }) =>
        answer(textDocument.uri, async (analysis, document) => {
            const offset = document.offsetAt(position);
            const references = await workspace.references(analysis.file, offset);
            return references && toLocations(references, context.includeDeclaration, load);
        }),
    );

    connection.onPrepareRename(({ textDocument, position }) =>
        answer(textDocument.uri, (analysis, document) =>
            prepareRename(analysis, document, document.offsetAt(position)),
        ),
    );

    connection.onRenameRequest(({ textDocument, position, newName }) =>
        answer(textDocument.uri, async (analysis, document) => {
            const offset = document.offsetAt(position);
            const result = await workspace.rename(analysis.file, offset, newName);
            return toWorkspaceEdit(result, {
                load,
                open: findOpen,
                hasVersions: hasDocumentChanges,
            });
        }),
    );

    connection.onDocumentSymbol(({ textDocument }) => answer(textDocument.uri, documentSymbols));

    connection.onFoldingRanges(({ textDocument }) => answer(textDocument.uri, foldingRanges));

    connection.onDocumentLinks(({ textDocument }) =>
        answer(textDocument.uri, (analysis, document) => documentLinks(analysis, document, toUri)),
    );

    connection.onCompletion(({ textDocument, position }) =>
        answer(textDocument.uri, (analysis, document) =>
            complete({ analysis, document, offset: document.offsetAt(position), hasSnippets }),
        ),
    );

    connection.onSignatureHelp(({ textDocument, position }) =>
        answer(textDocument.uri, (analysis, document) =>
            signatureHelp(analysis, document.offsetAt(position)),
        ),
    );

    const analyze = (file: string): Promise<Analysis | undefined> => workspace.analyze(file);

    connection.onCodeLens(({ textDocument }) =>
        answer(textDocument.uri, (analysis, document) =>
            codeLenses({ analysis, document, remote, analyze, canAllow: canAllowImports }),
        ),
    );

    connection.onCodeAction(({ textDocument, context }) =>
        answer(textDocument.uri, async (analysis, document) => {
            if (!wantsFixes(context)) {
                return [];
            }
            const { diagnostics } = context;
            const allowed = canAllowImports
                ? await codeActions({ analysis, document, diagnostics, remote, analyze })
                : [];
            return [...fixActions(analysis, document, context), ...allowed];
        }),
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

/** What an editor can set when it starts the server, and in the settings under `bconf`. */
type InitializationOptions = {
    /** The URLs and hosts that may be downloaded, such as `https://example.com/*`. */
    allowedImports?: unknown;
    /**
     * What to report the problems of each lint rule as, such as `{ "lint.type-change": "off" }`.
     * `all` is for the rules that are not listed.
     */
    lint?: unknown;
    /** Whether the editor runs `bconf.allowImport`, which only its own extension does. */
    canAllowImports?: unknown;
    /** Whether the editor runs `bconf.showPlaces`, which only its own extension does. */
    canShowPlaces?: unknown;
};

function toStrings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/** Leaves out what is neither a rule nor `all`, and what its problems cannot be reported as. */
function toLintOptions(value: unknown): LintOptions {
    const options: LintOptions = {};
    for (const [code, level] of Object.entries(value ?? {})) {
        if (
            (code === "all" || Object.hasOwn(LINT_RULES, code)) &&
            (level === "off" || Object.hasOwn(SEVERITIES, level as string))
        ) {
            options[code as LintCode | "all"] = level as Problem["severity"] | "off";
        }
    }
    return options;
}

function describe(error: unknown): string {
    return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

const TAGS: Partial<Record<Problem["code"], DiagnosticTag>> = {
    "lint.deprecated": DiagnosticTag.Deprecated,
    "lint.unused-variable": DiagnosticTag.Unnecessary,
    "lint.unused-default": DiagnosticTag.Unnecessary,
    "lint.unreachable-branch": DiagnosticTag.Unnecessary,
    "lint.no-effect": DiagnosticTag.Unnecessary,
};

async function toDiagnostic(
    { severity, code, reason, advice, range, related }: Problem,
    document: TextDocument,
    load: Load,
): Promise<Diagnostic> {
    const tag = TAGS[code];
    const places = await Promise.all(
        related.map(async (place) => {
            const target = place.file === undefined ? document : await load(place.file);
            return target === undefined
                ? []
                : {
                      message: place.reason,
                      location: { uri: target.uri, range: toRange(place.range, target) },
                  };
        }),
    );
    return {
        severity: SEVERITIES[severity],
        source: "bconf",
        code,
        message: advice === undefined ? reason : `${reason}. ${advice}`,
        range: toRange(range, document),
        ...(tag !== undefined && { tags: [tag] }),
        relatedInformation: places.flat(),
    };
}
