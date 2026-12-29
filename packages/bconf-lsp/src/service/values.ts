// What is known about the blocks and arrays of a document. Every key, variable and item keeps all of
// its writes with the time of each one, so that a container can be read as it was at any point in the
// document. A copy is only a reference to a container and a time.

import { BlockValue, FloatValue, typeOf, type Value as PlainValue } from "bconfjs";
import type {
    Existence,
    Found,
    Origin,
    PathPart,
    Place,
    Primitive,
    ReadValue,
    Result,
    StatementRef,
    StoredValue,
    VariableRecord,
    Write,
} from "./internal.ts";
import type { Kind, Location, Segment } from "./types.ts";

export const KINDS: readonly Kind[] = [
    "string",
    "int",
    "float",
    "boolean",
    "null",
    "array",
    "block",
];

/** How deeply the blocks and arrays in a result of `concretize` can be nested. */
const MAX_CONCRETE_DEPTH = 500;
/** How many keys and items can be copied and compared in one file. */
const MAX_WORK = 500_000;
/** Text is much faster to copy than keys. */
const CHARACTERS_PER_WORK = 100;

/**
 * Limits how much work the values of one file can cause, because references can make a small
 * document very large. What would take more is unknown.
 */
export class Budget {
    #left = MAX_WORK;

    /**
     * @param work How many keys or items it is about
     * @returns Whether it can still be done
     */
    take(work: number): boolean {
        this.#left -= work;
        return this.#left >= 0;
    }

    /** @returns Whether it can still be copied */
    takeText({ length }: string): boolean {
        return this.take(Math.floor(length / CHARACTERS_PER_WORK));
    }
}

/** A value that only an evaluation could tell. */
export class Unknown {
    /** What it can be. */
    kinds: readonly Kind[];

    constructor(kinds: readonly Kind[]) {
        this.kinds = kinds;
    }
}

export const ANYTHING = new Unknown(KINDS);

/** Thrown where a concrete value is needed and there is only an unknown one. */
export class NotKnownError extends Error {}

/** Everything that was written to one key, variable or item. */
export class Slot {
    /** In the order of their times. */
    writes: Write[] = [];
    variable: VariableRecord | undefined;
    /** Where its key was written first, also if it was copied since. */
    definition: Location | undefined;

    /** @returns The last write up to a time */
    at(time: number): Write | undefined {
        return lastUntil(this.writes, time);
    }
}

/** A block or array that the document builds. */
export class Container {
    kind: "block" | "array";
    /** Keys, or the indexes of items. */
    slots = new Map<string | number, Slot>();
    variables = new Map<string, Slot>();
    /** Statements that can have set any key or item. */
    unclear: Write[] = [];
    /** Has every key and item that is not in `slots`. */
    base: View | undefined;
    /** Has every variable that is not in `variables`. */
    variableBase: View | undefined;
    /** The statement that brought `base` here. */
    origin: Origin | undefined;
    /** Whether it can have more than what is in it. */
    isOpen = false;
    /** Items of an array, or `undefined` if that is not known. */
    length: number | undefined;

    constructor(kind: "block" | "array") {
        this.kind = kind;
    }

    /**
     * Creates what a copy or unknown value becomes once a part of it is changed.
     *
     * @param base `undefined` for an unknown value
     */
    static from(kind: "block" | "array", base: View | undefined): Container {
        const container = new Container(kind);
        container.base = base;
        container.variableBase = base?.isCopy ? undefined : base;
        container.isOpen = base === undefined;
        container.length = base?.container.length;
        return container;
    }

    slotOf(segment: Segment): Slot | undefined {
        return segment.type === "variable"
            ? this.variables.get(segment.name)
            : this.slots.get(segment.type === "index" ? segment.index : segment.name);
    }

    ensureSlot(segment: Segment): Slot {
        let slot = this.slotOf(segment);
        if (slot === undefined) {
            slot = new Slot();
            if (segment.type === "variable") {
                this.variables.set(segment.name, slot);
            } else {
                this.slots.set(segment.type === "index" ? segment.index : segment.name, slot);
            }
        }
        return slot;
    }
}

