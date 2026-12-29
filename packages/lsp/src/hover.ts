/* oxlint-disable no-await-in-loop -- the places are written in order */
import type { TextDocument } from "vscode-languageserver-textdocument";
import { MarkupKind, type Hover } from "vscode-languageserver/node";
import {
    listStatements,
    writeSignature,
    type Analysis,
    type Occurrence,
    type TracedStatement,
    type TypeInfo,
} from "@bconf/language-service";
import {
    codeBlock,
    codeSpan,
    describeEntry,
    describeForPeople,
    describeFunction,
    describeType,
    escapeMarkdown,
    link,
} from "./format.ts";
import { toRange } from "./navigation.ts";

/** How many of the statements that a value comes from are listed. */
const MAX_STATEMENTS = 8;
/** How many types a name is shown with, which are more than one if there are several schemas. */
const MAX_TYPES = 4;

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
    return (
        hoverFunction(analysis, document, offset) ??
        hoverType(analysis, document, offset) ??
        hoverName(analysis, document, offset, load)
    );
}

/** Shows the signature of a function on its name. */
function hoverFunction(analysis: Analysis, document: TextDocument, offset: number): Hover | null {
    const found = analysis.functionAt(offset);
    if (found?.signature === undefined || offset >= found.range.to) {
        return null;
    }
    const { name, signature, isBuiltin, range } = found;
    const code = codeBlock(writeSignature(name, signature).text);
    const text = describeFunction(signature, isBuiltin);
    return {
        contents: { kind: MarkupKind.Markdown, value: `${code}\n\n${text}`.trimEnd() },
        range: toRange(range, document),
    };
}

/** Explains a type on its name, such as `int` in `@type int`. */
function hoverType(analysis: Analysis, document: TextDocument, offset: number): Hover | null {
    const type = analysis.builtinTypeAt(offset);
    return type === undefined
        ? null
        : {
              contents: {
                  kind: MarkupKind.Markdown,
                  value: `${codeBlock(`@type ${type.name}`)}\n\n${type.description}`,
              },
              range: toRange(type.range, document),
          };
}

/** Shows the value of a key or variable, what it has to match, and where it comes from. */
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

    const parts = [
        describeEntry(writtenPath(analysis, occurrence), entry),
        ...(entry.value.kind === "block" && entry.value.type !== undefined
            ? describeForPeople(entry.value.type)
            : []),
        ...typesFor(analysis, occurrence).map(describeType),
    ];
    const origin = await describeOrigin(analysis, occurrence, load);
    if (origin !== undefined) {
        parts.push(origin);
    }
    return {
        contents: { kind: MarkupKind.Markdown, value: parts.join("\n\n") },
        range: toRange(range, document),
    };
}

/** @returns What the name has to match, and what its value does if that is all there is to know */
function typesFor(analysis: Analysis, occurrence: Occurrence): TypeInfo[] {
    const { value } = occurrence.entry;
    const known = value.kind === "unknown" ? value.types : [];
    const types = [...analysis.typesOf(occurrence), ...known];
    return [...new Map(types.map((type) => [type.data, type])).values()].slice(0, MAX_TYPES);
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
