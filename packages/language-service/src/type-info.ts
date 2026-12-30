// What a type says, read from its data. A type is a block of plain data, as in the spec, so that
// `bconfjs` can check values with it. What is not known about one is left out of its data, which then
// matches everything that the type does, and maybe more.

import { BlockValue, FloatValue, fromPlain, typeOf, type Value as BconfValue } from "bconfjs";
import { findKeyTypes, findMismatches } from "bconfjs/tooling";
import { writeKeyPath } from "./syntax.ts";
import type { BuiltinType, Kind, Segment, TypeInfo, TypeKey, TypeKind } from "./types.ts";

export const KINDS: readonly Kind[] = [
    "string",
    "int",
    "float",
    "boolean",
    "null",
    "array",
    "block",
];

type Primitive = Exclude<BconfValue, BlockValue | BconfValue[]>;

/** The types that match one kind of value each, and `number`. */
const KINDS_OF: Partial<Record<TypeKind, readonly Kind[]>> = {
    string: ["string"],
    number: ["int", "float"],
    int: ["int"],
    float: ["float"],
    boolean: ["boolean"],
    array: ["array"],
    block: ["block"],
    type: ["block"],
    self: ["block"],
    word: [],
    void: [],
};

/** @returns The kinds of the values that are equal to one, because `2` and `2.0` are equal */
function kindsLike(value: BconfValue): readonly Kind[] {
    const number = value instanceof FloatValue ? value.value : value;
    return typeof number === "bigint" || Number.isInteger(number)
        ? ["int", "float"]
        : [typeOf(value)];
}

// --- The built-in types

type Plain = Record<string, unknown>;

function option(type: Plain, desc: string): Plain {
    return { ...type, desc };
}

function anyOf(...types: Plain[]): Plain {
    return { kind: "union", types };
}

const NULL = { kind: "literal", value: null };
const LENGTH = anyOf({ kind: "int", min: 0 }, NULL);
const LIMIT = anyOf({ kind: "number" }, NULL);

/** The details that every type has. */
const COMMON: Record<string, Plain> = {
    desc: option(anyOf({ kind: "string" }, NULL), "A description for people."),
    default: option({ kind: "any" }, "The value that the application uses if there is none."),
    examples: option({ kind: "array" }, "Example values."),
    deprecated: option(
        { kind: "boolean" },
        "Whether values of this type should no longer be used. They still match.",
    ),
};

function listOf(kind: TypeKind): Plain {
    return option(
        anyOf({ kind: "array", contents: { kind } }, NULL),
        "The allowed values, or `null` if there is no list of them.",
    );
}

function lengthOf(items: string): Record<string, Plain> {
    return {
        min: option(LENGTH, `The lowest number of ${items}.`),
        max: option(LENGTH, `The highest number of ${items}.`),
    };
}

function numbers(kind: TypeKind): Record<string, Plain> {
    return {
        min: option(LIMIT, "The lowest value."),
        max: option(LIMIT, "The highest value."),
        values: listOf(kind),
    };
}

/** @returns A type for a block that can only have these keys, all of which are optional */
function optionsType(keys: Record<string, Plain>): BlockValue {
    return createType({ kind: "block", keys, optional: Object.keys(keys), strict: true });
}

const builtin = (
    description: string,
    details: Record<string, Plain> = {},
    hasContents = false,
): BuiltinType => ({
    description,
    details: new TypeData(optionsType({ ...details, ...COMMON }), true),
    hasContents,
});

/** What can be in the data of a type other than its kind and details. */
export const STRUCTURE: Partial<Record<TypeKind, readonly string[]>> = {
    array: ["items", "contents"],
    block: ["keys", "optional", "patterns", "contents"],
    literal: ["value"],
    union: ["types"],
};

// --- Reading types

/** Turns valid data into a type that `bconfjs` does not have to check again. */
export function createType(data: BlockValue | Plain): BlockValue {
    const type = data instanceof BlockValue ? data : (fromPlain(data) as BlockValue);
    const [created] = findKeyTypes(
        new BlockValue([
            ["kind", "block"],
            ["contents", type],
        ]),
        "",
    );
    return created as BlockValue;
}

export const ANY = createType({ kind: "any" });
const VALID_TYPE = createType({ kind: "type" });

/** @returns What is wrong with the data of a type, in the words of `bconfjs` */
export function findInvalid(
    data: BconfValue,
): ReturnType<typeof findMismatches>[number] | undefined {
    return findMismatches(data, VALID_TYPE)[0];
}

export function kindOf(type: BlockValue): TypeKind {
    return type.get("kind") as TypeKind;
}

function listIn(type: BlockValue, entry: string): readonly BlockValue[] {
    return (type.get(entry) ?? []) as BlockValue[];
}

