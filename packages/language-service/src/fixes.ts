// The changes to the text of a document that quick fixes make. They keep its layout.

import { BlockValue, FloatValue, type Value as BconfValue } from "bconfjs";
import { findMismatches, type BlockLiteralNode, type DocumentNode } from "bconfjs/tooling";
import { writeKeyPath } from "./syntax.ts";
import type { Fix, LintCode, Range, TextEdit, TypeInfo } from "./types.ts";

/** How deeply the blocks of a new value are written, which `self` could make endless. */
const MAX_DEPTH = 5;
/** How long a new value can be. */
const MAX_LENGTH = 200;
/** What a block is indented by, if nothing in the document says it. */
const INDENT = "    ";

/**
 * @returns A fix that removes statements. Each one takes its line with it if nothing else is on it,
 *   and one separator otherwise.
 */
export function createRemovalFix(title: string, source: string, statements: readonly Range[]): Fix {
    const ranges = statements
        .map((statement) => removalOf(source, statement))
        .toSorted((left, right) => left.from - right.from);
    const edits: TextEdit[] = [];
    for (const { from, to } of ranges) {
        const last = edits.at(-1);
        if (last !== undefined && from <= last.range.to) {
            last.range.to = Math.max(last.range.to, to);
        } else {
            edits.push({ range: { from, to }, text: "" });
        }
    }
    return { title, edits };
}

/** @returns What to remove for a statement */
function removalOf(source: string, { from, to }: Range): Range {
    const lineStart = startOfLine(source, from);
    const lineEnd = endOfLine(source, to);
    const before = source.slice(lineStart, from);
    const after = source.slice(to, lineEnd);
    if (/^\s*$/.test(before) && /^[ \t]*;?\s*$/.test(after)) {
        if (lineEnd < source.length) {
            return { from: lineStart, to: lineEnd + 1 };
        }
        // The last line has no line break of its own.
        const previous = lineStart === 0 ? 0 : source[lineStart - 2] === "\r" ? 2 : 1;
        return { from: lineStart - previous, to: lineEnd };
    }
    const [separator] = /^[ \t]*;[ \t]*/.exec(after) ?? [];
    if (separator !== undefined) {
        return { from, to: to + separator.length };
    }
    const [previous] = /[ \t]*;[ \t]*$/.exec(before) ?? [];
    if (previous !== undefined) {
        return { from: from - previous.length, to };
    }
    const [space = ""] = /^[ \t]*/.exec(after) ?? [];
    return { from, to: to + space.length };
}

function replacement(from: number, to: number, text: string): TextEdit {
    return { range: { from, to }, text };
}

/**
 * @param node The block to add them to, or the document for the root
 * @returns The edit that adds statements at the end of a block, or `undefined` if it is not closed
 */
export function insertStatements(
    source: string,
    node: BlockLiteralNode | DocumentNode,
    statements: readonly string[],
): TextEdit | undefined {
    const eol = lineBreakOf(source);
    if (node.type === "doc") {
        const isEnded = source === "" || source.endsWith("\n");
        const text = `${statements.join(eol)}${source.endsWith("\n") ? eol : ""}`;
        const at = source.length;
        return { range: { from: at, to: at }, text: isEnded ? text : `${eol}${text}` };
    }

    const open = node.start;
    const close = (node.end ?? open) - 1;
    if (source[close] !== "}") {
        return undefined;
    }
    const inner = source.slice(open + 1, close);
    const end = open + 1 + inner.trimEnd().length;
    if (!source.slice(open, close).includes("\n")) {
        const line = statements.join("; ");
        if (inner.trim() === "") {
            return replacement(open + 1, close, ` ${line} `);
        }
        return replacement(end, end, inner.trimEnd().endsWith(";") ? ` ${line}` : `; ${line}`);
    }

    const closeLine = startOfLine(source, close);
    const last = node.body.at(-1);
    // The one of the last statement, if that starts its line.
    const known =
        last && /^\s*$/.test(source.slice(startOfLine(source, last.start), last.start))
            ? indentOf(source, last.start)
            : undefined;
    const unit = source.includes("\n\t") ? "\t" : INDENT;
    const indent = known ?? `${indentOf(source, open)}${unit}`;
    const lines = statements.map((statement) => `${indent}${statement}`).join(eol);
    return /^\s*$/.test(source.slice(closeLine, close))
        ? replacement(closeLine, closeLine, `${lines}${eol}`)
        : replacement(end, end, `${eol}${lines}`);
}

/** How a function is called in a document, which its declaration has to allow. */
export type Usage = {
    arguments: "none" | "values" | "words";
    /** Whether its result is left unused, which only a directive can be. */
    isStatement: boolean;
    isValue: boolean;
};

/** @returns A fix that declares a function that is not known, so that it is */
export function declareFix(
    source: string,
    { body }: DocumentNode,
    type: "modifier" | "directive",
    name: string,
    usage: Usage,
): Fix {
    const eol = lineBreakOf(source);
    const [first] = body;
    // The version of the file is said first.
    const isAfter = first?.type === "directive" && first.name === "@bconf";
    const end = isAfter ? endOfLine(source, first.end ?? first.start) : 0;
    const line = `@declare ${type} ${name}${writeUsage(type, usage)}`;
    const edit = isAfter
        ? {
              range: { from: end, to: end },
              text: `\n${line}${source[end - 1] === "\r" ? "\r" : ""}`,
          }
        : { range: { from: 0, to: 0 }, text: `${line}${eol}` };
    const shown = type === "directive" ? `@${name}` : name;
    return { title: `Declare ${shown}`, edits: [edit] };
}

