// Renames a key or variable in every file of the project. What only an evaluation could tell is left
// alone, such as a name that is read from an import with an unknown path.

import { NameGroups, findUses, isNamed, type Name } from "./references.ts";
import { parseKeyPath, quoteForMessage } from "./syntax.ts";
import type {
    Analysis,
    FileEdit,
    Location,
    Occurrence,
    Range,
    RenameResult,
    TextEdit,
} from "./types.ts";
import type { Snapshot } from "./workspace.ts";

/**
 * What can be renamed at an offset.
 *
 * @returns The name as somebody would type it, or `undefined` if there is none, or if it is put
 *   together from values
 */
export function renameableAt(
    analysis: Analysis,
    offset: number,
): { range: Range; name: string } | undefined {
    const occurrence = analysis.occurrenceAt(offset);
    return occurrence === undefined ||
        occurrence.segment.type === "index" ||
        findStyle(analysis, occurrence) === undefined ||
        analysis.occurrencesOf(occurrence).length === 0
        ? undefined
        : { range: occurrence.range, name: occurrence.segment.name };
}

export async function renameIn(
    snapshot: Snapshot,
    file: string,
    offset: number,
    text: string,
): Promise<RenameResult> {
    const uses = await findUses(snapshot, file, offset, text.trim());
    const start = await snapshot.analyze(file);
    if (uses === undefined || start === undefined || !renameableAt(start, offset)) {
        return { status: "refused", reason: "There is no key or variable here to rename" };
    }
    const name = readName(text, uses.name.type);
    if (name === undefined) {
        const reason =
            uses.name.type === "variable"
                ? `${quoteForMessage(text)} is not a valid name for a variable`
                : "A key cannot be empty";
        return { status: "refused", reason };
    }
    if (name.name === uses.name.name) {
        return { status: "renamed", files: [] };
    }

    const files: FileEdit[] = [];
    for (const [id, occurrences] of uses.occurrences) {
        const analysis = uses.analyses.get(id) as Analysis;
        const edits =
            id === start.file || snapshot.isEditable(id)
                ? editsFor(analysis, occurrences, name)
                : [];
        if (edits.length > 0) {
            files.push({ file: id, source: analysis.source, edits });
        }
    }
    const place = await findConflict(snapshot, files, uses.analyses, name);
    return place === undefined
        ? { status: "renamed", files }
        : {
              status: "refused",
              reason: `${quoteForMessage(name.name)} is already used here`,
              place,
          };
}

