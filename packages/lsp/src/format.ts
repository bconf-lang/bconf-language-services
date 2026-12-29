// Writes what the service finds as text and Markdown. Text from a document only ever ends up in code
// or escaped, because a viewer of Markdown would load the images that it names.

import {
    formatPath,
    writeData,
    type Entry,
    type Kind,
    type Segment,
    type TypeInfo,
    type Value,
} from "@bconf/language-service";

/** Longer types are written as their kind where there is only room for one line. */
const MAX_TYPE = 80;
/** How many keys or items of one block or array are written. */
const MAX_ENTRIES = 20;
/** How deeply blocks and arrays are written out. */
const MAX_NESTING = 2;

const ARTICLES: Record<Kind, string> = {
    string: "a string",
    int: "an int",
    float: "a float",
    boolean: "a boolean",
    null: "`null`",
    array: "an array",
    block: "a block",
};

/** @returns What a value can be, such as `a string or an int`, or `undefined` if it can be anything */
export function describeKinds(kinds: readonly Kind[]): string | undefined {
    if (kinds.length === 0 || kinds.length === Object.keys(ARTICLES).length) {
        return undefined;
    }
    const names = kinds.map((kind) => ARTICLES[kind]);
    const last = names.pop();
    return names.length === 0 ? last : `${names.join(", ")} or ${last}`;
}

/** @returns A value in a few words */
export function summarize(value: Value): string {
    switch (value.kind) {
        case "unknown":
            return `unknown ${describeUnknown(value)}`.trimEnd();
        case "block":
            return value.type === undefined ? "block" : `@type ${summarizeType(value.type)}`;
        case "array":
            return value.length === undefined ? "array" : `array of ${value.length}`;
        default:
            return writeData(value.value);
    }
}

function describeUnknown({ kinds, types: [type] }: Extract<Value, { kind: "unknown" }>): string {
    return type === undefined ? (kinds.length === 1 && kinds[0]) || "" : summarizeType(type);
}

/** @returns A type in one line */
export function summarizeType(type: TypeInfo): string {
    const text = type.toString();
    return text.length > MAX_TYPE || text.includes("\n") ? type.kind : text;
}

/**
 * Writes a value like bconf does. What is not known is in angle brackets, and a comment says what
 * may be missing or left out.
 */
export function writeValue(value: Value, depth = 0): string {
    switch (value.kind) {
        case "unknown":
            return value.kinds.length === 1 ? `<unknown ${value.kinds[0]}>` : "<unknown>";
        case "block": {
            if (value.type !== undefined) {
                const { type } = value;
                return `@type ${depth === 0 ? type.toString() : summarizeType(type)}`;
            }
            const segments: Segment[] = [
                ...value.keys().map((name): Segment => ({ type: "key", name })),
                ...value.variables().map((name): Segment => ({ type: "variable", name })),
            ];
            if (segments.length === 0) {
                return value.isComplete ? "{}" : "{ <unknown> }";
            }
            if (depth >= MAX_NESTING) {
                return "{ ... }";
            }
            const lines = segments.slice(0, MAX_ENTRIES).map((segment) => {
                const entry = value.get(segment);
                const note = entry.exists === "yes" ? "" : " // may not exist";
                return `${formatPath([segment])} = ${writeValue(entry.value, depth + 1)}${note}`;
            });
            if (segments.length > MAX_ENTRIES) {
                lines.push(`// and ${segments.length - MAX_ENTRIES} more`);
            }
            if (!value.isComplete) {
                lines.push("// and maybe more");
            }
            return `{\n${indent(lines.join("\n"))}\n}`;
        }
        case "array": {
            const { length } = value;
            if (length === undefined || (length > 0 && depth >= MAX_NESTING)) {
                return "[ ... ]";
            }
            const count = Math.min(length, MAX_ENTRIES);
            const items = Array.from({ length: count }, (_, index) =>
                writeValue(value.get(index).value, depth + 1),
            );
            if (length > MAX_ENTRIES) {
                items.push(`// and ${length - MAX_ENTRIES} more`);
            }
            const line = `[${items.join(", ")}]`;
            return length <= MAX_ENTRIES && line.length <= 60 && !line.includes("\n")
                ? line
                : `[\n${indent(items.join("\n"))}\n]`;
        }
        default:
            return writeData(value.value);
    }
}

/** @returns A code block with a name and its value, and what else there is to say about it */
export function describeEntry(name: string, { exists, value }: Entry): string {
    const notes: string[] = [];
    let code = name;
    if (value.kind === "unknown") {
        const kinds = describeKinds(value.kinds);
        notes.push(kinds === undefined ? "Unknown value." : `Unknown value: ${kinds}.`);
    } else {
        code = `${name} = ${writeValue(value)}`;
    }
    if (exists === "maybe") {
        notes.push("It may not exist.");
    }
    return [codeBlock(code), ...notes].join("\n\n");
}

/** @returns A type in Markdown, with what it says for people */
export function describeType(type: TypeInfo): string {
    return [codeBlock(`@type ${type.toString()}`), ...describeForPeople(type)].join("\n\n");
}

export function describeForPeople({ description, isDeprecated }: TypeInfo): string[] {
    return [
        ...(isDeprecated ? ["**Deprecated**"] : []),
        ...(description === undefined ? [] : [escapeMarkdown(description)]),
    ];
}

export function codeBlock(code: string): string {
    const fence = "`".repeat(Math.max(3, longestBackticks(code) + 1));
    return `${fence}bconf\n${code}\n${fence}`;
}

/** @returns The first line of the text as code, cut off if it is long */
export function codeSpan(text: string): string {
    const [first = "", ...rest] = text.split(/\r\n|\r|\n/);
    const short = first.length > 80 ? `${first.slice(0, 80)}…` : first;
    const code = rest.length > 0 && short === first ? `${short} …` : short;
    const fence = "`".repeat(longestBackticks(code) + 1);
    const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
    return `${fence}${pad}${code}${pad}${fence}`;
}

/** @returns Text that means nothing in Markdown */
export function escapeMarkdown(text: string): string {
    return text.replaceAll(/[\\`*_{}[\]<>()#+\-.!|~&=]/g, "\\$&");
}

export function link(label: string, url: string): string {
    const text = escapeMarkdown(label);
    const target = url.replaceAll(
        /[\s()<>\\]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    );
    return `[${text}](${target})`;
}

function indent(text: string): string {
    return text.replaceAll(/^/gm, "    ");
}

function longestBackticks(text: string): number {
    return Math.max(0, ...(text.match(/`+/g) ?? []).map(({ length }) => length));
}
