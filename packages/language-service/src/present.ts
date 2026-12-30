// How the values and names of a document look to other code. Reading them only does work for what
// is asked for.

import { FloatValue } from "bconfjs";
import { Facts, not, type Condition } from "./conditions.ts";
import type { Module, UncertainReadRecord, VariableRecord } from "./state.ts";
import { rangeOf, rangeOfFirstLine } from "./syntax.ts";
import { TypeData } from "./type-info.ts";
import type {
    ArrayInfo,
    BlockInfo,
    Entry,
    Location,
    Occurrence,
    PrimitiveValue,
    UnknownValue,
    Range,
    Segment,
    Shape,
    ShapeBranch,
    TypeInfo,
    UncertainRead,
    Value,
} from "./types.ts";
import {
    ChoiceContainer,
    Container,
    Unknown,
    View,
    asCopy,
    canBe,
    findAssigned,
    findDefinitions,
    narrowByFacts,
    isComplete,
    kindsOf,
    lastWrites,
    namesIn,
    resolvePlace,
    type Branch,
    type Found,
    type Option,
    type Place,
    type Primitive,
    type ReadValue,
    type StoredValue,
} from "./values.ts";

/** The evaluation creates one for every part of every path, so it only keeps what it has already. */
export class OccurrenceRecord implements Occurrence {
    readonly role: Occurrence["role"];
    readonly range: Range;
    readonly segment: Segment;
    readonly place: Place;
    readonly variable: VariableRecord | undefined;

    constructor(
        role: Occurrence["role"],
        range: Range,
        segment: Segment,
        place: Place,
        variable: VariableRecord | undefined,
    ) {
        this.role = role;
        this.range = range;
        this.segment = segment;
        this.place = place;
        this.variable = variable;
    }

    get definition(): Location | undefined {
        const { place, variable } = this;
        return variable === undefined
            ? resolvePlace(place).slot?.definition
            : { file: variable.file, range: variable.range };
    }

    get definitions(): Location[] {
        const { place, role, variable } = this;
        if (variable !== undefined) {
            return [{ file: variable.file, range: variable.range }];
        }
        const assigned = role === "declare" || role === "write" ? findAssigned(place) : undefined;
        return assigned === undefined ? findDefinitions(place) : [assigned];
    }

    get entry(): Entry {
        return readEntry(this.place);
    }

    get before(): Entry {
        const { role, place } = this;
        if (role === "read" || role === "export") {
            return this.entry;
        }
        // Every statement has a time of its own.
        const { container, time } = place.view;
        return readEntry({ ...place, view: new View(container, time - 1) });
    }
}

export class ViewInfo implements BlockInfo {
    readonly kind = "block";
    #view: View;
    #facts: Facts | undefined;
    #shapes: Shapes | undefined;

    /** @param facts What is the case where it is looked at */
    constructor(view: View, facts?: Facts, isShape = false) {
        this.#view = narrowByFacts(view, facts) as View;
        this.#facts = facts;
        this.#shapes = isShape ? NO_SHAPES : undefined;
    }

