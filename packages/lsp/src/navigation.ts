// Going to where something is from: definitions, links on import paths, and highlights.

import type { TextDocument } from "vscode-languageserver-textdocument";
import {
    DocumentHighlightKind,
    type DocumentHighlight,
    type DocumentLink,
    type Location,
    type Range,
} from "vscode-languageserver/node";
import {
    isRemoteUrl,
    type Analysis,
    type Import,
    type Range as ServiceRange,
} from "@bconf/language-service";
import type { Load } from "./hover.ts";

export async function definition(
    analysis: Analysis,
    offset: number,
    load: Load,
): Promise<Location | null> {
    const occurrence = analysis.occurrenceAt(offset);
    if (occurrence !== undefined) {
        const target = occurrence.definition;
        const document = target && (await loadLocal(target.file, load));
        return target && document
            ? { uri: document.uri, range: toRange(target.range, document) }
            : null;
    }

    const file = importAt(analysis, offset)?.file;
    const document = file === undefined ? undefined : await loadLocal(file, load);
    const start = { line: 0, character: 0 };
    return document ? { uri: document.uri, range: { start, end: start } } : null;
}

/** @returns The text of a file that the editor can open, which a remote one is not */
async function loadLocal(file: string, load: Load): Promise<TextDocument | undefined> {
    return isRemoteUrl(file) ? undefined : load(file);
}

/** @returns The import whose path is at an offset */
function importAt(analysis: Analysis, offset: number): Import | undefined {
    const directive = analysis
        .nodesAt(offset)
        .findLast((node) => node.type === "directive" && node.name === "@import");
    if (directive?.type !== "directive") {
        return undefined;
    }
    const [path] = directive.args;
    if (path === undefined || offset < path.start || offset > (path.end ?? path.start)) {
        return undefined;
    }
    return analysis.imports.find(({ range }) => range.from === directive.start);
}

/**
 * @param target Turns the URL of a file into the address that the editor opens for it, if it can
 *   open it
 */
export function documentLinks(
    analysis: Analysis,
    document: TextDocument,
    target: (file: string) => string | undefined,
): DocumentLink[] {
    return analysis.imports.flatMap(({ path, file, status }) => {
        const isRemote = file !== undefined && isRemoteUrl(file);
        // Following a link to a URL with values in it would send them to its host.
        const isString = analysis
            .nodesAt(path.from)
            .some(
                (node) =>
                    node.type === "string" &&
                    (!isRemote || node.chunks.every(({ type }) => type !== "embeddedValueChunk")),
            );
        const address =
            file !== undefined && status !== "not-found" && status !== "unknown" && isString
                ? target(file)
                : undefined;
        return address === undefined ? [] : [{ range: toRange(path, document), target: address }];
    });
}

/** Marks every use of the variable or key at an offset. */
export function highlights(
    analysis: Analysis,
    document: TextDocument,
    offset: number,
): DocumentHighlight[] | null {
    const occurrence = analysis.occurrenceAt(offset);
    const uses = occurrence === undefined ? [] : analysis.occurrencesOf(occurrence);
    if (uses.length === 0) {
        return null;
    }
    return uses.map(({ range, role }) => ({
        range: toRange(range, document),
        kind:
            role === "declare" || role === "write"
                ? DocumentHighlightKind.Write
                : DocumentHighlightKind.Read,
    }));
}

export function toRange({ from, to }: ServiceRange, document: TextDocument): Range {
    return { start: document.positionAt(from), end: document.positionAt(to) };
}
