/**
 * @import {Value as PlainValue} from "bconfjs"
 * @import {
 *   Existence,
 *   Found,
 *   Origin,
 *   PathPart,
 *   Place,
 *   Primitive,
 *   ReadValue,
 *   Result,
 *   StatementRef,
 *   StoredValue,
 *   VariableRecord,
 *   Write
 * } from "./internal.d.ts"
 * @import {
 *   Kind,
 *   Location,
 *   Segment
 * } from "./types.d.ts"
 */

// What is known about the blocks and arrays of a document. Every key, variable and item keeps all of
// its writes with the time of each one, so that a container can be read as it was at any point in the
// document. A copy is only a reference to a container and a time.

import { BlockValue, FloatValue, typeOf } from "bconfjs";

/** @type {readonly Kind[]} */
export const KINDS = ["string", "int", "float", "boolean", "null", "array", "block"];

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
     * @param {number} work How many keys or items it is about
     * @returns {boolean} Whether it can still be done
     */
    take(work) {
        this.#left -= work;
        return this.#left >= 0;
    }

    /**
     * @param {string} text
     * @returns {boolean} Whether it can still be copied
     */
    takeText({ length }) {
        return this.take(Math.floor(length / CHARACTERS_PER_WORK));
    }
}

/** A value that only an evaluation could tell. */
export class Unknown {
    /** @type {readonly Kind[]} What it can be */ kinds;

    /** @param {readonly Kind[]} kinds */
    constructor(kinds) {
        this.kinds = kinds;
    }
}

export const ANYTHING = new Unknown(KINDS);

/** Thrown where a concrete value is needed and there is only an unknown one. */
export class NotKnownError extends Error {}

/** Everything that was written to one key, variable or item. */
export class Slot {
    /** @type {Write[]} In the order of their times */ writes = [];
    /** @type {VariableRecord | undefined} */ variable;
    /** @type {Location | undefined} Where its key was written first, also if it was copied since */
    definition;

    /**
     * @param {number} time
     * @returns {Write | undefined} The last write up to a time
     */
    at(time) {
        return lastUntil(this.writes, time);
    }
}

/** A block or array that the document builds. */
export class Container {
    /** @type {"block" | "array"} */ kind;
    /** @type {Map<string | number, Slot>} Keys, or the indexes of items */ slots = new Map();
    /** @type {Map<string, Slot>} */ variables = new Map();
    /** @type {Write[]} Statements that can have set any key or item */ unclear = [];
    /** @type {View | undefined} Has every key and item that is not in `slots` */ base;
    /** @type {View | undefined} Has every variable that is not in `variables` */ variableBase;
    /** @type {Origin | undefined} The statement that brought `base` here */ origin;
    /** Whether it can have more than what is in it. */
    isOpen = false;
    /** @type {number | undefined} Items of an array, or `undefined` if that is not known */ length;

    /** @param {"block" | "array"} kind */
    constructor(kind) {
        this.kind = kind;
    }

    /**
     * Creates what a copy or unknown value becomes once a part of it is changed.
     *
     * @param {"block" | "array"} kind
     * @param {View | undefined} base `undefined` for an unknown value
     * @returns {Container}
     */
    static from(kind, base) {
        const container = new Container(kind);
        container.base = base;
        container.variableBase = base?.isCopy ? undefined : base;
        container.isOpen = base === undefined;
        container.length = base?.container.length;
        return container;
    }

    /**
     * @param {Segment} segment
     * @returns {Slot | undefined}
     */
    slotOf(segment) {
        return segment.type === "variable"
            ? this.variables.get(segment.name)
            : this.slots.get(segment.type === "index" ? segment.index : segment.name);
    }

