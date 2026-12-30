// Turns what is known about a value into plain data, which `bconfjs` can check, and into a type if it
// describes one.

import { BlockValue, FloatValue, type Value as BconfValue } from "bconfjs";
import type { Mismatch } from "bconfjs/tooling";
import {
    ANY,
    BUILTIN_TYPES,
    STRUCTURE,
    createType,
    detailsTypeOf,
    findInvalid,
    kindOf,
} from "./type-info.ts";
import type { TypeKind } from "./types.ts";
import {
    ANYTHING,
    ChoiceContainer,
    Unknown,
    View,
    isComplete,
    isPrimitive,
    lookup,
    namesIn,
    type Budget,
    type ReadValue,
    type StoredValue,
    type Type,
} from "./values.ts";

/** How deeply the data of a type or value is read, which keeps this from running out of stack. */
const MAX_DEPTH = 200;

const UNKNOWN_TYPE: Type = { data: ANY, isComplete: false };

// --- Values as data

/** Stands for a value that is not known in the data that `bconfjs` checks. */
class UnknownData extends BlockValue {}

/** A value as data that `bconfjs` can check, and what is not known about it. */
export class DataReader {
    #budget: Budget;
    #depth = 0;
    #partial = new Set<BconfValue>();
    /** The values that are not known, but of which something is, such as that they are one of a few. */
    unknown: { path: readonly (string | number)[]; value: Unknown | View }[] = [];
    /** The keys that may exist. */
    optional: { path: readonly (string | number)[]; block: View; name: string }[] = [];
    /** The blocks that have some of those, and no other key that is not known. */
    partial: { path: readonly (string | number)[]; block: View }[] = [];
    isComplete = true;

    constructor(budget: Budget) {
        this.#budget = budget;
    }

    /**
     * For the options of `findMismatches`, which asks it about every value and type that it
     * compares. Comparing too much ends as if the rest was unknown.
     */
    isUnknown = (value: BconfValue): boolean =>
        value instanceof UnknownData || !this.#budget.take(1);
    isPartial = (value: BconfValue): boolean => this.#partial.has(value);

    /** @param path Where it is in what is read */
    read(value: ReadValue, path: readonly (string | number)[] = []): BconfValue {
        if (isPrimitive(value)) {
            return value;
        }
        const canRead = this.#depth < MAX_DEPTH && this.#budget.take(1);
        const isChoice = value instanceof View && value.container instanceof ChoiceContainer;
        if (value instanceof Unknown || isChoice || !canRead) {
            this.isComplete = false;
            if (canRead && value !== ANYTHING) {
                this.unknown.push({ path, value });
            }
            return new UnknownData();
        }
        const { type } = value.container;
        if (type?.isComplete === true) {
            return type.data;
        }

        this.#depth += 1;
        const data =
            value.kind === "block" ? this.#readBlock(value, path) : this.#readArray(value, path);
        this.#depth -= 1;
        return data;
    }

    #readBlock(view: View, path: readonly (string | number)[]): BconfValue {
        const block = new BlockValue();
        const names = namesIn(view, "key");
        const hasAll =
            this.#budget.take(names.length) && isComplete(view) && !view.container.isBroken;
        let isWhole = hasAll;
        for (const name of names) {
            const { exists, value } = lookup(view, { type: "key", name });
            if (exists === "yes") {
                block.set(name, this.read(value, [...path, name]));
            } else {
                isWhole = false;
                this.optional.push({ path, block: view, name });
            }
        }
        if (hasAll && !isWhole) {
            this.partial.push({ path, block: view });
        }
        this.#finish(block, isWhole);
        return block;
    }

    #readArray(view: View, path: readonly (string | number)[]): BconfValue {
        const array: BconfValue[] = [];
        const { length = Infinity } = view.container;
        const isWhole = length !== Infinity && this.#budget.take(length);
        for (let index = 0; index < length; index += 1) {
            const { exists, value } = lookup(view, { type: "index", index });
            if (exists !== "yes") {
                break;
            }
            array.push(this.read(value, [...path, index]));
        }
        this.#finish(array, isWhole);
        return array;
    }

    #finish(data: BconfValue, isWhole: boolean): void {
        if (!isWhole) {
            this.isComplete = false;
            this.#partial.add(data);
        }
    }
}

