// What is known about the blocks and arrays of a document. Every key, variable and item keeps all of
// its writes with the time of each one, so that a container can be read as it was at any point in the
// document. A copy is only a reference to a container and a time.

import { BlockValue, FloatValue, typeOf, type Value as BconfValue } from "bconfjs";
import type { Expression, KeyComponent, Statement } from "bconfjs/tooling";
import {
    ALWAYS,
    NEVER,
    all,
    createCondition,
    createId,
    isEqual,
    isTrue,
    not,
    some,
    type Condition,
    type Facts,
} from "./conditions.ts";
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
export type Place = {
    view: View;
    path: readonly Segment[];
    /** What is known to be the case where it was read. */
    facts?: Facts | undefined;
};

/** A branch of a resolver. */
export type Branch = {
    module: Module;
    /** Missing if it is used whenever the ones before it are not. */
    condition: Expression | undefined;
    value: Expression;
    /** The condition that decides it, if there is only one other branch. */
    otherwise: Expression | undefined;
    /** When it is used, if the resolver is evaluated. */
    when: Condition;
};

/** One of the values that something can be. */
export type Alternative = Result & {
    /** When it is that one. */
    when?: Condition;
    /** The branches that it is in, from the outside in. */
    branches?: readonly Branch[];
};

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
    /** What is known if it is one of a few values. */
    choice: Choice | undefined;
    /** Whether other values that have nothing to do with this one are the same object. */
    isShared = false;
    #id: string | undefined;
    /** When it is `true`, if that is known. */
    condition: Condition | undefined;
    #copy: Unknown | undefined;
    #parts = new Map<Container["kind"], View | undefined>();

    constructor(kinds: readonly Kind[], types: readonly TypeInfo[] = [], choice?: Choice) {
        this.kinds = kinds;
        this.types = types;
        this.choice = choice;
    }

    /** @returns What is known about a value that matches the types */
    static of(types: readonly TypeInfo[]): Unknown {
        const kinds = KINDS.filter((kind) => types.every((type) => type.kinds.includes(kind)));
        return types.length === 0 || kinds.length === 0 ? ANYTHING : new Unknown(kinds, types);
    }

    /** Two values with the same one are equal. Missing if it is shared, because nobody knows then. */
    get id(): string | undefined {
        if (!this.isShared) {
            this.#id ??= createId();
        }
        return this.#id;
    }

    /** Says that it is equal to every other value with the same name. */
    identify(id: string): this {
        this.#id = id;
        return this;
    }

    /** @returns What an assignment of it to something else has, if it is one of a few blocks */
    copy(): Unknown {
        const { kinds, types, choice } = this;
        if (choice?.containers.some(({ view }) => !view.isCopy) !== true) {
            return this;
        }
        this.#copy ??= new Unknown(kinds, types, {
            ...choice,
            containers: choice.containers.map((option) =>
                Object.assign({}, option, { view: asCopy(option.view) }),
            ),
            parts: choice.parts.map((part) =>
                Object.assign({}, part, { value: asCopy(part.value) }),
            ),
        });
        this.#copy.condition = this.condition;
        if (this.id !== undefined) {
            this.#copy.identify(this.id);
        }
        return this.#copy;
    }

    /** @returns What is known about it if it is a block or array, or `undefined` for nothing */
    as(kind: Container["kind"]): View | undefined {
        if (this.choice === undefined) {
            return undefined;
        }
        if (!this.#parts.has(kind)) {
            this.#parts.set(kind, combine(kind, this.choice));
        }
        return this.#parts.get(kind);
    }

    /** Reads a key, variable or item, which it only has if it is a block or array. */
    get(segment: Segment): Found {
        const kind = segment.type === "index" ? "array" : "block";
        const view = this.as(kind);
        if (view !== undefined) {
            return lookup(view, segment);
        }
        return this.types.length === 0
            ? UNCERTAIN
            : {
                  ...UNCERTAIN,
                  value: Unknown.of(this.types.flatMap((type) => typesInside(type, segment))),
              };
    }
}

