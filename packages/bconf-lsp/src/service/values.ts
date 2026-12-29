// What is known about the blocks and arrays of a document. Every key, variable and item keeps all of
// its writes with the time of each one, so that a container can be read as it was at any point in the
// document. A copy is only a reference to a container and a time.

import { BlockValue, FloatValue, typeOf, type Value as BconfValue } from "bconfjs";
import type { KeyComponent, Statement } from "bconfjs/tooling";
import type { Module, VariableRecord } from "./state.ts";
import { KINDS, typesInside } from "./type-info.ts";
import type { Existence, Kind, Location, Segment, TraceStep, TypeInfo } from "./types.ts";

// --- Values

export type Primitive = string | number | bigint | boolean | null | FloatValue;

/** What can be stored in a slot. A `Container` is only in one slot, and a `View` is a copy. */
export type StoredValue = Primitive | Unknown | Container | View;

/** What reading gives. */
export type ReadValue = Primitive | Unknown | View;

/** The value of an expression. */
export type Result = {
    value: StoredValue;
    /** Set if the value was read from somewhere else. */
    place?: Place | undefined;
};

/** Where a value was read from. */
export type Place = { view: View; path: readonly Segment[] };

/** A segment of a path, or `undefined` if its name is not known. */
export type PathPart = { segment: Segment | undefined; node: KeyComponent };

/** A value of each kind. */
export const KIND_SAMPLES: Record<Kind, BconfValue> = {
    string: "",
    int: 0,
    float: new FloatValue(0),
    boolean: true,
    null: null,
    array: [],
    block: new BlockValue(),
};

export const PRIMITIVES: readonly Kind[] = ["string", "int", "float", "boolean", "null"];

/** A value that only an evaluation could tell. */
export class Unknown {
    /** What it can be. */
    kinds: readonly Kind[];
    /** Every type that it matches, as far as a declaration says so. */
    types: readonly TypeInfo[];
    /** Blocks and arrays that it can be. There can be others. */
    candidates: readonly (Container | View)[];

    constructor(
        kinds: readonly Kind[],
        types: readonly TypeInfo[] = [],
        candidates: readonly (Container | View)[] = [],
    ) {
        this.kinds = kinds;
        this.types = types;
        this.candidates = candidates;
    }

    /** @returns What is known about a value that matches the types */
    static of(types: readonly TypeInfo[]): Unknown {
        const kinds = KINDS.filter((kind) => types.every((type) => type.kinds.includes(kind)));
        return types.length === 0 || kinds.length === 0 ? ANYTHING : new Unknown(kinds, types);
    }

    /** @returns What is known about a key or item of it, if it has that */
    get(segment: Segment): Unknown {
        return this.types.length === 0
            ? ANYTHING
            : Unknown.of(this.types.flatMap((type) => typesInside(type, segment)));
    }
}

export const ANYTHING = new Unknown(KINDS);

export function isPrimitive(value: StoredValue): value is Primitive {
    return !(value instanceof Unknown || value instanceof Container || value instanceof View);
}

/** @returns What the value can be */
export function kindsOf(value: StoredValue): readonly Kind[] {
    return value instanceof Unknown ? value.kinds : [kindOf(value)];
}

function kindOf(value: Exclude<StoredValue, Unknown>): Kind {
    return value instanceof Container || value instanceof View ? value.kind : typeOf(value);
}

/** Whether a declaration says what a value is. The function can still return something else. */
export function isDeclared(value: StoredValue): boolean {
    return value instanceof Unknown && value.types.length > 0;
}

/** @returns Whether the value can be one of the kinds, whatever a declaration says */
export function canBe(value: StoredValue, kinds: readonly Kind[]): boolean {
    return isDeclared(value) || shouldBe(value, kinds);
}

/** @returns Whether the value can be one of the kinds if every declaration is right */
export function shouldBe(value: StoredValue, kinds: readonly Kind[]): boolean {
    return value instanceof Unknown
        ? value.kinds.some((kind) => kinds.includes(kind))
        : kinds.includes(kindOf(value));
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
    if (results.some(({ value }) => isDeclared(value))) {
        return { value: ANYTHING };
    }
    const kinds = new Set(results.flatMap(({ value }) => kindsOf(value)));
    return {
        value: new Unknown(
            KINDS.filter((kind) => kinds.has(kind)),
            [],
            findCandidates(results),
        ),
    };
}

/** How many blocks and arrays an unknown value keeps. */
const MAX_CANDIDATES = 100;

function findCandidates(results: readonly Result[]): (Container | View)[] {
    const candidates: (Container | View)[] = [];
    for (const { value } of results) {
        const added =
            value instanceof Unknown ? value.candidates : isPrimitive(value) ? [] : [value];
        for (const candidate of added) {
            if (candidates.length === MAX_CANDIDATES) {
                return candidates;
            }
            if (!candidates.some((other) => isSameContainer(other, candidate))) {
                candidates.push(candidate);
            }
        }
    }
    return candidates;
}

function isSameContainer(left: Container | View, right: Container | View): boolean {
    return (
        left === right ||
        (left instanceof View &&
            right instanceof View &&
            left.container === right.container &&
            left.time === right.time)
    );
}