/** @returns The data of a value, or `undefined` if a part of it is not known */
export function readKnown(value: ReadValue, budget: Budget): BconfValue | undefined {
    const reader = new DataReader(budget);
    const data = reader.read(value);
    return reader.isComplete ? data : undefined;
}

/**
 * Whether two values are the same in every part, whatever the order of their keys. An int is never
 * the same as a float.
 *
 * @param same What is already compared, because a type can have the same one in it many times
 */
export function isSame(
    left: BconfValue | undefined,
    right: BconfValue | undefined,
    same = new Map<BconfValue, BconfValue>(),
): boolean {
    if (left === right) {
        return true;
    }
    if (left instanceof FloatValue) {
        return right instanceof FloatValue && left.value === right.value;
    }
    if (left === undefined || right === undefined) {
        return false;
    }
    if (same.get(left) === right) {
        return true;
    }
    const isEqual = Array.isArray(left)
        ? Array.isArray(right) &&
          left.length === right.length &&
          left.every((item, index) => isSame(item, right[index], same))
        : left instanceof BlockValue &&
          right instanceof BlockValue &&
          left.size === right.size &&
          Array.from(left).every(([name, item]) => isSame(item, right.get(name), same));
    if (isEqual) {
        same.set(left, right);
    }
    return isEqual;
}

// --- Data as types

/** Data of a type that may not be valid, and whether all of it is known. */
type TypeDraft = { data: BconfValue; isComplete: boolean };

/** Matches every key, for a block type that can have more in it. */
const EVERY_KEY = new BlockValue([
    ["key", [createType({ kind: "string" })]],
    ["type", ANY],
]);

/**
 * Reads the entries of a type. The ones that are not known are left out, or replaced with something
 * that matches everything that they could.
 */
class TypeReader {
    #budget: Budget;
    #depth = 0;

    constructor(budget: Budget) {
        this.#budget = budget;
    }

    read(value: ReadValue): TypeDraft {
        if (value instanceof Unknown || this.#depth >= MAX_DEPTH) {
            return UNKNOWN_TYPE;
        }
        if (isPrimitive(value) || value.kind === "array") {
            // This is not a type, whatever is in the array.
            return { data: isPrimitive(value) ? value : [], isComplete: true };
        }
        const { type } = value.container;
        if (type !== undefined) {
            return type;
        }
        const kind = lookup(value, { type: "key", name: "kind" });
        const names = this.#budget.take(1) ? namesIn(value, "key") : [];
        if (
            kind.exists === "maybe" ||
            kind.value instanceof Unknown ||
            !this.#budget.take(names.length)
        ) {
            return kind.exists === "no"
                ? { data: new BlockValue(), isComplete: true }
                : UNKNOWN_TYPE;
        }

        this.#depth += 1;
        const draft = this.#readEntries(value, kind.value, names);
        this.#depth -= 1;
        return draft;
    }