/** One of the values that something can be. An unknown one is not one of a few values itself. */
export type Part = {
    value: ReadValue;
    place: Place | undefined;
    isDirect: boolean;
    when: Condition;
    branches: readonly Branch[];
};

/** The values that something can be, if it is one of a few. */
export type Choice = {
    /** All of them, unless there are too many. */
    parts: readonly Part[];
    hasAllParts: boolean;
    /** The blocks and arrays that it can be. */
    containers: readonly Option[];
    /** Whether it can be no other block or array. */
    hasContainers: boolean;
    /** Every primitive that it can be, or `undefined` if some are not known. */
    primitives: readonly Primitive[] | undefined;
    /** What made it one of them. */
    origin: Origin;
};

/** A block or array that something can be. */
export type Option = {
    view: View;
    place: Place | undefined;
    /** Whether it was written where the choice is, and not read from somewhere else. */
    isDirect: boolean;
    when: Condition;
    branches: readonly Branch[];
};

/** @returns An unknown value that is used in many places */
export function createShared(kinds: readonly Kind[]): Unknown {
    const value = new Unknown(kinds);
    value.isShared = true;
    return value;
}

export const ANYTHING = createShared(KINDS);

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

/** @returns The values that something can be in some cases, but which are of none of the kinds */
export function partsOutside(
    value: StoredValue,
    kinds: readonly Kind[],
    facts: Facts | undefined,
): readonly Part[] {
    const parts = value instanceof Unknown ? (value.choice?.parts ?? []) : [];
    return parts.filter(
        (part) =>
            !shouldBe(part.value, kinds) &&
            part.when !== NEVER &&
            (facts === undefined || facts.decide(part.when) !== "no"),
    );
}

/**
 * @param results At least one
 * @param origin What makes it one of them
 * @returns What is known if the value is one of them, but not which one
 */
export function join(results: readonly Alternative[], origin: Origin): Result {
    const [first, ...rest] = results;
    if (first === undefined || rest.length === 0) {
        return first === undefined
            ? { value: ANYTHING }
            : { value: first.value, place: first.place };
    }
    if (results.every(({ value }) => isPrimitive(value) && isSame(value, first.value))) {
        return { value: first.value };
    }
    const isAssumed = results.some(({ value }) => isDeclared(value));
    const kinds = new Set(results.flatMap(({ value }) => kindsOf(value)));
    const { parts, hasAllParts } = listParts(results, origin);
    const choice = createChoice(parts, hasAllParts, isAssumed, origin);
    return { value: choose(isAssumed ? KINDS : KINDS.filter((kind) => kinds.has(kind)), choice) };
}

function createChoice(
    parts: readonly Part[],
    hasAllParts: boolean,
    isAssumed: boolean,
    origin: Origin,
): Choice {
    const values = parts.map(({ value }) => value);
    const canBeOther = (kinds: readonly Kind[]): boolean =>
        !hasAllParts ||
        isAssumed ||
        values.some(
            (value) => value instanceof Unknown && value.kinds.some((kind) => kinds.includes(kind)),
        );
    return {
        parts,
        hasAllParts,
        containers: parts.flatMap(({ value, ...part }) =>
            value instanceof View ? { view: value, ...part } : [],
        ),
        hasContainers: !canBeOther(["array", "block"]),
        primitives: canBeOther(PRIMITIVES) ? undefined : values.filter(isPrimitive),
        origin,
    };
}

/** @returns What is known about a value if it is certainly of one of the kinds */
export function narrowToKinds(value: StoredValue, kinds: readonly Kind[]): StoredValue {
    if (!(value instanceof Unknown) || isDeclared(value)) {
        return value;
    }
    const left = value.kinds.filter((kind) => kinds.includes(kind));
    const { choice, id } = value;
    if (choice === undefined) {
        const narrowed = new Unknown(left);
        narrowed.condition = value.condition;
        return id === undefined ? narrowed : narrowed.identify(id);
    }
    const parts = choice.parts.flatMap((part) =>
        shouldBe(part.value, kinds)
            ? Object.assign({}, part, { value: narrowToKinds(part.value, kinds) as ReadValue })
            : [],
    );
    return choose(left, createChoice(parts, choice.hasAllParts, false, choice.origin));
}

