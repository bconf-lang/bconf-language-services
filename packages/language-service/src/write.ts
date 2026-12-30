// Writes values, types and signatures the way bconf does, for people to read, and words the messages
// that have them.

import { BlockValue, FloatValue, type Value as BconfValue } from "bconfjs";
import type { Expression, WordNode } from "bconfjs/tooling";
import { writeKeyPath, quoteForMessage, rangeOf, writeString } from "./syntax.ts";
import { KINDS, TypeData, listUnionTypes, kindOf, listIn, STRUCTURE } from "./type-info.ts";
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
import { Unknown, isPrimitive, type StoredValue } from "./values.ts";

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
            return `@type ${depth === 0 ? writeType(type) : summarizeType(type)}`;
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

// --- Wording messages
//
// A message is short and says one thing. It starts with a capital, has no full stop, and has names,
// types and values in backticks.

/** How many of the allowed values or of the types in a union a message names. */
const MAX_NAMES = 10;
/** How long a block type in a union can be to be written with its keys. */
const MAX_BRANCH = 60;
/** The details of a type that say nothing about the kind of value that it expects. */
const LIMITS = ["min", "max", "unique", "strict", "default", "examples"];

/** @param what What it has to be, and `found` what it is, as they are written */
export function expectedButFound(what: string, found: string): string {
    return `Expected ${what}, found ${found}`;
}

/** Quotes what is already written as bconf, whose escapes `quoteForMessage()` would write twice. */
export function quoteWritten(text: string): string {
    return quoteForMessage(text).replaceAll("\\\\", "\\");
}

/** @returns Kinds as a type, such as `number | string` */
export function writeKinds(kinds: readonly Kind[]): string {
    if (kinds.length === KINDS.length) {
        return "any";
    }
    const isNumber = kinds.includes("int") && kinds.includes("float");
    return kinds
        .filter((kind) => !(isNumber && kind === "float"))
        .map((kind) => (isNumber && kind === "int" ? "number" : kind))
        .join(" | ");
}

/** @returns A value in backticks, as bconf writes it, or its kinds if it is not known */
export function writeFound(value: StoredValue): string {
    if (value instanceof Unknown) {
        return quoteForMessage(writeKinds(value.kinds));
    }
    return isPrimitive(value) ? quoteWritten(writeData(value)) : quoteForMessage(value.kind);
}

/** @returns The same for a value as data */
export function writeFoundData(data: BconfValue): string {
    if (Array.isArray(data)) {
        return quoteForMessage("array");
    }
    return data instanceof Map ? quoteForMessage("block") : quoteWritten(writeData(data));
}

/** @returns Values such as `"dev" | "prod"` */
export function writeOptions(values: readonly BconfValue[]): string {
    return limitNames([...new Set(values.map((value) => writeData(value)))]);
}

/**
 * @returns A type in the short notation, such as `int | "auto"`, without the limits that its values
 *   also have to keep. A union always names its types.
 */
export function writeExpected(type: TypeInfo): string {
    const data = new Map(type.data);
    LIMITS.forEach((name) => data.delete(name));
    const plain =
        data.size === type.data.size ? type : new TypeData(new BlockValue(data), type.isComplete);
    const text = summarizeType(plain);
    return text === "union"
        ? limitNames([...new Set(listUnionTypes(type).map(writeBranch))])
        : text;
}

function writeBranch(type: TypeInfo): string {
    const text = summarizeType(type);
    if (type.kind !== "block" || text !== "block" || type.keys.length === 0) {
        return text;
    }
    const keys = type.keys.map(
        ({ name, isOptional, type: inner }) =>
            `${writeKeyPath([{ type: "key", name }])} ${isOptional ? "?=" : "="} ${summarizeType(inner)}`,
    );
    const written = `{ ${keys.join("; ")} }`;
    return written.length > MAX_BRANCH ? text : written;
}

function limitNames(names: readonly string[]): string {
    const written = names.slice(0, MAX_NAMES).join(" | ");
    return names.length > MAX_NAMES ? `${written} | ...` : written;
}

/** @returns Such as `1 item` or `2 items` */
export function writeCount(count: unknown, noun: string): string {
    return `${String(count)} ${noun}${Number(count) === 1 ? "" : "s"}`;
}

