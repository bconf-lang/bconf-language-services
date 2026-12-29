// Writes values, types and signatures the way bconf does, for people to read.

import { formatPath } from "./syntax.ts";
import { KINDS, writeData } from "./type-info.ts";
import type { Kind, Parameter, Range, Segment, Signature, TypeInfo, Value } from "./types.ts";

/** Longer types are written as their kind where there is only room for one line. */
const MAX_TYPE = 80;
/** How many keys or items of one block or array are written. */
const MAX_ENTRIES = 20;
/** How deeply blocks and arrays are written out. */
const MAX_NESTING = 2;

/** @returns A value in a few words */
export function summarizeValue(value: Value): string {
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