/** @returns A block or array if it can be nothing else, whose parts are then the unknown ones */
function choose(kinds: readonly Kind[], choice: Choice): StoredValue {
    const { containers, hasContainers: hasAll, primitives } = choice;
    const [kind, ...others] = kinds;
    if (hasAll && others.length === 0 && (kind === "block" || kind === "array")) {
        return combine(kind, choice) ?? new Unknown(kinds);
    }
    const [primitive, ...rest] = primitives ?? [];
    if (primitive !== undefined && rest.length === 0 && hasAll && containers.length === 0) {
        return primitive;
    }
    return new Unknown(kinds, [], choice);
}

/** How many values an unknown one keeps. */
const MAX_OPTIONS = 100;
/** How many choices can be made of other ones, which keeps reading them from running out of stack. */
const MAX_CHOICE_DEPTH = 100;

function listParts(
    results: readonly Alternative[],
    { time }: Origin,
): { parts: Part[]; hasAllParts: boolean } {
    const parts: Part[] = [];
    let hasAllParts = true;
    const add = (part: Part): void => {
        const known = parts.findIndex(({ value }) => isSamePart(value, part.value));
        const other = parts[known];
        if (other !== undefined) {
            parts[known] = { ...other, when: some(other.when, part.when), branches: [] };
        } else if (parts.length < MAX_OPTIONS) {
            parts.push(part);
        } else {
            hasAllParts = false;
        }
    };
    for (const { value, place, when = createCondition(), branches = [] } of results) {
        if (value instanceof Unknown && value.choice !== undefined) {
            hasAllParts &&= value.choice.hasAllParts;
            for (const part of value.choice.parts) {
                add({
                    ...part,
                    when: all(when, part.when),
                    branches: [...branches, ...part.branches],
                });
            }
        } else {
            const isDirect =
                value instanceof Container || (value instanceof View && isOwnChoice(value));
            const read = value instanceof Container ? new View(value, time) : value;
            add({ value: read, place, isDirect, when, branches });
        }
    }
    return { parts, hasAllParts };
}

function isSamePart(left: ReadValue, right: ReadValue): boolean {
    return left instanceof View && right instanceof View
        ? isSameView(left, right)
        : isSame(left, right);
}

function isSameView(left: View, right: View): boolean {
    return (
        left.container === right.container &&
        left.time === right.time &&
        left.isCopy === right.isCopy
    );
}

/** @returns What is known about the value if it is one of the blocks, or one of the arrays */
function combine(kind: Container["kind"], choice: Choice): View | undefined {
    const options = choice.containers.filter(({ view }) => view.kind === kind);
    const [first, ...others] = options;
    const { hasContainers: hasAll, origin } = choice;
    if (first === undefined) {
        return undefined;
    }
    if (hasAll && others.length === 0) {
        return first.view;
    }
    const depth = Math.max(...options.map(({ view }) => view.container.depth));
    if (!hasAll || depth >= MAX_CHOICE_DEPTH) {
        // It can be one of which nothing is known.
        const container = new Container(kind);
        container.isOpen = true;
        const unknown = choice.parts.filter(({ value }) => value instanceof Unknown);
        const open: Option = {
            view: new View(container, origin.time),
            place: undefined,
            isDirect: true,
            when:
                unknown.length === 0 ? createCondition() : some(...unknown.map(({ when }) => when)),
            branches: [],
        };
        return new View(
            new ChoiceContainer(
                kind,
                [...(depth >= MAX_CHOICE_DEPTH ? [] : options), open],
                origin,
            ),
            origin.time,
        );
    }
    return new View(new ChoiceContainer(kind, options, origin), origin.time);
}

/** Whether a value is a choice between blocks or arrays, and was not read from somewhere else. */
export function isOwnChoice({ container, isCopy }: View): boolean {
    return container instanceof ChoiceContainer && !isCopy;
}