/** A container as it was at a time. */
export class View {
    container: Container;
    time: number;
    /** A copy does not have the variables that are declared in a block. */
    isCopy: boolean;

    constructor(container: Container, time: number, isCopy = false) {
        this.container = container;
        this.time = time;
        this.isCopy = isCopy;
    }

    get kind(): "block" | "array" {
        return this.container.kind;
    }
}

const MISSING: Found = { exists: "no", value: ANYTHING, slot: undefined };

/**
 * Reads a key, variable or item. The kind of the container has to be the one that the segment is
 * for.
 */
export function lookup(view: View, segment: Segment): Found {
    const target = normalizeIndex(view, segment);
    if (target === undefined) {
        return isComplete(view) ? MISSING : { ...MISSING, exists: "maybe" };
    }

    let isUnclear = false;
    let current: View | undefined = view;
    let { isCopy } = view;
    while (current !== undefined) {
        const { container, time }: View = current;
        isCopy ||= current.isCopy;
        if (target.type === "variable" && isCopy) {
            return MISSING;
        }

        const slot = container.slotOf(target);
        const write = slot?.at(time);
        isUnclear ||=
            target.type !== "variable" &&
            (lastUntil(container.unclear, time)?.time ?? -1) > (write?.time ?? -1);
        if (write !== undefined) {
            const value = isUnclear ? ANYTHING : readStored(write.value, time, isCopy);
            return { exists: write.exists, value, slot };
        }

        const base: View | undefined =
            target.type === "variable" ? container.variableBase : container.base;
        if (base === undefined && (container.isOpen || isUnclear)) {
            return { ...MISSING, exists: "maybe" };
        }
        current = base;
    }
    return MISSING;
}

/**
 * @returns The segment with a positive index, or `undefined` if no item can be there or its
 *   position is not known
 */
export function normalizeIndex(
    { container: { length } }: View,
    segment: Segment,
): Segment | undefined {
    if (segment.type !== "index") {
        return segment;
    }
    const { index } = segment;
    if (length === undefined) {
        return index < 0 ? undefined : segment;
    }
    const position = index < 0 ? length + index : index;
    return position >= 0 && position < length ? { type: "index", index: position } : undefined;
}

/** @returns Whether something of this kind can have the segment */
export function fits(segment: Segment, view: View): boolean {
    return (segment.type === "index") === (view.kind === "array");
}

export function readStored(value: StoredValue, time: number, isCopy: boolean): ReadValue {
    if (value instanceof Container) {
        return new View(value, time, isCopy);
    }
    return value instanceof View && isCopy ? asCopy(value) : value;
}

/** @returns The value as an assignment of it to something else has it */
export function asCopy<T extends StoredValue>(value: T): T | View {
    return value instanceof View && !value.isCopy
        ? new View(value.container, value.time, true)
        : value;
}

/** @returns Whether every key or item of it is known, but not always the value of each one */
export function isComplete(view: View): boolean {
    let current: View | undefined = view;
    while (current !== undefined) {
        const { container, time }: View = current;
        if (container.isOpen || lastUntil(container.unclear, time) !== undefined) {
            return false;
        }
        current = container.base;
    }
    return true;
}

/** Lists the keys of a block in the order in which they were added, or its variables. */
export function namesIn(view: View, type: "key" | "variable"): string[] {
    const isVariable = type === "variable";
    const names: string[][] = [];
    let current: View | undefined = view;
    while (current !== undefined) {
        const { container, time, isCopy }: View = current;
        if (isVariable && isCopy) {
            break;
        }
        const own: string[] = [];
        for (const [name, slot] of isVariable ? container.variables : container.slots) {
            if (slot.at(time) !== undefined) {
                own.push(String(name));
            }
        }
        names.push(own);
        current = isVariable ? container.variableBase : container.base;
    }
    return [...new Set(names.toReversed().flat())];
}

/**
 * @param items Ordered by time
 * @returns The last item up to a time
 */
function lastUntil<T extends { time: number }>(items: readonly T[], time: number): T | undefined {
    return items[countUntil(items, time) - 1];
}