    get isComplete(): boolean {
        return isComplete(this.#view);
    }

    get type(): TypeInfo | undefined {
        const { type } = this.#view.container;
        return type && new TypeData(type.data, type.isComplete);
    }

    keys(): string[] {
        const names = namesIn(this.#view, "key");
        return this.#facts === undefined
            ? names
            : names.filter((name) => this.#read({ type: "key", name }).exists !== "no");
    }

    variables(): string[] {
        return namesIn(this.#view, "variable");
    }

    get shapes(): readonly Shape[] {
        return this.#listed.list;
    }

    get hasMoreShapes(): boolean {
        return this.#listed.hasMore;
    }

    get #listed(): Shapes {
        this.#shapes ??= listShapes(this.#view, this.#facts);
        return this.#shapes;
    }

    get(segment: Segment): Entry {
        return readEntry(this.#placeOf(segment));
    }

    #read(segment: Segment): Found {
        return resolvePlace(this.#placeOf(segment));
    }

    #placeOf(segment: Segment): Place {
        return { view: this.#view, path: [segment], facts: this.#facts };
    }
}

class ArrayViewInfo implements ArrayInfo {
    readonly kind = "array";
    #view: View;
    #facts: Facts | undefined;
    #shapes: Shapes | undefined;

    constructor(view: View, facts?: Facts, isShape = false) {
        this.#view = narrowByFacts(view, facts) as View;
        this.#facts = facts;
        this.#shapes = isShape ? NO_SHAPES : undefined;
    }

    get length(): number | undefined {
        return this.#view.container.length;
    }

    get shapes(): readonly Shape[] {
        return this.#listed.list;
    }

    get hasMoreShapes(): boolean {
        return this.#listed.hasMore;
    }

    get #listed(): Shapes {
        this.#shapes ??= listShapes(this.#view, this.#facts);
        return this.#shapes;
    }

    get(index: number): Entry {
        const path: Segment[] = [{ type: "index", index }];
        return readEntry({ view: this.#view, path, facts: this.#facts });
    }
}

/**
 * @param time When to read a block or array that is not a view yet
 * @param isShape Whether it is one of the shapes of a value, which then has none itself
 */
export function toPublicValue(
    value: StoredValue,
    time: number = Infinity,
    facts?: Facts,
    isShape = false,
): Value {
    if (value instanceof Unknown) {
        return new UnknownInfo(value, facts, isShape);
    }
    if (value instanceof Container) {
        return toPublicValue(new View(value, time), time, facts, isShape);
    }
    if (value instanceof View) {
        return presentView(value, facts, isShape);
    }
    return presentPrimitive(value);
}

class UnknownInfo implements UnknownValue {
    readonly kind = "unknown";
    readonly kinds: UnknownValue["kinds"];
    readonly types: UnknownValue["types"];
    readonly options: UnknownValue["options"];
    readonly isComplete: boolean;
    #value: Unknown;
    #facts: Facts | undefined;
    #shapes: Shapes | undefined;

    constructor(value: Unknown, facts: Facts | undefined, isShape: boolean) {
        const { kinds, types, choice } = value;
        const primitives = choice?.primitives;
        const containers = [value.as("block"), value.as("array")].filter(
            (view) => view !== undefined,
        );
        this.kinds = kinds;
        this.types = types;
        this.options = [
            ...(primitives ?? []).map(presentPrimitive),
            ...containers.map((view) => presentView(view, facts)),
        ];
        this.isComplete = primitives !== undefined && choice?.hasContainers === true;
        this.#value = value;
        this.#facts = facts;
        this.#shapes = isShape ? NO_SHAPES : undefined;
    }

    get shapes(): readonly Shape[] {
        return this.#listed.list;
    }

    get hasMoreShapes(): boolean {
        return this.#listed.hasMore;
    }

    get #listed(): Shapes {
        this.#shapes ??= listShapes(this.#value, this.#facts);
        return this.#shapes;
    }
}

function presentView(view: View, facts?: Facts, isShape = false): BlockInfo | ArrayInfo {
    return view.kind === "block"
        ? new ViewInfo(view, facts, isShape)
        : new ArrayViewInfo(view, facts, isShape);
}

function presentPrimitive(value: Primitive): PrimitiveValue {
    if (value === null) {
        return { kind: "null", value };
    }
    if (value instanceof FloatValue) {
        return { kind: "float", value };
    }
    switch (typeof value) {
        case "string":
            return { kind: "string", value };
        case "boolean":
            return { kind: "boolean", value };
        default:
            return { kind: "int", value };
    }
}

export function readEntry(place: Place): Entry {
    const { exists, value } = resolvePlace(place);
    return { exists, value: toPublicValue(value, Infinity, place.facts) };
}

// --- Shapes

/**
 * How many shapes are listed. Each condition that has nothing to do with the others doubles them,
 * so a block with 20 of those would have a million.
 */
const MAX_SHAPES = 50;

type Shapes = { list: readonly Shape[]; hasMore: boolean };

const NO_SHAPES: Shapes = { list: [], hasMore: false };

type Split = { value: ReadValue; facts: Facts | undefined; branches: readonly Branch[] };

/** One of the values that something can be, whatever makes it that one. */
type Case = Pick<Option, "when" | "branches"> & { value?: ReadValue };

/** What decides between different values. */
type Choices = { source: object; cases: readonly Case[] };

function listShapes(value: View | Unknown, facts: Facts | undefined): Shapes {
    const found: Split[] = [];
    const isWhole = split({ value, facts, branches: [] }, new Set(), found);
    const list = found.slice(0, MAX_SHAPES);
    const hasAll = isWhole && !(value instanceof Unknown && value.choice?.hasAllParts === false);
    return {
        list:
            list.length < 2
                ? []
                : list.map((shape) => ({
                      value: toPublicValue(shape.value, Infinity, shape.facts, true),
                      branches: shape.branches.map(presentBranch),
                  })),
        hasMore: list.length > 1 && !hasAll,
    };
}

/**
 * @param used What was already decided on the way
 * @returns Whether all of them were found, because there can be too many
 */
function split(from: Split, used: ReadonlySet<object>, found: Split[]): boolean {
    const { facts, branches } = from;
    const value = narrowByFacts(from.value, facts);
    const choices = choicesIn(value, facts, used);
    if (choices === undefined) {
        found.push({ ...from, value });
        return found.length <= MAX_SHAPES;
    }
    const { source, cases } = choices;
    return cases.every((one) => {
        const inner = onlyMet(one, cases, facts);
        const next = {
            // `null` is a value like any other.
            value: one.value === undefined ? value : one.value,
            facts: inner,
            branches: [...branches, ...one.branches.filter((branch) => !branches.includes(branch))],
        };
        // It is not one of them if both cannot be the case.
        return inner === undefined || split(next, new Set([...used, source]), found);
    });
}

/** @returns The facts if it is this case and none of the others, or `undefined` if it cannot be */
function onlyMet(one: Case, cases: readonly Case[], facts: Facts | undefined): Facts | undefined {
    let known = Facts.with(facts, one.when);
    for (const other of cases) {
        // Most of them follow from the first one. All of them in one condition could be too long.
        if (other !== one && known !== undefined && known.decide(other.when) !== "no") {
            known = Facts.with(known, not(other.when));
        }
    }
    return known;
}

/** @returns What decides between different values next, or `undefined` if nothing does */
function choicesIn(
    value: ReadValue,
    facts: Facts | undefined,
    used: ReadonlySet<object>,
): Choices | undefined {
    if (value instanceof Unknown) {
        return value.choice === undefined || used.has(value)
            ? undefined
            : { source: value, cases: value.choice.parts };
    }
    if (!(value instanceof View)) {
        return undefined;
    }
    const { container: whole, isCopy } = value;
    if (whole instanceof ChoiceContainer && !used.has(whole)) {
        const cases = whole.options
            .filter(({ when }) => canBeMet(when, facts))
            .map((option) => ({
                when: option.when,
                branches: option.branches,
                value: isCopy ? asCopy(option.view) : option.view,
            }));
        return { source: whole, cases };
    }
    for (let view: View | undefined = value; view !== undefined; view = view.container.base) {
        const sources = [
            view,
            ...lastWrites(view).flatMap(({ key }) => (key instanceof View ? key : [])),
        ];
        for (const { container } of sources.flatMap((source) => choiceUnder(source) ?? [])) {
            const options = container.options.filter(({ when }) => canBeMet(when, facts));
            if (options.length > 1 && !used.has(container)) {
                // Which one it is decides what the whole value is, but is not that value itself.
                const cases = options.map(({ when, branches }) => ({ when, branches }));
                return { source: container, cases };
            }
        }
        if (view.container instanceof ChoiceContainer) {
            break;
        }
    }
    return undefined;
}

/** @returns The choice that a block or array is a copy of, if it is one */
function choiceUnder(view: View): { container: ChoiceContainer } | undefined {
    let current: View | undefined = view;
    while (current !== undefined) {
        const { container }: View = current;
        if (container instanceof ChoiceContainer) {
            return { container };
        }
        current = container.base;
    }
    return undefined;
}

function canBeMet(when: Condition, facts: Facts | undefined): boolean {
    return facts === undefined || facts.decide(when) !== "no";
}

/** Longer conditions are cut. */
const MAX_CONDITION = 60;

function presentBranch({ module, condition, otherwise, value }: Branch): ShapeBranch {
    const node = condition ?? otherwise;
    return {
        condition: node && writtenText(module, rangeOf(node)),
        isMet: condition !== undefined,
        file: module.file,
        range: rangeOfFirstLine(value, module.syntax.source),
    };
}

/** @returns What is written there, in one line that is not too long */
function writtenText({ syntax }: Module, { from, to }: Range): string {
    const text = syntax.source.slice(from, to).replaceAll(/\s+/g, " ");
    return text.length > MAX_CONDITION ? `${text.slice(0, MAX_CONDITION - 1)}…` : text;
}

export function presentUncertainRead(module: Module, record: UncertainReadRecord): UncertainRead {
    const { node, segment, owner, absence, value } = record;
    const { when, isExact, branches } = absence;
    const [branch, ...others] = branches;
    const shown = branches.map(presentBranch);
    const { condition: text, isMet = true } = shown[0] ?? {};
    // It would not be the whole truth if something else decides it too, such as another branch.
    const isOnly =
        others.length === 0 &&
        isExact &&
        text !== undefined &&
        JSON.stringify(branch?.when) === JSON.stringify(when);
    const kind = segment.type === "index" ? "array" : "block";
    const parts = value instanceof Unknown ? (value.choice?.parts ?? []) : [];
    const kinds = parts.flatMap((part) => (canBe(part.value, [kind]) ? [] : kindsOf(part.value)));
    return {
        range: rangeOf(node),
        segment,
        owner: owner && writtenText(module, owner),
        kinds: [...new Set(kinds)],
        condition: isOnly ? { text, isMet } : undefined,
        branches: shown,
    };
}