function isSame(left: StoredValue, right: StoredValue): boolean {
    return left instanceof FloatValue && right instanceof FloatValue
        ? left.value === right.value
        : left === right;
}

/** @returns Whether both are the case */
export function both(left: Existence, right: Existence): Existence {
    if (left === "no" || right === "no") {
        return "no";
    }
    return left === "yes" && right === "yes" ? "yes" : "maybe";
}

/** What a value describes if it is a type. */
export type Type = {
    /** Matches everything that the type does, and maybe more if `isComplete` is not set. */
    data: BlockValue;
    /** Whether all of it is known. */
    isComplete: boolean;
};

// --- Containers

/** A statement, which is the same object every time so that it can be compared. */
export type StatementRef = { module: Module; node: Statement };

/** When a statement brought a value somewhere. */
export type Origin = { statement: StatementRef; time: number };

/** What a statement did to one key, variable or item. */
export type Write = {
    /** Position in the evaluation of the file. */
    time: number;
    statement: StatementRef;
    /** `inside` if it only changed a part of the value. */
    type: "whole" | "inside";
    status: Exclude<TraceStep["status"], "replaced">;
    /** What it assigned. Also set if the assignment was skipped. */
    assigned: Result | undefined;
    /** Whether a trace goes from `assigned` to here without mentioning the statement. */
    isDirect: boolean;

    // What the slot has after it.
    value: StoredValue;
    exists: "yes" | "maybe";
};

/** Everything that was written to one key, variable or item. */
export class Slot {
    /** In the order of their times. */
    writes: Write[];
    variable: VariableRecord | undefined;
    /** Where its key was written first, also if it was copied since. */
    definition: Location | undefined;

    constructor(write: Write) {
        // Most have only one, and an array that grows reserves space for many more.
        this.writes = [write];
    }
}

/** Shared by the containers without variables, which are most of them. */
const NO_VARIABLES: ReadonlyMap<string, Slot> = new Map();

/** A block or array that the document builds. */
export class Container {
    kind: "block" | "array";
    /** Keys, or the indexes of items. */
    slots = new Map<string | number, Slot>();
    variables = NO_VARIABLES;
    /** Statements that can have set any key or item. */
    unclear: Write[] = [];
    /** Has every key and item that is not in `slots`. */
    base: View | undefined;
    /** The unknown value that it was before a part of it was set. */
    unknownBase: Unknown | undefined;
    /** Has every variable that is not in `variables`. */
    variableBase: View | undefined;
    /** The statement that brought `base` here. */
    origin: Origin | undefined;
    /** Whether it can have more than what is in it. */
    isOpen = false;
    /** Whether a statement in it could not be parsed, which can be one that adds a key. */
    isBroken = false;
    /** Items of an array, or `undefined` if that is not known. */
    length: number | undefined;
    /** Set if it is a type that `@type` made, which never changes. A change makes a copy of it. */
    type: Type | undefined;

    constructor(kind: "block" | "array") {
        this.kind = kind;
    }