/**
 * @param items Ordered by time
 * @returns How many items there are up to a time
 */
export function countUntil(items: readonly { time: number }[], time: number): number {
    // Nearly every read is of the latest state.
    if ((items.at(-1)?.time ?? -1) <= time) {
        return items.length;
    }
    let low = 0;
    let high = items.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if ((items[middle] as { time: number }).time <= time) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/** @returns What the value can be */
export function kindsOf(value: StoredValue): readonly Kind[] {
    if (value instanceof Unknown) {
        return value.kinds;
    }
    return [value instanceof Container || value instanceof View ? value.kind : typeOf(value)];
}

/** @returns Whether the value can be one of the kinds */
export function canBe(value: StoredValue, kinds: readonly Kind[]): boolean {
    return kindsOf(value).some((kind) => kinds.includes(kind));
}

/**
 * @param results At least one
 * @returns What is known if the value is one of them, but not which one
 */
export function join(results: readonly Result[]): Result {
    const [first, ...rest] = results;
    if (first === undefined || rest.length === 0) {
        return first ?? { value: ANYTHING };
    }
    if (results.every(({ value }) => isPrimitive(value) && isSame(value, first.value))) {
        return { value: first.value };
    }
    const kinds = new Set(results.flatMap(({ value }) => kindsOf(value)));
    return { value: new Unknown(KINDS.filter((kind) => kinds.has(kind))) };
}

function isSame(left: StoredValue, right: StoredValue): boolean {
    return left instanceof FloatValue && right instanceof FloatValue
        ? left.value === right.value
        : left === right;
}

export function isPrimitive(value: StoredValue): value is Primitive {
    return !(value instanceof Unknown || value instanceof Container || value instanceof View);
}

/**
 * Converts a value to one that `bconfjs` functions take.
 *
 * @param time When to read a container that is not a view yet
 * @throws {NotKnownError} If any part of it is unknown
 */
export function concretize(value: StoredValue, time: number, budget: Budget): PlainValue {
    const convert = (part: StoredValue, depth: number): PlainValue => {
        if (part instanceof Unknown || depth > MAX_CONCRETE_DEPTH || !budget.take(1)) {
            throw new NotKnownError();
        }
        if (part instanceof Container) {
            return convert(new View(part, time), depth);
        }
        if (!(part instanceof View)) {
            return part;
        }
        if (!isComplete(part)) {
            throw new NotKnownError();
        }

        const read = (segment: Segment): PlainValue => {
            const { exists, value: found } = lookup(part, segment);
            if (exists !== "yes") {
                throw new NotKnownError();
            }
            return convert(found, depth + 1);
        };
        if (part.kind === "array") {
            return Array.from({ length: part.container.length ?? 0 }, (_, index) =>
                read({ type: "index", index }),
            );
        }
        const variables = namesIn(part, "variable");
        return new BlockValue(
            namesIn(part, "key").map((name) => [name, read({ type: "key", name })]),
            variables.length === 0
                ? null
                : new Map(variables.map((name) => [name, read({ type: "variable", name })])),
        );
    };

    return convert(value, 0);
}

/** @returns Whether both are the case */
export function both(left: Existence, right: Existence): Existence {
    if (left === "no" || right === "no") {
        return "no";
    }
    return left === "yes" && right === "yes" ? "yes" : "maybe";
}

export function createArray(
    items: readonly Result[],
    statement: StatementRef,
    time: number,
): Container {
    const array = new Container("array");
    array.length = items.length;
    for (const [index, assigned] of items.entries()) {
        array.ensureSlot({ type: "index", index }).writes.push({
            time,
            statement,
            type: "whole",
            status: "used",
            assigned,
            value: assigned.value,
            exists: "yes",
        });
    }
    return array;
}

/** @returns The segments before the first one that is not known */
export function knownSegments(parts: readonly PathPart[]): Segment[] {
    const segments = [];
    for (const { segment } of parts) {
        if (segment === undefined) {
            break;
        }
        segments.push(segment);
    }
    return segments;
}

export function extendPlace({ view, path }: Place, segment: Segment): Place {
    return { view, path: [...path, segment] };
}