function isSame(left: StoredValue, right: StoredValue): boolean {
    return left instanceof FloatValue && right instanceof FloatValue
        ? left.value === right.value
        : left === right;
}

/** @returns Whether both are the case */
export function bothExist(left: Existence, right: Existence): Existence {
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
    /** When it certainly does not exist, if that is known. */
    absence?: Absence | undefined;
    /** The key that the value is from, or the block that a spread copied it from. */
    key?: Location | View | undefined;
};

/** When something does not exist that may exist. */
export type Absence = {
    when: Condition;
    /** Whether it exists in all other cases. */
    isExact: boolean;
    /** The branches that do not have it. */
    branches: readonly Branch[];
};

/** Everything that was written to one key, variable or item. */
export class Slot {
    /** In the order of their times. */
    writes: Write[];
    variable: VariableRecord | undefined;
    /** Where its key was written first, also if it was copied since. */
    definition: Location | undefined;
    /** Where a statement in this block sets it first, and not only a part of it that it copied. */
    key: Location | undefined;
    /** The variables that it can be, if it is one of a few. */
    variables: readonly VariableRecord[] | undefined;

    constructor(write: Write) {
        // Most have only one, and an array that grows reserves space for many more.
        this.writes = [write];
    }

    /** Every variable that reading it reads. */
    get allVariables(): readonly VariableRecord[] {
        return this.variables ?? (this.variable === undefined ? [] : [this.variable]);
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
    /** How many choices are read one after the other to find what is in it. */
    depth = 0;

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
        const known = value instanceof Unknown ? value.as(kind) : value;
        const base = known instanceof View && known.kind === kind ? known : undefined;
        container.base = base;
        container.variableBase = base?.isCopy ? undefined : base;
        container.isOpen = base === undefined;
        container.length = base?.container.length;
        container.depth = base?.container.depth ?? 0;
        return container;
    }