    /**
     * Creates what a copy or unknown value becomes once a part of it is changed.
     *
     * @param value What it was, which is unknown if it is something else
     */
    static from(kind: "block" | "array", value?: StoredValue): Container {
        const container = new Container(kind);
        const base = value instanceof View && value.kind === kind ? value : undefined;
        container.base = base;
        container.unknownBase = value instanceof Unknown ? value : undefined;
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

    /** Adds a write to a key, variable or item, which may be new. */
    write(segment: Segment, write: Write): Slot {
        const known = this.slotOf(segment);
        if (known !== undefined) {
            known.writes.push(write);
            return known;
        }
        const slot = new Slot(write);
        if (segment.type === "variable") {
            if (this.variables === NO_VARIABLES) {
                this.variables = new Map();
            }
            (this.variables as Map<string, Slot>).set(segment.name, slot);
        } else {
            this.slots.set(segment.type === "index" ? segment.index : segment.name, slot);
        }
        return slot;
    }
}

export function createArray(
    items: readonly Result[],
    statement: StatementRef,
    time: number,
): Container {
    const array = new Container("array");
    array.length = items.length;
    for (const [index, assigned] of items.entries()) {
        const slot = new Slot({
            time,
            statement,
            type: "whole",
            status: "used",
            assigned,
            isDirect: false,
            value: assigned.value,
            exists: "yes",
        });
        array.slots.set(index, slot);
    }
    return array;
}

// --- Reading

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

/** `write` is the last one that is part of what was read. */
export type Found = {
    exists: Existence;
    value: ReadValue;
    slot: Slot | undefined;
    write: Write | undefined;
};

const MISSING: Found = { exists: "no", value: ANYTHING, slot: undefined, write: undefined };
const UNCERTAIN: Found = { ...MISSING, exists: "maybe" };

/**
 * Reads a key, variable or item. The kind of the container has to be the one that the segment is
 * for.
 */
export function lookup(view: View, segment: Segment): Found {
    const target = normalizeIndex(view, segment);
    if (target === undefined) {
        return isComplete(view) ? MISSING : UNCERTAIN;
    }

    const isVariable = target.type === "variable";
    let isUnclear = false;
    let isCopy = false;
    let current: View | undefined = view;
    while (current !== undefined) {
        const { container, time }: View = current;
        isCopy ||= current.isCopy;
        if (isVariable && isCopy) {
            return MISSING;
        }

        const slot = container.slotOf(target);
        const write = slot && lastUntil(slot.writes, time);
        if (!isVariable && container.unclear.length > 0) {
            const unclear = lastUntil(container.unclear, time);
            isUnclear ||= unclear !== undefined && unclear.time > (write?.time ?? -1);
        }
        if (write !== undefined) {
            const value = isUnclear ? ANYTHING : readStored(write.value, time, isCopy);
            return { exists: write.exists, value, slot, write };
        }

        const base: View | undefined = isVariable ? container.variableBase : container.base;
        if (base === undefined && (container.isOpen || isUnclear)) {
            return UNCERTAIN;
        }
        current = base;
    }
    return MISSING;
}

/**
 * @param place Where the container was read from, if it was
 * @returns Where a part of it is
 */
export function placeIn(view: View, segment: Segment, place: Place | undefined): Place {
    return place === undefined
        ? { view, path: [segment] }
        : { view: place.view, path: [...place.path, segment] };
}

/** Reads the value at the end of a path. */
export function resolvePlace({ view, path }: Place): Found {
    let exists: Existence = "yes";
    let last: Found = { exists, value: view, slot: undefined, write: undefined };
    for (const segment of path) {
        const { value } = last;
        if (value instanceof Unknown) {
            last =
                value.types.length === 0 ? UNCERTAIN : { ...UNCERTAIN, value: value.get(segment) };
        } else if (value instanceof View && fits(segment, value)) {
            last = lookup(value, segment);
        } else {
            return MISSING;
        }
        exists = both(exists, last.exists);
        if (exists === "no") {
            return MISSING;
        }
    }
    return exists === last.exists ? last : { ...last, exists };
}

/** How many blocks and arrays are looked at to find where one name is defined. */
const MAX_DEFINITION_WORK = 1000;

/**
 * Finds every place that defines what is at the end of a path. There can be more than one if the
 * path goes through a value that is only known to be one of a few, such as the result of a
 * resolver.
 */
export function findDefinitions({ view, path }: Place): Location[] {
    let work = MAX_DEFINITION_WORK;
    let slots = new Set<Slot>();
    let values: StoredValue[] = [view];

    const read = (value: StoredValue, segment: Segment, found: StoredValue[]): void => {
        work -= 1;
        if (work < 0 || isPrimitive(value)) {
            return;
        }
        if (value instanceof Unknown) {
            value.candidates.forEach((candidate) => read(candidate, segment, found));
            return;
        }
        const start = value instanceof Container ? new View(value, Infinity) : value;
        const target = fits(segment, start) ? normalizeIndex(start, segment) : undefined;
        if (target === undefined) {
            return;
        }
        let isCopy = false;
        let current: View | undefined = start;
        while (current !== undefined) {
            const { container, time }: View = current;
            isCopy ||= current.isCopy;
            if (target.type === "variable" && isCopy) {
                return;
            }
            const slot = container.slotOf(target);
            const write = slot && lastUntil(slot.writes, time);
            if (target.type !== "variable") {
                for (const unclear of container.unclear) {
                    if (unclear.time <= time && unclear.time > (write?.time ?? -1)) {
                        read(unclear.assigned?.value ?? ANYTHING, segment, found);
                    }
                }
            }
            if (slot !== undefined && write !== undefined) {
                slots.add(slot);
                found.push(readStored(write.value, time, isCopy));
                return;
            }
            if (container.unknownBase !== undefined) {
                read(container.unknownBase, segment, found);
            }
            current = target.type === "variable" ? container.variableBase : container.base;
        }
    };

    for (const segment of path) {
        slots = new Set();
        const found: StoredValue[] = [];
        values.forEach((value) => read(value, segment, found));
        values = found;
    }
    return [...slots].flatMap(({ variable, definition }) =>
        variable === undefined
            ? (definition ?? [])
            : { file: variable.file, range: variable.range },
    );
}

export function isSameLocation(left: Location, right: Location): boolean {
    return (
        left.file === right.file &&
        left.range.from === right.range.from &&
        left.range.to === right.range.to
    );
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
export function fits(segment: Segment, { kind }: Container | View): boolean {
    return (segment.type === "index") === (kind === "array");
}

function readStored(value: StoredValue, time: number, isCopy: boolean): ReadValue {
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
        for (const [name, { writes }] of isVariable ? container.variables : container.slots) {
            if (lastUntil(writes, time) !== undefined) {
                own.push(String(name));
            }
        }
        names.push(own);
        current = isVariable ? container.variableBase : container.base;
    }
    return names.length === 1 ? names.flat() : [...new Set(names.toReversed().flat())];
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
    const last = items[items.length - 1];
    if (last === undefined || last.time <= time) {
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

// --- Limits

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