    /**
     * @param {Segment} segment
     * @returns {Slot}
     */
    ensureSlot(segment) {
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
    /** @type {Container} */ container;
    /** @type {number} */ time;
    /** @type {boolean} A copy does not have the variables that are declared in a block */ isCopy;

    /**
     * @param {Container} container
     * @param {number} time
     * @param {boolean} [isCopy]
     */
    constructor(container, time, isCopy = false) {
        this.container = container;
        this.time = time;
        this.isCopy = isCopy;
    }

    /** @returns {"block" | "array"} */
    get kind() {
        return this.container.kind;
    }
}

/** @type {Found} */
const MISSING = { exists: "no", value: ANYTHING, slot: undefined };

/**
 * Reads a key, variable or item. The kind of the container has to be the one that the segment is
 * for.
 *
 * @param {View} view
 * @param {Segment} segment
 * @returns {Found}
 */
export function lookup(view, segment) {
    const target = normalizeIndex(view, segment);
    if (target === undefined) {
        return isComplete(view) ? MISSING : { ...MISSING, exists: "maybe" };
    }

    let isUnclear = false;
    /** @type {View | undefined} */
    let current = view;
    let { isCopy } = view;
    while (current !== undefined) {
        /** @type {View} */
        const { container, time } = current;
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

        /** @type {View | undefined} */
        const base = target.type === "variable" ? container.variableBase : container.base;
        if (base === undefined && (container.isOpen || isUnclear)) {
            return { ...MISSING, exists: "maybe" };
        }
        current = base;
    }
    return MISSING;
}

/**
 * @param {View} view
 * @param {Segment} segment
 * @returns {Segment | undefined} The segment with a positive index, or `undefined` if no item can
 *   be there or its position is not known
 */
export function normalizeIndex({ container: { length } }, segment) {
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

/**
 * @param {Segment} segment
 * @param {View} view
 * @returns {boolean} Whether something of this kind can have the segment
 */
export function fits(segment, view) {
    return (segment.type === "index") === (view.kind === "array");
}

/**
 * @param {StoredValue} value
 * @param {number} time
 * @param {boolean} isCopy
 * @returns {ReadValue}
 */
export function readStored(value, time, isCopy) {
    if (value instanceof Container) {
        return new View(value, time, isCopy);
    }
    return value instanceof View && isCopy ? asCopy(value) : value;
}

/**
 * @template {StoredValue} T
 * @param {T} value
 * @returns {T | View} The value as an assignment of it to something else has it
 */
export function asCopy(value) {
    return value instanceof View && !value.isCopy
        ? new View(value.container, value.time, true)
        : value;
}

/**
 * @param {View} view
 * @returns {boolean} Whether every key or item of it is known, but not always the value of each one
 */
export function isComplete(view) {
    /** @type {View | undefined} */
    let current = view;
    while (current !== undefined) {
        /** @type {View} */
        const { container, time } = current;
        if (container.isOpen || lastUntil(container.unclear, time) !== undefined) {
            return false;
        }
        current = container.base;
    }
    return true;
}

/**
 * Lists the keys of a block in the order in which they were added, or its variables.
 *
 * @param {View} view
 * @param {"key" | "variable"} type
 * @returns {string[]}
 */
export function namesIn(view, type) {
    const isVariable = type === "variable";
    /** @type {string[][]} */
    const names = [];
    /** @type {View | undefined} */
    let current = view;
    while (current !== undefined) {
        /** @type {View} */
        const { container, time, isCopy } = current;
        if (isVariable && isCopy) {
            break;
        }
        /** @type {string[]} */
        const own = [];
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
 * @template {{ time: number }} T
 * @param {readonly T[]} items Ordered by time
 * @param {number} time
 * @returns {T | undefined} The last item up to a time
 */
function lastUntil(items, time) {
    return items[countUntil(items, time) - 1];
}

/**
 * @param {readonly { time: number }[]} items Ordered by time
 * @param {number} time
 * @returns {number} How many items there are up to a time
 */
export function countUntil(items, time) {
    // Nearly every read is of the latest state.
    if ((items.at(-1)?.time ?? -1) <= time) {
        return items.length;
    }
    let low = 0;
    let high = items.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (/** @type {{ time: number }} */ (items[middle]).time <= time) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/**
 * @param {StoredValue} value
 * @returns {readonly Kind[]} What the value can be
 */
export function kindsOf(value) {
    if (value instanceof Unknown) {
        return value.kinds;
    }
    return [value instanceof Container || value instanceof View ? value.kind : typeOf(value)];
}

/**
 * @param {StoredValue} value
 * @param {readonly Kind[]} kinds
 * @returns {boolean} Whether the value can be one of the kinds
 */
export function canBe(value, kinds) {
    return kindsOf(value).some((kind) => kinds.includes(kind));
}

/**
 * @param {readonly Result[]} results At least one
 * @returns {Result} What is known if the value is one of them, but not which one
 */
export function join(results) {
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

/**
 * @param {StoredValue} left
 * @param {StoredValue} right
 * @returns {boolean}
 */
function isSame(left, right) {
    return left instanceof FloatValue && right instanceof FloatValue
        ? left.value === right.value
        : left === right;
}

/**
 * @param {StoredValue} value
 * @returns {value is Primitive}
 */
export function isPrimitive(value) {
    return !(value instanceof Unknown || value instanceof Container || value instanceof View);
}

/**
 * Converts a value to one that `bconfjs` functions take.
 *
 * @param {StoredValue} value
 * @param {number} time When to read a container that is not a view yet
 * @param {Budget} budget
 * @returns {PlainValue}
 * @throws {NotKnownError} If any part of it is unknown
 */
export function concretize(value, time, budget) {
    /**
     * @param {StoredValue} part
     * @param {number} depth
     * @returns {PlainValue}
     */
    const convert = (part, depth) => {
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

        /**
         * @param {Segment} segment
         * @returns {PlainValue}
         */
        const read = (segment) => {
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

/**
 * @param {Existence} left
 * @param {Existence} right
 * @returns {Existence} Whether both are the case
 */
export function both(left, right) {
    if (left === "no" || right === "no") {
        return "no";
    }
    return left === "yes" && right === "yes" ? "yes" : "maybe";
}

/**
 * @param {readonly Result[]} items
 * @param {StatementRef} statement
 * @param {number} time
 * @returns {Container}
 */
export function createArray(items, statement, time) {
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

/**
 * @param {readonly PathPart[]} parts
 * @returns {Segment[]} The segments before the first one that is not known
 */
export function knownSegments(parts) {
    const segments = [];
    for (const { segment } of parts) {
        if (segment === undefined) {
            break;
        }
        segments.push(segment);
    }
    return segments;
}

/**
 * @param {Place} place
 * @param {Segment} segment
 * @returns {Place}
 */
export function extendPlace({ view, path }, segment) {
    return { view, path: [...path, segment] };
}