    /** How many items it has at least, which are the ones that something is known about. */
    get size(): number {
        return this.length ?? this.slots.size;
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

/**
 * What is known about one of a few blocks or arrays: a key is certain if all of them have it, and
 * its value is one of theirs. This only does work for what is read, and never changes. A change
 * makes a copy of it.
 */
export class ChoiceContainer extends Container {
    options: readonly Option[];
    readonly origin: Origin;
    /** What was read so far. It is `undefined` for what no option has. */
    #found = new Map<string, Slot | undefined>();
    #names = new Map<"key" | "variable", string[]>();

    constructor(kind: "block" | "array", options: readonly Option[], origin: Origin) {
        super(kind);
        this.options = options;
        this.origin = origin;
        const containers = options.map(({ view }) => view.container);
        const [first] = containers;
        this.depth = 1 + Math.max(...containers.map(({ depth }) => depth));
        this.isBroken = containers.some(({ isBroken }) => isBroken);
        this.length = containers.every(({ length }) => length === first?.length)
            ? first?.length
            : undefined;
        this.isOpen =
            (kind === "array" && this.length === undefined) ||
            options.some(({ view }) => !isComplete(view));
    }

    override get size(): number {
        return Math.max(...this.options.map(({ view }) => view.container.size));
    }

    override slotOf(segment: Segment): Slot | undefined {
        const id = `${segment.type} ${segment.type === "index" ? segment.index : segment.name}`;
        if (!this.#found.has(id)) {
            this.#found.set(id, this.#read(segment));
        }
        return this.#found.get(id);
    }

    #read(segment: Segment): Slot | undefined {
        const found = this.options.map((option) => ({ option, ...lookup(option.view, segment) }));
        const existing = found.filter(({ exists }) => exists !== "no");
        if (existing.length === 0) {
            return undefined;
        }
        const { statement, time } = this.origin;
        const results = existing.map(
            ({ option: { view, place, when, branches }, value }): Alternative => ({
                value,
                place: placeIn(view, segment, place),
                when,
                branches,
            }),
        );
        const isCertain = found.every(({ exists }) => exists === "yes");
        const absence = isCertain
            ? undefined
            : joinAbsences(
                  found.map(({ option: { when, branches }, exists, absence: inner }) =>
                      exists === "yes"
                          ? NO_ABSENCE
                          : exists === "no"
                            ? { when, isExact: true, branches: branches.slice(-1) }
                            : inner && andWhen(when, inner),
                  ),
              );
        const { value } = join(results, this.origin);
        const writes = existing.map(({ option: { view, isDirect } }, index): Write => ({
            time,
            statement,
            type: "whole",
            status: "possible",
            assigned: results[index],
            isDirect,
            value,
            exists: isCertain ? "yes" : "maybe",
            absence,
            key: view,
        }));
        const slot = new Slot(writes[0] as Write);
        slot.writes = writes;
        const variables = existing.flatMap(({ slot: other }) => other?.allVariables ?? []);
        slot.variables = variables;
        slot.definition = existing.find(({ slot: other }) => other?.definition)?.slot?.definition;
        return slot;
    }

    /** Lists the names that any of the options has. */
    namesOf(type: "key" | "variable"): string[] {
        let names = this.#names.get(type);
        if (names === undefined) {
            names = [...new Set(this.options.flatMap(({ view }) => namesIn(view, type)))];
            this.#names.set(type, names);
        }
        return names;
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
    /** Only if it may not exist, and it is known when that is. */
    absence?: Absence | undefined;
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
            const absence = isUnclear ? undefined : write.absence;
            return { exists: write.exists, absence, value, slot, write };
        }

        if (container instanceof ChoiceContainer) {
            return isUnclear ? UNCERTAIN : MISSING;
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
        : { ...place, path: [...place.path, segment] };
}

/** Reads the value at the end of a path. */
export function resolvePlace({ view, path, facts }: Place): Found {
    let last: Found = { exists: "yes", value: view, slot: undefined, write: undefined };
    let { exists } = last;
    const absences: (Absence | undefined)[] = [];
    for (const segment of path) {
        const value = narrowByFacts(last.value, facts);
        if (isPrimitive(value) || (value instanceof View && !fits(segment, value))) {
            return MISSING;
        }
        last = readPart(value, segment, facts);
        if (last.exists === "no") {
            return MISSING;
        }
        if (last.exists === "maybe") {
            absences.push(last.absence);
        }
        exists = bothExist(exists, last.exists);
    }
    const value = narrowByFacts(last.value, facts);
    return value === last.value && absences.length === 0
        ? last
        : { ...last, value, exists, absence: joinAbsences(absences) };
}

/**
 * Reads a key, variable or item of a value that can have one.
 *
 * @param facts What is known to be the case. The value has to be the one that is left then
 */
export function readPart(value: View | Unknown, segment: Segment, facts: Facts | undefined): Found {
    let found = value instanceof View ? lookup(value, segment) : value.get(segment);
    if (value instanceof Unknown && value.kinds.length > 1) {
        // It can also be something without keys or items.
        const absence = absenceOf(value, segment.type === "index" ? "array" : "block");
        found = {
            ...found,
            exists: bothExist(found.exists, "maybe"),
            absence: joinAbsences(found.exists === "yes" ? [absence] : [absence, found.absence]),
        };
    }
    const { absence } = found;
    if (facts === undefined || found.exists !== "maybe" || absence === undefined) {
        return found;
    }
    const isAbsent = facts.decide(absence.when);
    if (isAbsent === "maybe") {
        return found;
    }
    return isAbsent === "yes"
        ? MISSING
        : { ...found, exists: absence.isExact ? "yes" : "maybe", absence: undefined };
}

/** @returns When a value has no keys or items, because it is something else */
function absenceOf({ choice }: Unknown, kind: Container["kind"]): Absence | undefined {
    if (choice === undefined) {
        return undefined;
    }
    const others = choice.parts.filter(({ value }) => !kindsOf(value).includes(kind));
    return others.length === 0
        ? undefined
        : {
              when: some(...others.map(({ when }) => when)),
              isExact:
                  choice.hasAllParts &&
                  choice.parts.every(
                      (part) => others.includes(part) || kindsOf(part.value).length === 1,
                  ),
              branches: others.flatMap(({ branches }) => branches.slice(-1)),
          };
}

/** @returns The same, but only if something else is the case too */
function andWhen(when: Condition, absence: Absence): Absence {
    return { ...absence, when: all(when, absence.when) };
}

const NO_ABSENCE: Absence = { when: NEVER, isExact: true, branches: [] };
/** How many branches without a key are kept. */
const MAX_ABSENT = 5;

/** @returns When at least one of them is the case, or `undefined` if none is known */
export function joinAbsences(absences: readonly (Absence | undefined)[]): Absence | undefined {
    const known = absences.filter((absence) => absence !== undefined);
    const when = some(...known.map((absence) => absence.when));
    return when === NEVER
        ? undefined
        : {
              when,
              isExact: known.length === absences.length && known.every(({ isExact }) => isExact),
              branches: [...new Set(known.flatMap(({ branches }) => branches))].slice(
                  0,
                  MAX_ABSENT,
              ),
          };
}

// --- Conditions

/** @returns When a value is `true`, or `undefined` if nothing can be compared with it */
export function conditionOf(value: StoredValue): Condition | undefined {
    if (typeof value === "boolean") {
        return value ? ALWAYS : NEVER;
    }
    if (!(value instanceof Unknown)) {
        return undefined;
    }
    const { condition, choice, id } = value;
    if (condition !== undefined) {
        return condition;
    }
    if (choice?.hasAllParts !== true) {
        return id === undefined ? undefined : isTrue(id);
    }
    const found = joinConditions(choice.parts, conditionOf);
    value.condition = found;
    return found;
}

/** @returns When a value is equal to a primitive, or `undefined` if nothing can be compared */
export function conditionOfEqual(value: StoredValue, primitive: Primitive): Condition | undefined {
    if (isLarge(primitive) || (isPrimitive(value) && isLarge(value))) {
        return undefined;
    }
    if (isPrimitive(value)) {
        return keyOf(value) === keyOf(primitive) ? ALWAYS : NEVER;
    }
    if (!(value instanceof Unknown) || !kindsLike(primitive).some((kind) => canBe(value, [kind]))) {
        return NEVER;
    }
    const { choice, id, kinds } = value;
    if (typeof primitive === "boolean" && kinds.length === 1) {
        const condition = conditionOf(value);
        return condition === undefined || primitive ? condition : not(condition);
    }
    if (choice?.hasAllParts !== true) {
        return id === undefined ? undefined : isEqual(id, keyOf(primitive));
    }
    return joinConditions(choice.parts, (part) => conditionOfEqual(part, primitive));
}

function joinConditions(
    parts: readonly Part[],
    read: (value: ReadValue) => Condition | undefined,
): Condition | undefined {
    const conditions: Condition[] = [];
    for (const { value, when } of parts) {
        const condition = read(value);
        if (condition === undefined) {
            return undefined;
        }
        conditions.push(all(when, condition));
    }
    return some(...conditions);
}

/** Whether it is a number that can look like another one if it is written as text. */
function isLarge(value: Primitive): boolean {
    const number = value instanceof FloatValue ? value.value : value;
    return (
        typeof number === "bigint" ||
        (typeof number === "number" && Math.abs(number) > Number.MAX_SAFE_INTEGER)
    );
}

/** @returns The kinds of the values that can be equal to a primitive */
function kindsLike(value: Primitive): readonly Kind[] {
    const kind = typeOf(value);
    return kind === "int" || kind === "float" ? ["int", "float"] : [kind];
}

/** @returns Text that is the same for two primitives if they are equal */
export function keyOf(value: Primitive): string {
    const number = value instanceof FloatValue ? value.value : value;
    return typeof number === "string" ? JSON.stringify(number) : String(number);
}

/** How many copies of a block that were changed are looked at. */
const MAX_BASES = 100;

/** @returns What is left of a value where some things are known to be the case */
export function narrowByFacts(value: ReadValue, facts: Facts | undefined): ReadValue {
    if (facts === undefined || isPrimitive(value)) {
        return value;
    }
    if (value instanceof View) {
        return givenView(value, facts);
    }
    const { choice, types } = value;
    if (choice?.hasAllParts !== true || types.length > 0) {
        return value;
    }
    const left = choice.parts.filter(({ when }) => facts.decide(when) !== "no");
    return left.length === choice.parts.length || left.length === 0
        ? value
        : (join(left, choice.origin).value as ReadValue);
}

function givenView(view: View, facts: Facts): View {
    const { container, time, isCopy } = view;
    if (container instanceof ChoiceContainer) {
        const known = facts.narrowed.get(container) as Container | View | undefined;
        const narrowed = known ?? narrowChoice(container, facts);
        facts.narrowed.set(container, narrowed);
        const found = narrowed instanceof View ? narrowed : new View(narrowed, time);
        return narrowed === container ? view : isCopy ? asCopy(found) : found;
    }
    // One that was changed since has the rest from the one that it is a copy of.
    const changed: View[] = [];
    let base: View | undefined = view;
    while (base !== undefined && !(base.container instanceof ChoiceContainer)) {
        changed.push(base);
        base = changed.length < MAX_BASES ? base.container.base : undefined;
    }
    if (base === undefined) {
        return view;
    }
    const narrowed = givenView(base, facts);
    if (narrowed === base) {
        return view;
    }
    return changed.reduceRight((inner, { container: before, time: until, isCopy: isCopied }) => {
        const copy = Object.assign(new Container(before.kind), before);
        copy.base = inner;
        copy.variableBase = before.variableBase && inner;
        copy.length = before.length ?? inner.container.length;
        copy.isOpen = before.isOpen && inner.container.isOpen;
        return new View(copy, until, isCopied);
    }, narrowed);
}

/** @returns The only option that is left, or a choice between the ones that are */
function narrowChoice(container: ChoiceContainer, facts: Facts): Container | View {
    const { options, kind, origin } = container;
    const left = options.filter(({ when }) => facts.decide(when) !== "no");
    const inner = left.map((option) => {
        const view = givenView(option.view, facts);
        return view === option.view ? option : Object.assign({}, option, { view });
    });
    const [only, ...others] = inner;
    const isSameChoice =
        inner.length === options.length &&
        inner.every((option, index) => option === options[index]);
    if (only === undefined || isSameChoice) {
        return container;
    }
    return others.length === 0 ? only.view : new ChoiceContainer(kind, inner, origin);
}

/** How many blocks and arrays are looked at to find where one name is defined. */
const MAX_DEFINITION_WORK = 1000;

/**
 * Finds the keys or variables that the end of a path stands for, which are the ones that its value
 * comes from. There can be more than one if a part of the path is only known to be one of a few
 * values, such as the result of a resolver.
 */
export function findDefinitions({ view, path }: Place): Location[] {
    const finder = new DefinitionFinder();
    let values: StoredValue[] = [view];
    for (const segment of path) {
        finder.definitions.clear();
        values = values.flatMap((value) => finder.read(value, segment));
    }
    return [...finder.definitions.values()];
}

/** @returns The key that a statement assigns to at the end of a path, which it may have added */
export function findAssigned({ view, path }: Place): Location | undefined {
    const segment = path.at(-1);
    const { value } = resolvePlace({ view, path: path.slice(0, -1) });
    const slot =
        segment !== undefined && value instanceof View
            ? value.container.slotOf(segment)
            : undefined;
    const write = slot && lastUntil(slot.writes, view.time);
    // One that only changes a part of the value uses the key that is already there.
    return write?.time === view.time && write.type === "whole" ? slot?.key : undefined;
}

class DefinitionFinder {
    /** By place, because the same one can be found on several ways. */
    definitions = new Map<string, Location>();
    #work = MAX_DEFINITION_WORK;

    /** Adds what a key, variable or item of a value stands for, and returns what it can be. */
    read(value: StoredValue, segment: Segment): StoredValue[] {
        this.#work -= 1;
        if (this.#work < 0 || isPrimitive(value)) {
            return [];
        }
        if (value instanceof Unknown) {
            const options = value.choice?.containers ?? [];
            return options.flatMap(({ view }) => this.read(view, segment));
        }
        const view = value instanceof Container ? new View(value, Infinity) : value;
        const target = fits(segment, view) ? normalizeIndex(view, segment) : undefined;
        return target === undefined ? [] : this.#readView(view, target);
    }

    #readView(view: View, segment: Segment): StoredValue[] {
        const { container, time, isCopy } = view;
        const isVariable = segment.type === "variable";
        if (isVariable && isCopy) {
            return [];
        }
        if (container instanceof ChoiceContainer) {
            return container.options.flatMap((option) =>
                this.read(isCopy ? asCopy(option.view) : option.view, segment),
            );
        }
        const slot = container.slotOf(segment);
        const count = slot === undefined ? 0 : countUntil(slot.writes, time);
        const write = slot?.writes[count - 1];
        const unclear = isVariable
            ? []
            : container.unclear
                  .filter((other) => other.time <= time && other.time > (write?.time ?? -1))
                  .flatMap(({ assigned }) => this.read(assigned?.value ?? ANYTHING, segment));
        if (slot === undefined || write === undefined) {
            return [...unclear, ...this.#readBase(view, segment)];
        }
        if (slot.variable !== undefined) {
            this.#add(slot.variable);
        } else {
            this.#addKeys(slot, count - 1, view, segment);
        }
        return [...unclear, readStored(write.value, time, isCopy)];
    }

    #readBase({ container, isCopy }: View, segment: Segment): StoredValue[] {
        const { base, variableBase } = container;
        const before = segment.type === "variable" ? variableBase : base;
        return before === undefined ? [] : this.read(isCopy ? asCopy(before) : before, segment);
    }

    /** Adds the keys that the value after a write is from. */
    #addKeys(slot: Slot, last: number, view: View, segment: Segment): void {
        for (let index = last; index >= 0; index -= 1) {
            const { key, type, status } = slot.writes[index] as Write;
            if (type === "whole" && status !== "skipped") {
                if (key instanceof View) {
                    this.read(key, segment);
                } else if (key !== undefined) {
                    this.#add(key);
                }
                if (status === "used") {
                    return;
                }
            }
        }
        const { size } = this.definitions;
        this.#readBase(view, segment);
        // A path such as `server.port` also adds `server`.
        if (this.definitions.size === size && slot.key !== undefined) {
            this.#add(slot.key);
        }
    }