    #readEntries(view: View, kind: ReadValue, names: readonly string[]): TypeDraft {
        const data = new BlockValue([["kind", isPrimitive(kind) ? kind : []]]);
        if (typeof kind !== "string" || !(kind in ENTRIES)) {
            return { data, isComplete: true };
        }
        const allowed = ENTRIES[kind as TypeKind];
        /** The entries that it has or may have, but which are not known. */
        const unclear = new Set<string>(isComplete(view) ? [] : allowed);
        let isKnown = isComplete(view);
        for (const name of names) {
            const { exists, value } = lookup(view, { type: "key", name });
            if (exists !== "yes") {
                unclear.add(name);
                isKnown = false;
            } else if (name !== "kind") {
                const entry = allowed.has(name) ? this.#readEntry(name, value) : NOTHING;
                isKnown &&= entry.isComplete;
                if (entry.data === undefined) {
                    unclear.add(name);
                } else {
                    unclear.delete(name);
                    data.set(name, entry.data);
                }
                if (entry.isOpen) {
                    unclear.add(name);
                }
            }
        }
        if (unclear.has("value") || unclear.has("types")) {
            return UNKNOWN_TYPE;
        }
        if (unclear.has("items")) {
            data.delete("items");
            data.delete("contents");
        }
        if (kind === "block") {
            loosen(data, unclear);
        }
        return { data, isComplete: isKnown };
    }

    #readEntry(name: string, value: ReadValue): EntryDraft {
        switch (name) {
            case "items":
            case "types":
                return this.#readList(value, (item) => this.read(item));
            case "contents":
                return value === null ? NOTHING : this.read(value);
            case "keys":
                return this.#readKeys(value);
            case "patterns":
                return this.#readList(value, (item) => this.#readPattern(item));
            default: {
                const data = readKnown(value, this.#budget);
                return { data, isComplete: data !== undefined };
            }
        }
    }

    /** Reads an array whose items are only useful if all of them are there. */
    #readList(value: ReadValue, read: (item: ReadValue) => EntryDraft): EntryDraft {
        if (value instanceof Unknown) {
            return UNREADABLE;
        }
        if (!(value instanceof View && value.kind === "array")) {
            return { data: isPrimitive(value) ? value : new BlockValue(), isComplete: true };
        }
        const { length } = value.container;
        if (length === undefined || !this.#budget.take(length)) {
            return UNREADABLE;
        }
        const items: BconfValue[] = [];
        let isKnown = true;
        let isOpen = false;
        for (let index = 0; index < length; index += 1) {
            const item = read(lookup(value, { type: "index", index }).value);
            isKnown &&= item.isComplete;
            if (item.data === undefined) {
                isOpen = true;
            } else {
                items.push(item.data);
            }
        }
        return { data: items, isComplete: isKnown, isOpen };
    }

    #readKeys(value: ReadValue): EntryDraft {
        if (value instanceof Unknown) {
            return UNREADABLE;
        }
        if (!(value instanceof View && value.kind === "block")) {
            return { data: isPrimitive(value) ? value : [], isComplete: true };
        }
        const keys = new BlockValue();
        const names = namesIn(value, "key");
        let isOpen = !isComplete(value) || !this.#budget.take(names.length);
        let isKnown = !isOpen;
        for (const name of names) {
            const { exists, value: item } = lookup(value, { type: "key", name });
            if (exists === "yes") {
                const type = this.read(item);
                isKnown &&= type.isComplete;
                keys.set(name, type.data);
            } else {
                isOpen = true;
                isKnown = false;
            }
        }
        return { data: keys, isComplete: isKnown, isOpen };
    }

    #readPattern(value: ReadValue): EntryDraft {
        if (value instanceof Unknown || (value instanceof View && !isComplete(value))) {
            return UNREADABLE;
        }
        if (isPrimitive(value) || value.kind === "array") {
            return { data: isPrimitive(value) ? value : [], isComplete: true };
        }
        const pattern = new BlockValue();
        let isKnown = true;
        for (const name of namesIn(value, "key")) {
            const { exists, value: item } = lookup(value, { type: "key", name });
            if (exists !== "yes") {
                return UNREADABLE;
            }
            const entry =
                name === "type"
                    ? this.read(item)
                    : name === "key"
                      ? this.#readList(item, (part) =>
                            isPrimitive(part) ? { data: part, isComplete: true } : this.read(part),
                        )
                      : NOTHING;
            // A key that is not known could match any other one.
            if (entry.data === undefined || (name === "key" && !entry.isComplete)) {
                return UNREADABLE;
            }
            isKnown &&= entry.isComplete;
            pattern.set(name, entry.data);
        }
        return { data: pattern, isComplete: isKnown };
    }
}

/** `data` is missing if nothing is known. `isOpen` is whether it may have more in it. */
type EntryDraft = { data: BconfValue | undefined; isComplete: boolean; isOpen?: boolean };

const NOTHING: EntryDraft = { data: null, isComplete: true };
const UNREADABLE: EntryDraft = { data: undefined, isComplete: false };

/** Every entry that each kind of type can have. */
const ENTRIES = Object.fromEntries(
    [...BUILTIN_TYPES.keys(), "literal", "union"].map((kind) => [
        kind,
        new Set([
            "kind",
            ...(STRUCTURE[kind as TypeKind] ?? []),
            ...detailsTypeOf(kind as TypeKind).keys.map(({ name }) => name),
        ]),
    ]),
) as unknown as Record<TypeKind, ReadonlySet<string>>;