/** What is known about a type. It only reads what somebody asks for. */
export class TypeData implements TypeInfo {
    readonly data: BlockValue;
    readonly isComplete: boolean;
    /** The block type around it, which is what `self` stands for. */
    #self: TypeData | undefined;

    constructor(data: BlockValue, isComplete: boolean, self?: TypeData) {
        this.data = data;
        this.isComplete = isComplete;
        this.#self = self;
    }

    #inner(data: BlockValue): TypeData {
        const self = this.kind === "block" ? this : this.#self;
        return kindOf(data) === "self" && self !== undefined
            ? self
            : new TypeData(data, this.isComplete, self);
    }

    get kind(): TypeKind {
        return kindOf(this.data);
    }

    get kinds(): readonly Kind[] {
        const { kind, data } = this;
        const possible =
            kind === "union"
                ? this.branches.flatMap(({ kinds }) => kinds)
                : (KINDS_OF[kind] ?? KINDS);
        const values = kind === "literal" ? [data.get("value") ?? null] : data.get("values");
        const found = Array.isArray(values) ? values.flatMap(kindsLike) : KINDS;
        return KINDS.filter((name) => possible.includes(name) && found.includes(name));
    }

    get description(): string | undefined {
        return (this.data.get("desc") as string | null | undefined) ?? undefined;
    }

    get isDeprecated(): boolean {
        return this.data.get("deprecated") === true;
    }

    get default(): BconfValue | undefined {
        return this.data.get("default");
    }

    get values(): readonly Primitive[] | undefined {
        const { kind, data } = this;
        if (kind === "literal") {
            return [(data.get("value") ?? null) as Primitive];
        }
        if (kind === "union") {
            const lists = this.branches.map(({ values }) => values);
            return lists.every((list) => list !== undefined) ? lists.flat() : undefined;
        }
        return kind === "boolean" && !data.has("values")
            ? [true, false]
            : ((data.get("values") as Primitive[] | null | undefined) ?? undefined);
    }

    get branches(): readonly TypeData[] {
        return listIn(this.data, "types").map((type) => this.#inner(type));
    }

    get keys(): readonly TypeKey[] {
        const keys = (this.data.get("keys") ?? new Map()) as Map<string, BlockValue>;
        const optional = new Set(this.data.get("optional") as string[] | undefined);
        return Array.from(keys, ([name, type]) => ({
            name,
            isOptional: optional.has(name),
            type: this.#inner(type),
        }));
    }

    typesOf(key: string): TypeData[] {
        return this.kind === "block"
            ? findKeyTypes(this.data, key).map((type) => this.#inner(type))
            : [];
    }

    itemType(index: number): TypeData | undefined {
        if (this.kind !== "array") {
            return undefined;
        }
        const type = index < 0 ? undefined : listIn(this.data, "items")[index];
        const contents = this.data.get("contents") as BlockValue | null | undefined;
        const found = type ?? (contents === undefined ? ANY : contents);
        return found === null ? undefined : this.#inner(found);
    }

    toString(): string {
        return new TypeWriter().write(this.data, 0);
    }
}

/** The types without a value of their own, by name. */
export const BUILTIN_TYPES: ReadonlyMap<string, BuiltinType> = new Map(
    Object.entries({
        any: builtin("Any value.", { values: listOf("any") }),
        string: builtin("A string.", { ...lengthOf("characters"), values: listOf("string") }),
        number: builtin("An integer or a float.", numbers("number")),
        int: builtin("An integer, and never a float such as `1.0`.", numbers("int")),
        float: builtin("A float, and never an integer such as `1`.", numbers("float")),
        boolean: builtin("`true` or `false`.", { values: listOf("boolean") }),
        array: builtin(
            "An array. Its contents are the type of every item, as in `array :: string`.",
            {
                ...lengthOf("items"),
                unique: option({ kind: "boolean" }, "Whether no two items can be equal."),
            },
            true,
        ),
        block: builtin(
            "A block. Its contents are the type of every key that is not listed, as in `block :: string`.",
            {
                ...lengthOf("keys"),
                strict: option(
                    { kind: "boolean" },
                    "Whether keys that the type does not describe are rejected.",
                ),
            },
            true,
        ),
        type: builtin("A type, such as the result of `@type`."),
        self: builtin("The same as the block type that it is in."),
        word: builtin("An argument of a declared directive that is written as a word."),
        void: builtin("Nothing. It is what a directive without a result returns."),
    }),
);

const COMMON_DETAILS = new TypeData(optionsType(COMMON), true);

/** @returns A type for the details that a kind of type can have */
export function detailsOf(kind: TypeKind): TypeInfo {
    return BUILTIN_TYPES.get(kind)?.details ?? COMMON_DETAILS;
}

const PARAMETER = {
    kind: "block",
    strict: true,
    keys: {
        name: option(anyOf({ kind: "string" }, NULL), "The name of the parameter, for people."),
        type: option({ kind: "type" }, "The type of the argument. It is `any` by default."),
        optional: option({ kind: "boolean" }, "Whether the argument can be left out."),
    },
    optional: ["name", "optional", "type"],
};

const DECLARATION = {
    desc: COMMON["desc"] as Plain,
    deprecated: option({ kind: "boolean" }, "Whether it should no longer be used."),
    params: option({ kind: "array", contents: PARAMETER }, "The parameters, in order."),
    returns: option({ kind: "type" }, "The type of what it produces. It is `any` by default."),
};

/** The types of the details that `@declare` can have. */
export const DECLARATION_DETAILS: Record<"modifier" | "directive", TypeInfo> = {
    modifier: new TypeData(optionsType(DECLARATION), true),
    directive: new TypeData(
        optionsType({
            ...DECLARATION,
            discardable: option(
                { kind: "boolean" },
                "Whether its result can be dropped when it is used as a statement.",
            ),
        }),
        true,
    ),
};

/** Every way to write a version of bconf that `bconfjs` supports. */
export const SUPPORTED_VERSIONS: readonly string[] = ["0.7", "0.7.0", "0.7.1"];

/** The types of the blocks that other built-in directives take, by name without the `@`. */
export const DIRECTIVE_OPTIONS: ReadonlyMap<string, TypeInfo> = new Map([
    [
        "bconf",
        new TypeData(
            optionsType({
                version: option(
                    { kind: "string", values: SUPPORTED_VERSIONS },
                    "The version of bconf the file is written in.",
                ),
            }),
            true,
        ),
    ],
    [
        "import",
        new TypeData(
            optionsType({
                optional: option({ kind: "boolean" }, "Whether the file does not have to exist."),
            }),
            true,
        ),
    ],
]);

// --- Finding types

/** @returns The type, or the ones in it if it is a union */
export function alternatives(type: TypeInfo): readonly TypeInfo[] {
    return type.kind === "union" ? type.branches.flatMap(alternatives) : [type];
}

/** @returns What a key or item has to match, which is nothing if that is not known */
export function typesInside(type: TypeInfo, segment: Segment): readonly TypeInfo[] {
    if (segment.type === "variable") {
        return [];
    }
    const kind = segment.type === "index" ? "array" : "block";
    const candidates = alternatives(type).filter(({ kinds }) => kinds.includes(kind));
    const [only] = candidates;
    if (only === undefined || candidates.length > 1) {
        return [];
    }
    if (segment.type !== "index") {
        return only.typesOf(segment.name);
    }
    const item = only.itemType(segment.index);
    return item === undefined ? [] : [item];
}

// --- Writing types

/** How many keys, items or branches are written. */
const MAX_ENTRIES = 30;
const MAX_NESTING = 3;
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
        const isFull = depth > MAX_NESTING || this.#left < 0;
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
                if (isFull || depth === MAX_NESTING) {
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
                ? JSON.stringify(part).slice(1, -1).replaceAll("${", "\\${")
                : // Without `@type`, it would be the value and not a type.
                  `\${@type ${this.write(part, MAX_NESTING)}}`,
        );
        return `"${written.join("")}"`;
    }
}

