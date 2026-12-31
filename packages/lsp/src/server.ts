import { TextDocument } from "vscode-languageserver-textdocument";
import {
    BulkRegistration,
    CodeActionKind,
    CodeLensRefreshRequest,
    DiagnosticSeverity,
    DiagnosticTag,
    DidChangeWatchedFilesNotification,
    DocumentFormattingRequest,
    DocumentRangeFormattingRequest,
    TextDocumentSyncKind,
    TextDocuments,
    type Connection,
    type Diagnostic,
    type Disposable,
    type DocumentFormattingParams,
    type InitializeParams,
    type InitializeResult,
    type Range,
    type TextEdit,
} from "vscode-languageserver/node";
import {
    Workspace,
    isRemoteUrl,
    type Analysis,
    type FileResult,
    type Problem,
} from "@bconf/language-service";
import { findReferences, findRenameEdits } from "@bconf/language-service/editor";
import { readFormatOptions } from "@bconf/language-service/formatter";
import { RemoteFiles } from "@bconf/language-service/remote";
import { lint, readLintOptions, type LintOptions, type LintProblem } from "@bconf/linter";
import { RELOAD_COMMAND, codeActions, codeLenses, explainProblem } from "./allow.ts";
import { complete } from "./completion.ts";
import { DISK, Folders, toFile } from "./files.ts";
import { formatDocument } from "./formatting.ts";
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
            isRemoteUrl(file) ? remote.read(file) : DISK.read(file),
        list: (): Promise<string[]> => folders.list(),
        // Without a folder, the project is what is open.
        isInProject: (file): boolean =>
            folders.isEmpty ? findOpen(file) !== undefined : folders.has(file),
    });
    let lintOptions = readLintOptions({});
    let isLinterEnabled = true;
    let formatOptions = readFormatOptions({});
    let isFormatterEnabled = true;
    /** Whether the server can say later that it formats documents, or that it stopped to. */
    let canChangeFormatting = false;
    let formatting: Disposable | undefined;
    let formattingChange = Promise.resolve();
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
        lintOptions = readLintLevels(options?.lint);
        isLinterEnabled = options?.lint?.enabled !== false;
        formatOptions = readFormatOptions(options?.format?.options);
        isFormatterEnabled = options?.format?.enabled !== false;
        canChangeFormatting =
            capabilities.textDocument?.formatting?.dynamicRegistration === true &&
            capabilities.textDocument.rangeFormatting?.dynamicRegistration === true;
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
                documentFormattingProvider: !canChangeFormatting,
                documentRangeFormattingProvider: !canChangeFormatting,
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
        await offerFormatting();
    });

    /**
     * Tells the editor whether documents can be formatted here. While they can't, it can use
     * another formatter without asking which one.
     */
    function offerFormatting(): Promise<void> {
        // One at a time, because the setting can change again before the editor has answered.
        formattingChange = changeFormatting(formattingChange);
        return formattingChange;
    }

    async function changeFormatting(previous: Promise<void>): Promise<void> {
        await previous;
        if (!canChangeFormatting || isFormatterEnabled === (formatting !== undefined)) {
            return;
        }
        if (formatting !== undefined) {
            formatting.dispose();
            formatting = undefined;
            return;
        }
        const requests = BulkRegistration.create();
        requests.add(DocumentFormattingRequest.type, { documentSelector: null });
        requests.add(DocumentRangeFormattingRequest.type, { documentSelector: null });
        formatting = await connection.client.register(requests);
    }

    /** @returns What is wrong in a document, and what the linter finds in it unless it is off */
    function findProblems(analysis: Analysis): (Problem | LintProblem)[] {
        const found = isLinterEnabled ? lint(analysis, lintOptions) : [];
        return [...analysis.problems, ...found].toSorted(
            (left, right) => left.range.from - right.range.from,
        );
    }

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
                    findProblems(analysis).map((problem) =>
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
            lintOptions = readLintLevels(bconf.lint);
            isLinterEnabled = bconf.lint?.enabled !== false;
            formatOptions = readFormatOptions(bconf.format?.options);
            isFormatterEnabled = bconf.format?.enabled !== false;
            await offerFormatting();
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
            const references = await findReferences(workspace, analysis.file, offset);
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
            const result = await findRenameEdits(workspace, analysis.file, offset, newName);
            return toWorkspaceEdit(result, {
                load,
                open: findOpen,
                hasVersions: hasDocumentChanges,
            });
        }),
    );

    connection.onDocumentSymbol(({ textDocument }) => answer(textDocument.uri, documentSymbols));

    connection.onFoldingRanges(({ textDocument }) => answer(textDocument.uri, foldingRanges));

    // Formatting only needs the text, and what a document imports could take a while.
    function answerFormatting({
        textDocument,
        options,
        range,
    }: DocumentFormattingParams & { range?: Range }): TextEdit[] | null {
        const document = documents.get(textDocument.uri);
        // Not every editor can be told that the server does not format anymore.
        return document === undefined || !isFormatterEnabled
            ? null
            : formatDocument(document, options, formatOptions, range);
    }

    connection.onDocumentFormatting(answerFormatting);

    connection.onDocumentRangeFormatting(answerFormatting);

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
            return [...fixActions(findProblems(analysis), document, context), ...allowed];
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
    /** The URLs that may be downloaded. Each one is complete, such as `https://example.com/a.bconf`. */
    allowedImports?: unknown;
    lint?: {
        /** Whether to look for lint problems at all, which is so unless this is `false`. */
        enabled?: unknown;
        /**
         * What to report the problems of each rule as, such as `{ "lint.already-set": "off" }`.
         * `all` is for the rules that are not listed.
         */
        rules?: unknown;
    } | null;
    format?: {
        /** Whether to format documents at all, which is so unless this is `false`. */
        enabled?: unknown;
        /** How to format them, other than the indentation, which each request has. */
        options?: unknown;
    } | null;
    /** Whether the editor runs `bconf.allowImport`, which only its own extension does. */
    canAllowImports?: unknown;
    /** Whether the editor runs `bconf.showPlaces`, which only its own extension does. */
    canShowPlaces?: unknown;
};

function readLintLevels(settings: InitializationOptions["lint"]): LintOptions {
    // Version 0.1.0 had the rules directly in `lint`.
    return { ...readLintOptions(settings), ...readLintOptions(settings?.rules) };
}

function toStrings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function describe(error: unknown): string {
    return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

async function toDiagnostic(
    problem: Problem | LintProblem,
    document: TextDocument,
    load: Load,
): Promise<Diagnostic> {
    const { severity, code, reason, advice, range, related } = problem;
    const tags = [
        ...("isUnnecessary" in problem ? [DiagnosticTag.Unnecessary] : []),
        ...("isDeprecated" in problem ? [DiagnosticTag.Deprecated] : []),
    ];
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
        ...(tags.length > 0 && { tags }),
        relatedInformation: places.flat(),
    };
}