/**
 * Makes a block type match everything that it could if it was known.
 *
 * @param unclear The entries that may be different, or have more in them
 */
function loosen(data: BlockValue, unclear: ReadonlySet<string>): void {
    const keys = data.get("keys");
    const patterns = data.get("patterns");
    if (unclear.has("keys")) {
        // A key that matches a pattern could also be one that is listed.
        data.set("patterns", [EVERY_KEY]);
    } else if (unclear.has("patterns")) {
        const known = Array.isArray(patterns) ? patterns : [];
        data.set("patterns", [
            ...known.filter((p) => !isSame((p as BlockValue).get("key"), EVERY_KEY.get("key"))),
            EVERY_KEY,
        ]);
    }
    if (unclear.has("contents")) {
        data.set("contents", ANY);
    }
    if (keys instanceof BlockValue && (unclear.has("optional") || unclear.has("keys"))) {
        const optional = data.get("optional");
        data.set(
            "optional",
            unclear.has("optional") || !Array.isArray(optional)
                ? [...keys.keys()]
                : optional.filter((name) => typeof name === "string" && keys.has(name)),
        );
    } else if (unclear.has("keys")) {
        data.delete("optional");
    }
}

/** How many types a union or array can have in it, because a few lines can write any number of them. */
const MAX_SIZE = 10_000;
const SIZES = new WeakMap<BlockValue, number>();

/** @returns How many types there are in a union or array, in which the same one can be many times */
function sizeOf(type: BlockValue): number {
    let size = SIZES.get(type);
    if (size === undefined) {
        const contents = type.get("contents");
        const inner = [
            ...((type.get("types") ?? type.get("items") ?? []) as BlockValue[]),
            ...(contents instanceof BlockValue && kindOf(type) === "array" ? [contents] : []),
        ];
        size = inner.reduce((sum, other) => sum + sizeOf(other), 1);
        SIZES.set(type, size);
    }
    return size;
}

/** What is wrong with a type, and the data of all of it. */
export type InvalidType = Mismatch & { data: BconfValue };

/** Reads the type that a block describes, or finds what is wrong with it. */
export function toType(value: ReadValue, budget: Budget): Type | InvalidType {
    const { data, isComplete: isKnown } = new TypeReader(budget).read(value);
    try {
        const type = createType(data as BlockValue);
        return sizeOf(type) > MAX_SIZE ? UNKNOWN_TYPE : { data: type, isComplete: isKnown };
    } catch (error) {
        const mismatch = findInvalid(data);
        if (mismatch === undefined) {
            throw error;
        }
        return { ...mismatch, data };
    }
}

export function isKind(kind: string): boolean {
    return Object.hasOwn(ENTRIES, kind);
}

/** @returns Whether a kind of type can have an entry with a name */
export function hasEntry(kind: unknown, name: string): boolean {
    return typeof kind !== "string" || !(kind in ENTRIES) || ENTRIES[kind as TypeKind].has(name);
}

/** @returns Whether an entry of a type means the same as if it was left out */
export function isDefault(kind: string, name: string, data: BconfValue): boolean {
    switch (name) {
        case "kind":
        case "value":
        case "types":
        case "default":
            return false;
        case "contents":
            return kind === "array" ? isSame(data, ANY) : data === null;
        case "values":
            return data === null;
        default:
            return (
                data === null ||
                data === false ||
                (Array.isArray(data) && data.length === 0) ||
                (data instanceof BlockValue && data.size === 0)
            );
    }
}

/** @returns What a value that is certainly a type describes */
export function typeOfType(value: StoredValue): Type {
    return value instanceof Unknown || isPrimitive(value)
        ? UNKNOWN_TYPE
        : ((value instanceof View ? value.container : value).type ?? UNKNOWN_TYPE);
}

/** @returns Whether a type has a `self` with no block type around it */
export function hasOpenSelf(type: BlockValue): boolean {
    const contents = type.get("contents");
    switch (kindOf(type)) {
        case "self":
            return true;
        case "union":
            return (type.get("types") as BlockValue[]).some(hasOpenSelf);
        case "array":
            return (
                ((type.get("items") ?? []) as BlockValue[]).some(hasOpenSelf) ||
                (contents instanceof BlockValue && hasOpenSelf(contents))
            );
        default:
            return false;
    }
}
