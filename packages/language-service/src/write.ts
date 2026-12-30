// Writes values, types and signatures the way bconf does, for people to read.

import { writeKeyPath } from "./syntax.ts";
import { KINDS, writeData, writeShortType } from "./type-info.ts";
import type {
    ArrayInfo,
    BlockInfo,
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
/** How many keys, items and shapes are written in all. */
const MAX_WRITTEN = 1000;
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
    const { kinds, types } = value;
    return (
        writeNames(value) ??
        (types.length === 0 && kinds.length === KINDS.length
            ? UNKNOWN
            : writeTypeOrKinds(types[0], kinds))
    );
}

/** @returns Each of the values, or `undefined` if they are not known or too long for one line */
function writeNames({
    options,
    isComplete,
    shapes,
    hasMoreShapes,
}: UnknownValue): string | undefined {
    if (hasMoreShapes || (!isComplete && shapes.length === 0)) {
        return undefined;
    }
    const known = shapes.length > 0 ? shapes.map((shape) => shape.value) : options;
    const names = new Set(known.map(nameOf));
    const text = [...names].join(" | ");
    if (names.size > MAX_OPTIONS || text.length > MAX_TYPE) {
        return undefined;
    }
    return names.has(UNKNOWN) ? UNKNOWN : text;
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
 * be instead, as in `host: string`. A `?` is after a name that may not exist. If a condition
 * decides which block or array it is, it has each of them, with the condition.
 */
export function writeEntry(name: string, entry: Entry): string {
    return new Writer().entry(name, entry, 0);
}

/**
 * Writes a value like bconf does. Where it is not known, it has what it can be in angle brackets,
 * and `...` stands for other keys or items that there may be.
 */
export function writeValue(value: Value): string {
    return new Writer().value(value, 0);
}

class Writer {
    /** Blocks that depend on conditions can be in each other, which makes them very long. */
    #left = MAX_WRITTEN;

    entry(name: string, { exists, value }: Entry, depth: number): string {
        const start = `${name}${exists === "yes" ? "" : "?"}`;
        const shapes = this.#shapes(value, depth);
        if (shapes !== undefined) {
            return `${start}:\n${indent(shapes)}`;
        }
        return value.kind === "unknown"
            ? `${start}: ${writeUnknown(value)}`
            : `${start} = ${this.#plain(value, depth)}`;
    }

    value(value: Value, depth: number): string {
        const shapes = this.#shapes(value, depth);
        return shapes === undefined ? this.#plain(value, depth) : `(\n${indent(shapes)}\n)`;
    }

    /** @returns Each value that it can be, or `undefined` if one line can say all of it */
    #shapes(value: Value, depth: number): string | undefined {
        if (!("shapes" in value) || value.shapes.length === 0 || depth >= MAX_NESTING) {
            return undefined;
        }
        const { shapes, hasMoreShapes } = value;
        const hasContainers = shapes.some(
            ({ value: { kind } }) => kind === "block" || kind === "array",
        );
        if (!hasContainers && value.kind === "unknown" && writeNames(value) !== undefined) {
            return undefined;
        }
        const written = this.#take(shapes).map((shape) => `| ${this.#shape(shape, depth)}`);
        if (hasMoreShapes || written.length < shapes.length) {
            written.push("// and more");
        }
        return written.join("\n");
    }

    #shape({ value, branches }: Shape, depth: number): string {
        const text = value.kind === "unknown" ? writeUnknown(value) : this.#plain(value, depth);
        if (branches.length === 0) {
            return text;
        }
        // After the first line, because the last one can be far away.
        const [first, ...others] = text.split("\n");
        return [`${first} // ${writeBranches(branches)}`, ...others].join("\n");
    }

    #plain(value: Value, depth: number): string {
        switch (value.kind) {
            case "unknown":
                return `<${writeUnknown(value)}>`;
            case "block":
                return this.#block(value, depth);
            case "array":
                return this.#array(value, depth);
            default:
                return writeData(value.value);
        }
    }

    #block(value: BlockInfo, depth: number): string {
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
        const shown = this.#take(segments.slice(0, MAX_ENTRIES));
        const lines = shown.map((segment) =>
            this.entry(writeKeyPath([segment]), value.get(segment), depth + 1),
        );
        if (segments.length > shown.length) {
            lines.push(`// and ${segments.length - shown.length} more`);
        }
        if (!value.isComplete) {
            lines.push("...");
        }
        return `{\n${indent(lines.join("\n"))}\n}`;
    }

    #array(value: ArrayInfo, depth: number): string {
        const { length } = value;
        if (length === undefined || (length > 0 && depth >= MAX_NESTING)) {
            return "[ ... ]";
        }
        const indexes = Array.from({ length: Math.min(length, MAX_ENTRIES) }, (_, index) => index);
        const items = this.#take(indexes).map((index) =>
            this.value(value.get(index).value, depth + 1),
        );
        const hasAll = items.length === length;
        if (!hasAll) {
            items.push(`// and ${length - items.length} more`);
        }
        const line = `[${items.join(", ")}]`;
        return hasAll && line.length <= 60 && !line.includes("\n")
            ? line
            : `[\n${indent(items.join("\n"))}\n]`;
    }

    /** @returns The ones that there is still room for */
    #take<T>(items: readonly T[]): readonly T[] {
        const taken = items.slice(0, Math.max(this.#left, 0));
        this.#left -= taken.length;
        return taken;
    }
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