/** @returns The details and contents of a declaration, which are none if it takes nothing */
function writeUsage(type: "modifier" | "directive", usage: Usage): string {
    let detail = "";
    if (type === "directive" && usage.isStatement) {
        detail = usage.isValue ? "discardable = true" : "returns = @type void";
    }
    const contents = {
        none: "",
        values: "any",
        words: "(@type word | @type any)",
    }[usage.arguments];
    const details = detail === "" ? "{}" : `{ ${detail} }`;
    if (contents !== "") {
        return ` : ${details} : ${contents}`;
    }
    return detail === "" ? "" : ` : ${details}`;
}

/** @returns A fix that turns a rule off for the line that a problem starts in */
export function ignoreFix(source: string, offset: number, code: LintCode): Fix {
    const from = startOfLine(source, offset);
    const text = `${indentOf(source, offset)}// bconf-ignore ${code}${lineBreakOf(source)}`;
    return { title: `Ignore this ${code} problem`, edits: [{ range: { from, to: from }, text }] };
}

/** @returns A value that a type allows, as bconf writes it, or `undefined` if none is obvious */
export function writePlaceholder(type: TypeInfo): string | undefined {
    const value = findPlaceholder(type, 0);
    if (value === undefined || findMismatches(value, type.data).length > 0) {
        return undefined;
    }
    const text = writeLiteral(value);
    return text.length > MAX_LENGTH ? undefined : text;
}

/** @returns The default, the first allowed value, or an empty value of the kind */
function findPlaceholder(type: TypeInfo, depth: number): BconfValue | undefined {
    if (depth > MAX_DEPTH) {
        return undefined;
    }
    const { data, kind } = type;
    if (type.default !== undefined) {
        return type.default;
    }
    const values = data.get("values");
    if (Array.isArray(values) && values.length > 0) {
        return values[0];
    }
    const min = data.get("min");
    const max = data.get("max");
    switch (kind) {
        case "literal":
            return data.get("value") ?? null;
        case "union":
            return type.branches
                .map((branch) => findPlaceholder(branch, depth + 1))
                .find((value) => value !== undefined);
        case "string": {
            const length = Number(min ?? 0);
            return length > MAX_LENGTH ? undefined : "x".repeat(length);
        }
        case "int":
        case "number":
        case "float": {
            const low = min === null || min === undefined ? -Infinity : numberOf(min);
            const high = max === null || max === undefined ? Infinity : numberOf(max);
            const found = Math.min(Math.max(0, low), high);
            return kind === "float" ? new FloatValue(found) : Math.ceil(found);
        }
        case "boolean":
            return false;
        case "any":
            return null;
        case "array": {
            const items: BconfValue[] = [];
            const listed = (data.get("items") ?? []) as BconfValue[];
            const count = Math.max(listed.length, Number(min ?? 0));
            for (let index = 0; index < Math.min(count, MAX_DEPTH); index += 1) {
                const inner = type.itemType(index);
                const item = inner && findPlaceholder(inner, depth + 1);
                if (item === undefined) {
                    return undefined;
                }
                items.push(item);
            }
            return items;
        }
        case "block": {
            const block = new BlockValue();
            for (const key of type.keys) {
                if (!key.isOptional) {
                    const value = findPlaceholder(key.type, depth + 1);
                    if (value === undefined) {
                        return undefined;
                    }
                    block.set(key.name, value);
                }
            }
            return block;
        }
        default:
            return undefined;
    }
}

function numberOf(value: BconfValue): number {
    return Number(value instanceof FloatValue ? value.value : value);
}

/** Writes all of a value in one line, unlike `writeData()`, which leaves out what is long. */
function writeLiteral(value: BconfValue): string {
    if (Array.isArray(value)) {
        return `[${value.map(writeLiteral).join(", ")}]`;
    }
    if (value instanceof BlockValue) {
        const entries = Array.from(
            value,
            ([name, item]) => `${writeKeyPath([{ type: "key", name }])} = ${writeLiteral(item)}`,
        );
        return entries.length === 0 ? "{}" : `{ ${entries.join("; ")} }`;
    }
    if (typeof value === "string") {
        return JSON.stringify(value).replaceAll("${", "\\${");
    }
    return value instanceof FloatValue ? value.toString() : String(value);
}

function startOfLine(source: string, offset: number): number {
    return offset === 0 ? 0 : source.lastIndexOf("\n", offset - 1) + 1;
}

/** @returns Where the line break after an offset is, or the end of the source */
function endOfLine(source: string, offset: number): number {
    const found = source.indexOf("\n", offset);
    return found === -1 ? source.length : found;
}

/** @returns What the line of an offset starts with */
function indentOf(source: string, offset: number): string {
    const from = startOfLine(source, offset);
    return /^[ \t]*/.exec(source.slice(from, endOfLine(source, from)))?.[0] ?? "";
}

function lineBreakOf(source: string): string {
    return source.includes("\r\n") ? "\r\n" : "\n";
}