/** @returns Such as `at least 1 item` or `1 to 3 items`, without a limit that is missing */
export function writeCounts(min: unknown, max: unknown, noun: string): string {
    if (max === undefined || max === null) {
        return `at least ${writeCount(min, noun)}`;
    }
    if (min === undefined || min === null) {
        return `at most ${writeCount(max, noun)}`;
    }
    return Number(min) === Number(max)
        ? writeCount(min, noun)
        : `${Number(min)} to ${writeCount(max, noun)}`;
}

/** The message for a call that has too few or too many arguments. */
export function writeWrongCount(count: number, min: number, max: number): string {
    let range: string;
    if (max === Infinity) {
        range = `at least ${writeCount(min, "argument")}`;
    } else if (max === min + 1) {
        range = `${min} or ${writeCount(max, "argument")}`;
    } else {
        range = writeCounts(min, max, "argument");
    }
    return expectedButFound(range, String(count));
}

/** @returns Names such as `` `a`, `b`, and `c` `` */
export function listNames(names: readonly string[]): string {
    const written = names.slice(0, 5).map(quoteForMessage);
    if (names.length > written.length) {
        written.push(`${names.length - written.length} more`);
    }
    const last = written.pop() ?? "";
    if (written.length < 2) {
        return written.length === 0 ? last : `${written[0]} and ${last}`;
    }
    return `${written.join(", ")}, and ${last}`;
}

/** @returns An argument as it is written, in backticks, or only its kind if that is long */
export function writeNode(node: Expression | WordNode | undefined, source: string): string {
    if (node === undefined) {
        return "nothing";
    }
    if (node.type === "word") {
        return quoteForMessage(node.text);
    }
    const { from, to } = rangeOf(node);
    const text = source.slice(from, to);
    const isShort = text.length <= 40 && !text.includes("\n");
    return isShort && node.type !== "block" && node.type !== "array"
        ? quoteWritten(text)
        : quoteForMessage(node.type);
}

// --- Writing types and plain data

/** How many keys, items or branches are written. */
const MAX_TYPE_ENTRIES = 30;
const MAX_TYPE_NESTING = 3;
const MAX_LINE = 80;
const MAX_STRING = 200;

/**
 * Writes types. A few lines can describe a type of any size, so that it leaves out what is too
 * much.
 */
class TypeWriter {
    /** How many types it still writes in full. */
    #left = 200;
    #isShort: boolean;

    /** @param isShort Whether to leave out `@type`, which bconf needs but people do not */
    constructor(isShort = false) {
        this.#isShort = isShort;
    }

    /** Writes the arguments of `@type`, such as `array : { min = 1 } : string`. */
    write(type: BlockValue, depth: number): string {
        const kind = kindOf(type);
        const contents = type.get("contents") as BlockValue | null | undefined;
        const details = writeDetails(type);
        const separator = details === undefined ? " ::" : " :";
        this.#left -= 1;
        const text = `${this.#writeKind(type, depth)}${details === undefined ? "" : ` : ${details}`}`;
        if (contents !== undefined && contents !== null) {
            return this.#left > 0
                ? `${text}${separator} ${this.write(contents, depth)}`
                : `${text}${separator} ...`;
        }
        return kind === "array" && type.has("items") && contents === undefined
            ? `${text}${separator} any`
            : text;
    }

    #writeKind(type: BlockValue, depth: number): string {
        const kind = kindOf(type);
        const isFull = depth > MAX_TYPE_NESTING || this.#left < 0;
        switch (kind) {
            case "literal":
                return writeData(type.get("value") ?? null, depth);
            case "union": {
                if (isFull) {
                    return "(...)";
                }
                const branches = limit(listIn(type, "types"), (branch) =>
                    this.#writeNested(branch, depth),
                );
                const line = `(${branches.join(" | ")})`;
                return line.length <= MAX_LINE && !line.includes("\n")
                    ? line
                    : `(\n${indent(branches.map((branch) => `| ${branch}`).join("\n"))}\n)`;
            }
            case "array": {
                if (!type.has("items") && type.get("contents") !== null) {
                    return kind;
                }
                const items = listIn(type, "items");
                return isFull && items.length > 0
                    ? "[ ... ]"
                    : wrap(
                          "[",
                          "]",
                          ", ",
                          limit(items, (item) => this.#writeNested(item, depth)),
                      );
            }
            case "block": {
                const { keys } = new TypeData(type, true);
                const patterns = listIn(type, "patterns");
                if (keys.length + patterns.length === 0) {
                    return type.has("keys") ? "{}" : kind;
                }
                if (isFull || depth === MAX_TYPE_NESTING) {
                    return "{ ... }";
                }
                const lines = limit([...keys, ...patterns], (entry) =>
                    entry instanceof BlockValue
                        ? `${this.#writePattern(entry.get("key") as (string | BlockValue)[])} = ${this.#writeNested(entry.get("type") as BlockValue, depth + 1)}`
                        : `${writeKeyPath([{ type: "key", name: entry.name }])} ${entry.isOptional ? "?=" : "="} ${this.#writeNested(entry.type.data, depth + 1)}`,
                );
                return `{\n${indent(lines.join("\n"))}\n}`;
            }
            default:
                return kind;
        }
    }

