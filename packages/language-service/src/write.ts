// Writes values, types and signatures the way bconf does, for people to read.

import { formatPath } from "./syntax.ts";
import { KINDS, writeData, writeShortType } from "./type-info.ts";
import type {
    Entry,
    Kind,
    Parameter,
    Range,
    Segment,
    Shape,
    ShapeBranch,
    Signature,
    TypeInfo,
    UnknownValue,
    Value,
} from "./types.ts";

/** Longer types are written as their kind where there is only room for one line. */
const MAX_TYPE = 80;
/** How many values something can be are written, instead of only their kinds. */
const MAX_OPTIONS = 5;
/** How many keys or items of one block or array are written. */
const MAX_ENTRIES = 20;
/** How deeply blocks and arrays are written out. */
const MAX_NESTING = 2;

/** @returns A value in a few words, or its type if it is not known */
export function summarizeValue(value: Value): string {
    switch (value.kind) {
        case "unknown":
            return writeUnknown(value);
        case "block":
            return value.type === undefined ? "block" : `@type ${summarizeType(value.type)}`;
        case "array":
            return value.length === undefined ? "array" : `array of ${value.length}`;
        default:
            return writeData(value.value);
    }
}

/** @returns What a value can be, such as `80 | 443` or `int | float` */
function writeUnknown(value: UnknownValue): string {
    const { kinds, types, options, isComplete, shapes } = value;
    const known = shapes.length > 0 ? shapes.map((shape) => shape.value) : options;
    if (isComplete || shapes.length > 0) {
        const names = new Set(known.map(nameOf));
        const text = [...names].join(" | ");
        if (names.size <= MAX_OPTIONS && text.length <= MAX_TYPE) {
            return names.has(UNKNOWN) ? UNKNOWN : text;
        }
    }
    return types.length === 0 && kinds.length === KINDS.length
        ? UNKNOWN
        : writeTypeOrKinds(types[0], kinds);
}

/** What is written for a value of which nothing is known. A type is `any` instead. */
const UNKNOWN = "unknown";

/** @returns One of the values that something can be, or its kind if it has keys or items */
function nameOf(value: Value): string {
    return value.kind === "unknown"
        ? writeUnknown(value)
        : "value" in value
          ? writeData(value.value)
          : value.kind;
}

/** @returns A type in one line for people, such as `int | "auto"`, or its kind if it is long */
export function summarizeType(type: TypeInfo): string {
    const text = writeShortType(type.data);
    return text.length > MAX_TYPE || text.includes("\n") ? type.kind : text;
}

/**
 * Writes a name with its value, such as `port = 80`. If the value is not known, it has what it can
 * be instead, as in `host: string`. A `?` is after a name that may not exist. If it can be one of a
 * few blocks or arrays, it has each of them, with the condition that decides it.
 */
export function writeEntry(name: string, entry: Entry): string {
    const { exists, value } = entry;
    const shapes = "shapes" in value ? value.shapes : [];
    if (shapes.some((shape) => shape.value.kind === "block" || shape.value.kind === "array")) {
        const lines = shapes.map((shape) => `| ${writeShape(shape)}`);
        return `${name}${exists === "yes" ? "" : "?"}:\n${indent(lines.join("\n"))}`;
    }
    return writeEntryAt(name, entry, 0);
}

function writeShape({ value, branches }: Shape): string {
    const text = value.kind === "unknown" ? writeUnknown(value) : writeValueAt(value, 0);
    if (branches.length === 0) {
        return text;
    }
    // After the first line, because the last one can be far away.
    const [first, ...others] = text.split("\n");
    return [`${first} // ${writeBranches(branches)}`, ...others].join("\n");
}

/** @returns When a value is used, such as `if $is_prod` */
function writeBranches(branches: readonly ShapeBranch[]): string {
    const conditions = branches.flatMap(({ condition, isMet }) =>
        condition === undefined ? [] : isMet ? condition : `not ${condition}`,
    );
    const isOther = conditions.length < branches.length;
    if (conditions.length === 0 || (branches.length === 1 && branches[0]?.isMet === false)) {
        return "otherwise";
    }
    return `if ${conditions.join(" and ")}${isOther ? ", otherwise" : ""}`;
}

function writeEntryAt(name: string, { exists, value }: Entry, depth: number): string {
    const optional = exists === "yes" ? "" : "?";
    return value.kind === "unknown"
        ? `${name}${optional}: ${writeUnknown(value)}`
        : `${name}${optional} = ${writeValueAt(value, depth)}`;
}

/**
 * Writes a value like bconf does. Where it is not known, it has what it can be in angle brackets,
 * and `...` stands for other keys or items that there may be.
 */
export function writeValue(value: Value): string {
    return writeValueAt(value, 0);
}

function writeValueAt(value: Value, depth: number): string {
    switch (value.kind) {
        case "unknown":
            return `<${writeUnknown(value)}>`;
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
                return value.isComplete ? "{}" : "{ ... }";
            }
            if (depth >= MAX_NESTING) {
                return "{ ... }";
            }
            const lines = segments
                .slice(0, MAX_ENTRIES)
                .map((segment) =>
                    writeEntryAt(formatPath([segment]), value.get(segment), depth + 1),
                );
            if (segments.length > MAX_ENTRIES) {
                lines.push(`// and ${segments.length - MAX_ENTRIES} more`);
            }
            if (!value.isComplete) {
                lines.push("...");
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
                writeValueAt(value.get(index).value, depth + 1),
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

/**
 * Writes a signature the way the spec does, such as `env(name: string, fallback?: string): string`.
 *
 * @returns The text, and where each parameter is in it
 */
export function writeSignature(
    name: string,
    signature: Signature,
): { text: string; parameters: Range[] } {
    let text = `${name}(`;
    const parameters = signature.parameters.map((parameter, index) => {
        text += index === 0 ? "" : ", ";
        const from = text.length;
        text += writeParameter(parameter);
        return { from, to: text.length };
    });
    const returns = writeTypeOrKinds(signature.returnType, signature.returns);
    return { text: `${text}): ${returns}`, parameters };
}

function writeParameter({ name, kinds, type, isOptional, isVariadic }: Parameter): string {
    const optional = isOptional ? "?" : "";
    return `${isVariadic ? "..." : ""}${name}${optional}: ${writeTypeOrKinds(type, kinds)}`;
}

function writeTypeOrKinds(type: TypeInfo | undefined, kinds: readonly Kind[]): string {
    if (type !== undefined) {
        return summarizeType(type);
    }
    return kinds.length === KINDS.length ? "any" : kinds.join(" | ");
}

function indent(text: string): string {
    return text.replaceAll(/^/gm, "    ");
}