    #add({ file, range }: Location): void {
        this.definitions.set(`${file} ${range.from}`, { file, range });
    }
}

/**
 * @returns The segment with a positive index, or `undefined` if no item can be there or its
 *   position is not known
 */
export function normalizeIndex({ container }: View, segment: Segment): Segment | undefined {
    // Each option of a choice can have another length.
    if (segment.type !== "index" || container instanceof ChoiceContainer) {
        return segment;
    }
    const { index } = segment;
    const { length } = container;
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
    return isCopy ? asCopy(value) : value;
}

/** @returns The value as an assignment of it to something else has it */
export function asCopy(value: View): View;
export function asCopy(value: ReadValue): ReadValue;
export function asCopy(value: StoredValue): StoredValue;
export function asCopy(value: StoredValue): StoredValue {
    if (value instanceof Unknown) {
        return value.copy();
    }
    return value instanceof View && !value.isCopy
        ? new View(value.container, value.time, true)
        : value;
}

/** @returns The writes that decide which keys a block has, without the blocks that it is based on */
export function lastWrites({ container, time }: View): Write[] {
    if (container instanceof ChoiceContainer) {
        return [];
    }
    return [...container.slots.values()].flatMap(({ writes }) => {
        const last = countUntil(writes, time);
        // One that may not have an effect leaves what was there before.
        const used = writes.slice(0, last).findLastIndex(({ status }) => status === "used");
        return writes.slice(Math.max(used, 0), last);
    });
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
        if (container instanceof ChoiceContainer) {
            names.push(container.namesOf(type));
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