    /** Writes a type in another one, where only some can be written without `@type`. */
    #writeNested(type: BlockValue, depth: number): string {
        const text = this.write(type, depth);
        if (this.#isShort) {
            return text;
        }
        const isShort =
            /^["([{\d-]/.test(text) || text === "true" || text === "false" || text === "null";
        const isArray = kindOf(type) === "array";
        const hasMore =
            (isArray ? type.get("contents") !== null : type.has("contents")) ||
            writeDetails(type) !== undefined;
        return isShort && !hasMore ? text : `@type ${text}`;
    }

    #writePattern(parts: readonly (string | BlockValue)[]): string {
        const written = parts.map((part) =>
            typeof part === "string"
                ? writeString(part).slice(1, -1)
                : // Without `@type`, it would be the value and not a type.
                  `\${@type ${this.write(part, MAX_TYPE_NESTING)}}`,
        );
        return `"${written.join("")}"`;
    }
}

/** Writes a type like the arguments of `@type`, without what is only for people. */
export function writeType(type: TypeInfo): string {
    return new TypeWriter().write(type.data, 0);
}

/** Writes a type for people, such as `int | "auto"` for `(@type int | "auto")`. */
function writeShortType(type: BlockValue): string {
    const text = new TypeWriter(true).write(type, 0);
    // Only a union in something else needs the brackets.
    const isOnlyUnion = kindOf(type) === "union" && !type.has("contents") && !writeDetails(type);
    return isOnlyUnion && !text.includes("\n") ? text.slice(1, -1) : text;
}

/** Writes the details, without the ones that are only for people. */
function writeDetails(type: BlockValue): string | undefined {
    const others = new Set(["kind", "desc", "deprecated", ...(STRUCTURE[kindOf(type)] ?? [])]);
    const details = Array.from(type).flatMap(([name, value]) =>
        others.has(name)
            ? []
            : value === true
              ? name
              : `${name} = ${writeData(value, MAX_TYPE_NESTING - 1)}`,
    );
    return details.length === 0 ? undefined : `{ ${details.join("; ")} }`;
}

/** Writes a value like bconf does, cut off if it is long. */
export function writeData(value: BconfValue, depth = 0): string {
    if (Array.isArray(value)) {
        return depth >= MAX_TYPE_NESTING && value.length > 0
            ? "[ ... ]"
            : wrap(
                  "[",
                  "]",
                  ", ",
                  limit(value, (item) => writeData(item, depth + 1)),
              );
    }
    if (value instanceof BlockValue) {
        if (depth >= MAX_TYPE_NESTING && value.size > 0) {
            return "{ ... }";
        }
        const entries = limit(
            [...value],
            ([name, item]) =>
                `${writeKeyPath([{ type: "key", name }])} = ${writeData(item, depth + 1)}`,
        );
        return entries.length === 0 ? "{}" : wrap("{ ", " }", "; ", entries);
    }
    if (typeof value === "string") {
        const text = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
        return writeString(text);
    }
    return value instanceof FloatValue ? value.toString() : String(value);
}

function limit<T>(items: readonly T[], write: (item: T) => string): string[] {
    const written = items.slice(0, MAX_TYPE_ENTRIES).map(write);
    return items.length > MAX_TYPE_ENTRIES ? [...written, "..."] : written;
}

function wrap(open: string, close: string, separator: string, parts: readonly string[]): string {
    const line = open + parts.join(separator) + close;
    // Items need a comma between them, also in lines of their own.
    const inLines = parts.join(separator === ", " ? ",\n" : "\n");
    return line.length <= MAX_LINE && !line.includes("\n")
        ? line
        : `${open.trim()}\n${indent(inLines)}\n${close.trim()}`;
}