/** @returns `undefined` if it is not valid */
function readName(text: string, type: Name["type"]): Name | undefined {
    const typed = text.trim();
    if (type === "variable") {
        const name = typed.startsWith("$") ? typed : `$${typed}`;
        const [segment, ...others] = parseKeyPath(name, 0) ?? [];
        return segment?.type === "variableKey" && others.length === 0 ? { type, name } : undefined;
    }
    // Somebody may type the quotes that a key needs.
    const [segment, ...others] = /^["']/.test(typed) ? (parseKeyPath(typed, 0) ?? []) : [];
    if (segment?.type === "string" && others.length === 0) {
        const parts = segment.chunks.map((chunk) =>
            chunk.type === "textChunk"
                ? chunk.text
                : chunk.type === "escapeSequenceChunk"
                  ? chunk.value
                  : undefined,
        );
        return parts.includes(undefined) || parts.join("") === ""
            ? undefined
            : { type, name: parts.join("") };
    }
    return ["", '""', "''"].includes(typed) ? undefined : { type, name: typed };
}

// --- Writing a name

type Style = {
    /** The quote that the name has, if any. */
    quote: '"' | "'" | undefined;
    /** The quote of the string that the path is in, such as in `ref("server.port")`. */
    outer: '"' | "'" | undefined;
};

/** @returns How a name is written, or `undefined` if it is put together from values */
function findStyle(analysis: Analysis, { range }: Occurrence): Style | undefined {
    const { source } = analysis;
    const text = source.slice(range.from, range.to);
    const own = text.startsWith('"') ? '"' : text.startsWith("'") ? "'" : undefined;
    if (own === '"' && /(?<!\\)(?:\\\\)*\$\{/.test(text)) {
        return undefined;
    }
    const nodes = analysis.nodesAt(range.from);
    const index = nodes.findLastIndex(
        ({ type, start }) =>
            type === "embeddedValueChunk" || (type === "string" && start < range.from),
    );
    const around = nodes[index];
    return {
        quote: own,
        outer: around?.type === "string" ? (source[around.start] as '"' | "'") : undefined,
    };
}

function editsFor(
    analysis: Analysis,
    occurrences: readonly Occurrence[],
    { type, name }: Name,
): TextEdit[] {
    const edits = new Map<number, TextEdit>();
    for (const occurrence of occurrences) {
        const style = findStyle(analysis, occurrence);
        if (style !== undefined) {
            const { range } = occurrence;
            // Something can be evaluated more than once.
            edits.set(range.from, {
                range,
                text: type === "variable" ? name : writeKey(name, style),
            });
        }
    }
    return [...edits.values()].toSorted((left, right) => left.range.from - right.range.from);
}

// oxlint-disable-next-line no-control-regex -- these have to be escaped
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function writeKey(name: string, style: Style): string {
    const [segment, ...others] = parseKeyPath(name, 0) ?? [];
    const isBare = segment?.type === "identifier" && others.length === 0;
    if (isBare && style.quote === undefined) {
        return name;
    }
    const isRaw = !name.includes("'") && !CONTROL.test(name);
    if (style.outer === undefined) {
        return isRaw && style.quote === "'" ? `'${name}'` : escape(name);
    }
    if (style.outer === "'") {
        // Nothing can be escaped in a raw string, but the path in it can have escapes.
        return escape(name).replaceAll("'", "\\u0027");
    }
    const text = isRaw ? `'${name}'` : escape(name);
    return text.replaceAll(/["\\]/g, "\\$&").replaceAll("${", "\\${");
}

/** Writes a string with double quotes. */
function escape(text: string): string {
    const escaped = text
        .replaceAll(/["\\]/g, "\\$&")
        .replaceAll("${", "\\${")
        .replaceAll(
            new RegExp(CONTROL, "g"),
            (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
        );
    return `"${escaped}"`;
}

// --- Checking the result

/**
 * Evaluates the files again with the new name, to see whether it became the same as one that was
 * already there, or hides it.
 *
 * @returns Where that one is
 */
async function findConflict(
    snapshot: Snapshot,
    files: readonly FileEdit[],
    before: ReadonlyMap<string, Analysis>,
    name: Name,
): Promise<Location | undefined> {
    const edited = new Map(files.map((file) => [file.file, file]));
    const after = snapshot.with(
        new Map(files.map(({ file, source, edits }) => [file, applyEdits(source, edits)])),
    );
    const groups = new NameGroups();
    const pairs: { file: string; range: Range; isNew: boolean; occurrence: Occurrence }[] = [];
    for (const [file, analysis] of before) {
        const edits = edited.get(file)?.edits ?? [];
        // Only the ones that are there now can be in the way, and only if they mean something.
        const known = analysis.occurrences.filter(
            (occurrence) => isNamed(occurrence, name) && occurrence.definitions.length > 0,
        );
        // oxlint-disable-next-line no-await-in-loop
        const result = await after.analyze(file);
        if (result === undefined) {
            continue;
        }
        groups.add(name, result);
        const found = new Map(
            result.occurrences
                .filter((occurrence) => isNamed(occurrence, name))
                .map((occurrence) => [occurrence.range.from, occurrence]),
        );
        const keep = (range: Range, isNew: boolean): void => {
            const occurrence = found.get(moveOffset(range.from, edits));
            if (occurrence !== undefined) {
                pairs.push({ file, range, isNew, occurrence });
            }
        };
        known.forEach(({ range }) => keep(range, false));
        edits.forEach(({ range }) => keep(range, true));
    }
    const renamed = new Set(
        pairs.flatMap(({ isNew, occurrence }) => (isNew ? (groups.of(occurrence) ?? []) : [])),
    );
    const conflict = pairs.find(
        ({ isNew, occurrence }) => !isNew && renamed.has(groups.of(occurrence) ?? ""),
    );
    return conflict && { file: conflict.file, range: conflict.range };
}

/** @param edits In source order */
export function applyEdits(source: string, edits: readonly TextEdit[]): string {
    const parts: string[] = [];
    let end = 0;
    for (const { range, text } of edits) {
        parts.push(source.slice(end, range.from), text);
        end = range.to;
    }
    return parts.join("") + source.slice(end);
}

/** @returns Where an offset that is not in the middle of an edit is afterwards */
function moveOffset(offset: number, edits: readonly TextEdit[]): number {
    let moved = offset;
    for (const { range, text } of edits) {
        if (range.to <= offset) {
            moved += text.length - (range.to - range.from);
        }
    }
    return moved;
}
