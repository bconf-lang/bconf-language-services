/* oxlint-disable no-await-in-loop -- the places are written in order */
import type { TextDocument } from "vscode-languageserver-textdocument";
import { MarkupKind, type Hover } from "vscode-languageserver/node";
import {
    BUILTIN_MODIFIERS,
    listStatements,
    type Analysis,
    type Occurrence,
    type TracedStatement,
} from "../service/index.ts";
import { codeBlock, codeSpan, describeEntry, escapeMarkdown, link } from "./format.ts";
import { writeSignature } from "./signature.ts";

/** How many of the statements that a value comes from are listed. */
const MAX_STATEMENTS = 8;

const STATUSES: Record<TracedStatement["status"], string> = {
    used: "Set by",
    replaced: "Replaced:",
    skipped: "Skipped, because it was already set:",
    possible: "May be set by",
    through: "Through",
};

/** Gives the text of a file, or `undefined` if it cannot be loaded. */
export type Load = (file: string) => Promise<TextDocument | undefined>;

export async function hover(
    analysis: Analysis,
    document: TextDocument,
    offset: number,
    load: Load,
): Promise<Hover | null> {
    return hoverModifier(analysis, document, offset) ?? hoverName(analysis, document, offset, load);
}

/** Shows the signature of a built-in modifier on its name. */
function hoverModifier(analysis: Analysis, document: TextDocument, offset: number): Hover | null {
    const node = analysis.nodesAt(offset).findLast(({ type }) => type === "modifier");
    if (node?.type !== "modifier" || offset >= node.start + node.name.length) {
        return null;
    }
    const signature = BUILTIN_MODIFIERS.get(node.name);
    if (signature === undefined) {
        return null;
    }
    const code = codeBlock(writeSignature(node.name, signature).label);
    return {
        contents: { kind: MarkupKind.Markdown, value: `${code}\n\n${signature.description}` },
        range: {
            start: document.positionAt(node.start),
            end: document.positionAt(node.start + node.name.length),
        },
    };
}

/** Shows the value of a key or variable, and where it comes from. */
async function hoverName(
    analysis: Analysis,
    document: TextDocument,
    offset: number,
    load: Load,
): Promise<Hover | null> {
    const occurrence = analysis.occurrenceAt(offset);
    if (occurrence === undefined || offset >= occurrence.range.to) {
        return null;
    }
    const { entry, range } = occurrence;
    if (entry.exists === "no") {
        return null;
    }

    const parts = [describeEntry(writtenPath(analysis, occurrence), entry)];
    const origin = await describeOrigin(analysis, occurrence, load);
    if (origin !== undefined) {
        parts.push(origin);
    }
    return {
        contents: { kind: MarkupKind.Markdown, value: parts.join("\n\n") },
        range: { start: document.positionAt(range.from), end: document.positionAt(range.to) },
    };
}

/** @returns The path up to the occurrence, as it is written in the document */
function writtenPath(analysis: Analysis, { range }: Occurrence): string {
    const nodes = analysis.nodesAt(range.from);
    const path =
        nodes.findLast(({ type }) => type === "keyPath" || type === "variable") ??
        // The path in a string, such as the one of `ref()`.
        nodes.findLast(({ type }) => type === "textChunk");
    return analysis.source.slice(path?.start ?? range.from, range.to);
}

/** Lists the statements that the value comes from, other than the one that the position is in. */
async function describeOrigin(
    analysis: Analysis,
    occurrence: Occurrence,
    load: Load,
): Promise<string | undefined> {
    const { steps, isComplete } = analysis.trace(occurrence);
    const { from } = occurrence.range;
    const elsewhere = listStatements(steps).filter(
        ({ location: { file, range } }) =>
            file !== analysis.file || from < range.from || from >= range.to,
    );
    if (elsewhere.length === 0) {
        return undefined;
    }

    // The last ones decide what the value is.
    const shown = elsewhere.slice(-MAX_STATEMENTS);
    const lines: string[] = [];
    if (shown.length < elsewhere.length) {
        lines.push(`- ${elsewhere.length - shown.length} earlier statements`);
    }
    const documents = new Map<string, TextDocument | undefined>();
    for (const { status, location } of shown) {
        const { file, range, source } = location;
        if (!documents.has(file)) {
            documents.set(file, await load(file));
        }
        const target = documents.get(file);
        let place = "";
        if (target !== undefined) {
            const line = target.positionAt(range.from).line + 1;
            const name = file === analysis.file ? "line " : `${fileName(file)}:`;
            const label = `${name}${line}`;
            // Editors cannot open a remote file, and a browser would download it once more.
            const isRemote = /^https?:/i.test(target.uri);
            place = ` (${isRemote ? escapeMarkdown(label) : link(label, `${target.uri}#L${line}`)})`;
        }
        lines.push(`- ${STATUSES[status]} ${codeSpan(source)}${place}`);
    }
    if (!isComplete) {
        lines.push("- and maybe more");
    }
    return lines.join("\n");
}

function fileName(file: string): string {
    const name = file.slice(file.lastIndexOf("/") + 1);
    try {
        return decodeURIComponent(name);
    } catch {
        return name;
    }
}
