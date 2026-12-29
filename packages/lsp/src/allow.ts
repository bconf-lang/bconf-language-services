/* oxlint-disable no-await-in-loop -- imports are followed one at a time */
// Offers to allow the remote files that a document needs, and says why one has no values.

import type { TextDocument } from "vscode-languageserver-textdocument";
import {
    CodeActionKind,
    type CodeAction,
    type CodeLens,
    type Command,
    type Diagnostic,
} from "vscode-languageserver/node";
import {
    urlEntry,
    type Analysis,
    type Import,
    type Problem,
    type RemoteFiles,
} from "@bconf/language-service";
import { toRange } from "./navigation.ts";

/** Run by the editor with the entry to allow, because only it can keep what the user allows. */
export const ALLOW_COMMAND = "bconf.allowImport";
/** Run by the server. */
export const RELOAD_COMMAND = "bconf.reloadRemoteImports";

/** How many URLs are offered for one import. */
const MAX_URLS = 5;
/** How many imports are looked at for one of them, because a file can have very many. */
const MAX_IMPORTS = 1000;
/** How many code lenses a document gets. */
const MAX_LENSES = 100;

type Analyze = (file: string) => Promise<Analysis | undefined>;

/**
 * @returns The URLs that have to be allowed for an import, which can also be ones that the files
 *   behind it import or redirect to
 */
async function findBlocked(
    imported: Import,
    remote: RemoteFiles,
    analyze: Analyze,
): Promise<string[]> {
    const urls = new Set<string>();
    const seen = new Set<string>();
    const imports = [imported];
    // This also goes through the ones that are added on the way.
    for (const { file, status } of imports) {
        if (urls.size >= MAX_URLS) {
            break;
        }
        if (file === undefined || seen.has(file)) {
            continue;
        }
        seen.add(file);
        if (status === "loaded") {
            for (const next of (await analyze(file))?.imports ?? []) {
                if (imports.length >= MAX_IMPORTS) {
                    break;
                }
                imports.push(next);
            }
        } else if (status === "not-allowed") {
            const url = remote.explain(file).blocked ?? file;
            if (urlEntry(url) !== undefined && !remote.isAllowed(url)) {
                urls.add(url);
            }
        }
    }
    return [...urls];
}

/** @returns A command to allow each URL */
function allowCommands(imported: Import, urls: readonly string[]): Command[] {
    return urls.map((url) => {
        // Which one it is matters if it is not the one that is written there.
        const short = url.length > 80 ? `${url.slice(0, 80)}…` : url;
        const title = url === imported.file ? "Allow this URL" : `Allow ${short}`;
        return {
            // Editors read `$(name)` in a title as an icon.
            title: title.replaceAll("$(", "$\u200b("),
            command: ALLOW_COMMAND,
            arguments: [urlEntry(url)],
        };
    });
}

/** Lists what can be done above each import that has no values yet. */
export async function codeLenses({
    analysis,
    document,
    remote,
    analyze,
    canAllow,
}: {
    analysis: Analysis;
    document: TextDocument;
    remote: RemoteFiles;
    analyze: Analyze;
    /** Whether the editor can run `ALLOW_COMMAND`. */
    canAllow: boolean;
}): Promise<CodeLens[]> {
    const lenses: CodeLens[] = [];
    for (const imported of analysis.imports) {
        if (lenses.length >= MAX_LENSES) {
            break;
        }
        const range = toRange(imported.path, document);
        if (canAllow) {
            const urls = await findBlocked(imported, remote, analyze);
            lenses.push(...allowCommands(imported, urls).map((command) => ({ range, command })));
        }
        const { file, status } = imported;
        const isMissing = status === "not-found" || status === "not-allowed";
        if (
            file !== undefined &&
            remote.isAllowed(file) &&
            (status === "invalid" || (isMissing && remote.explain(file).reason !== undefined))
        ) {
            lenses.push({ range, command: { title: "Load again", command: RELOAD_COMMAND } });
        }
    }
    return lenses;
}

/** Offers the same as the code lenses on the problem of an import that is not loaded. */
export async function codeActions({
    analysis,
    document,
    diagnostics,
    remote,
    analyze,
}: {
    analysis: Analysis;
    document: TextDocument;
    diagnostics: readonly Diagnostic[];
    remote: RemoteFiles;
    analyze: Analyze;
}): Promise<CodeAction[]> {
    const actions: CodeAction[] = [];
    for (const diagnostic of diagnostics) {
        if (diagnostic.source !== "bconf" || diagnostic.code !== "import.not-loaded") {
            continue;
        }
        const imported = findImport(analysis, document.offsetAt(diagnostic.range.start));
        if (imported === undefined) {
            continue;
        }
        const urls = await findBlocked(imported, remote, analyze);
        actions.push(
            ...allowCommands(imported, urls).map((command) => ({
                title: command.title,
                kind: CodeActionKind.QuickFix,
                diagnostics: [diagnostic],
                command,
            })),
        );
    }
    return actions;
}

/** @returns The reason of a problem, with what the download says about it */
export function explainProblem(
    analysis: Analysis,
    { code, reason, range }: Problem,
    remote: RemoteFiles,
): string {
    if (code !== "import.not-loaded" && code !== "eval.file-load-failed") {
        return reason;
    }
    const file = findImport(analysis, range.from)?.file;
    if (file === undefined) {
        return reason;
    }
    if (/^https?:/i.test(file) && urlEntry(file) === undefined) {
        return `${reason}. A URL with a user name or password is never downloaded`;
    }
    const download = remote.explain(file);
    if (download.blocked !== undefined) {
        return `${reason}. It redirects to \`${download.blocked}\`, which is not allowed`;
    }
    return download.reason === undefined ? reason : `${reason} (${download.reason})`;
}

function findImport(analysis: Analysis, offset: number): Import | undefined {
    return analysis.imports.find(({ range }) => range.from <= offset && offset <= range.to);
}