/** Writes a type for people, such as `int | "auto"` for `(@type int | "auto")`. */
export function writeShortType(type: BlockValue): string {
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
              : `${name} = ${writeData(value, MAX_NESTING - 1)}`,
    );
    return details.length === 0 ? undefined : `{ ${details.join("; ")} }`;
}

/** Writes a value like bconf does, cut off if it is long. */
export function writeData(value: BconfValue, depth = 0): string {
    if (Array.isArray(value)) {
        return depth >= MAX_NESTING && value.length > 0
            ? "[ ... ]"
            : wrap(
                  "[",
                  "]",
                  ", ",
                  limit(value, (item) => writeData(item, depth + 1)),
              );
    }
    if (value instanceof BlockValue) {
        if (depth >= MAX_NESTING && value.size > 0) {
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
        return JSON.stringify(text).replaceAll("${", "\\${");
    }
    return value instanceof FloatValue ? value.toString() : String(value);
}

function limit<T>(items: readonly T[], write: (item: T) => string): string[] {
    const written = items.slice(0, MAX_ENTRIES).map(write);
    return items.length > MAX_ENTRIES ? [...written, "..."] : written;
}

function wrap(open: string, close: string, separator: string, parts: readonly string[]): string {
    const line = open + parts.join(separator) + close;
    // Items need a comma between them, also in lines of their own.
    const inLines = parts.join(separator === ", " ? ",\n" : "\n");
    return line.length <= MAX_LINE && !line.includes("\n")
        ? line
        : `${open.trim()}\n${indent(inLines)}\n${close.trim()}`;
}

function indent(text: string): string {
    return text.replaceAll(/^/gm, "    ");
}
