import type { TextDocument } from "vscode-languageserver-textdocument";
import { MarkupKind, type Hover, type Location } from "vscode-languageserver/node";
import {
    listPlaces,
    summarizeType,
    writeEntry,
    writeSignature,
    type Analysis,
    type Occurrence,
    type TracedLocation,
    type TypeInfo,
} from "@bconf/language-service";
import {
    codeBlock,
    describeForPeople,
    describeFunction,
    describeType,
    escapeMarkdown,
    link,
} from "./format.ts";
import { toRange } from "./navigation.ts";

/** Run by the editor with a place and the ones to show there, which only its own extension can do. */
export const PLACES_COMMAND = "bconf.showPlaces";

/** How many places the editor is told. They are a part of the text of a link. */
const MAX_PLACES = 50;
/** How many types a name is shown with, which are more than one if there are several schemas. */
const MAX_TYPES = 4;

/** Gives the text of a file, or `undefined` if it cannot be loaded. */
export type Load = (file: string) => Promise<TextDocument | undefined>;

type Request = {
    analysis: Analysis;
    document: TextDocument;
    offset: number;
    load: Load;
    /** Whether the editor can run `PLACES_COMMAND`. */
    canShowPlaces: boolean;
};

export async function hover(request: Request): Promise<Hover | null> {
    const { analysis, document, offset } = request;
    return (
        hoverFunction(analysis, document, offset) ??
        hoverType(analysis, document, offset) ??
        hoverName(request)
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

/** Shows the value of a key or variable, what it has to match, and where it is set. */
async function hoverName(request: Request): Promise<Hover | null> {
    const { analysis, document, offset } = request;
    const occurrence = analysis.occurrenceAt(offset);
    if (occurrence === undefined || offset >= occurrence.range.to) {
        return null;
    }
    const { entry, range } = occurrence;
    if (entry.exists === "no") {
        return null;
    }

    const { value } = entry;
    const types = typesFor(analysis, occurrence);
    const [type] = types;
    const name = writtenPath(analysis, occurrence);
    const parts: string[] = [];
    if (
        value.kind === "unknown" &&
        value.options.length === 0 &&
        types.length === 1 &&
        type !== undefined
    ) {
        // The type says more than the kinds, and is all that there is to show.
        const isShort = summarizeType(type) === type.toString();
        const text = writeEntry(name, { ...entry, value: { ...value, types: [type] } });
        parts.push(codeBlock(text), ...(isShort ? describeForPeople(type) : [describeType(type)]));
    } else {
        parts.push(
            codeBlock(writeEntry(name, entry)),
            ...(value.kind === "block" && value.type !== undefined
                ? describeForPeople(value.type)
                : []),
            ...types.map(describeType),
        );
    }
    const places = await describePlaces(request, occurrence);
    if (places !== undefined) {
        parts.push(places);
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

/** Says where the value is set, unless that is only the statement that the position is in. */
async function describePlaces(
    { analysis, document, load, canShowPlaces }: Request,
    occurrence: Occurrence,
): Promise<string | undefined> {
    const { steps, isComplete } = analysis.trace(occurrence);
    const places = listPlaces(steps);
    const { from } = occurrence.range;
    const [first] = places;
    if (first === undefined) {
        return undefined;
    }
    if (places.length === 1 && isComplete) {
        const isHere =
            first.file === analysis.file && first.range.from <= from && from < first.range.to;
        return isHere ? undefined : describePlace(first, analysis.file, load);
    }

    const count = `${places.length}${isComplete ? "" : " or more"}`;
    const text = `Set in ${count} places`;
    if (!canShowPlaces) {
        return text;
    }
    // The last ones decide what the value is.
    const shown = await Promise.all(places.slice(-MAX_PLACES).map((place) => locate(place, load)));
    const locations = shown.filter((location) => location !== undefined);
    if (locations.length === 0) {
        return text;
    }
    const args = [document.uri, document.positionAt(from), locations];
    return link(text, `command:${PLACES_COMMAND}?${encodeURIComponent(JSON.stringify(args))}`);
}

/** @returns `undefined` if the editor cannot open the file, such as a remote one */
async function locate({ file, target }: TracedLocation, load: Load): Promise<Location | undefined> {
    const document = isRemote(file) ? undefined : await load(file);
    return document && { uri: document.uri, range: toRange(target, document) };
}

async function describePlace(
    { file, range }: TracedLocation,
    from: string,
    load: Load,
): Promise<string | undefined> {
    const document = await load(file);
    if (document === undefined) {
        return undefined;
    }
    const line = document.positionAt(range.from).line + 1;
    const [before, label] =
        file === from ? ["Set on", `line ${line}`] : ["Set in", `${fileName(file)}:${line}`];
    // Editors cannot open a remote file, and a browser would download it once more.
    const place = isRemote(file) ? escapeMarkdown(label) : link(label, `${document.uri}#L${line}`);
    return `${before} ${place}`;
}

function isRemote(file: string): boolean {
    return /^https?:/i.test(file);
}

function fileName(file: string): string {
    const name = file.slice(file.lastIndexOf("/") + 1);
    try {
        return decodeURIComponent(name);
    } catch {
        return name;
    }
}
