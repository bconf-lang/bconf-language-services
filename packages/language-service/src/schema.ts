// Compares values with types: a block with its `@schema`, and the arguments of declared functions.
// `bconfjs` does the comparing, and this finds what in the document each mismatch is about.

import { FloatValue, type BlockValue, type Value as BconfValue } from "bconfjs";
import { describeMismatch, findMismatches, type Mismatch } from "bconfjs/tooling";
import { describeKinds } from "./problems.ts";
import {
    locateValue,
    rangeOfSpot,
    relatedTo,
    toSegment,
    type Origin,
    type Path,
    type Spot,
} from "./locate.ts";
import type { Module } from "./state.ts";
import { MAX_SUGGESTIONS, closest, isPlain, suggest } from "./suggest.ts";
import { quote, rangeOf } from "./syntax.ts";
import { DataReader } from "./type-data.ts";
import { TypeData, alternatives, typesInside } from "./type-info.ts";
import type { Existence, Kind, Problem, Range, TypeInfo } from "./types.ts";
import {
    ChoiceContainer,
    Container,
    KIND_SAMPLES,
    Unknown,
    View,
    fits,
    isDeclared,
    isPrimitive,
    lookup,
    namesIn,
    type Budget,
    type ReadValue,
    type Type,
} from "./values.ts";

// --- Comparing a value with a type

/** Something in a value that does not match its type. */
export type Finding = Mismatch & {
    spot: Spot;
    /** Whether it is about the key, because it is missing or should not be there. */
    isAboutKey: boolean;
    isMissing: boolean;
    /**
     * Whether it may not be wrong after all, because that depends on a condition or on whether a
     * declaration is right.
     */
    isAssumed: boolean;
    /** What was compared, which is only a part of the value if that is one of a few. */
    compared: Compared;
};

/** A value and what it has to match. `path` is where it is in the whole value. */
type Compared = {
    value: ReadValue;
    type: BlockValue;
    path: Path;
    start: Partial<Spot> | undefined;
};

/** Finds everything in a value that does not match a type, the certain ones first. */
export function check(
    module: Module,
    value: ReadValue,
    { data: type }: Type,
    budget: Budget,
    start?: Origin,
): Finding[] {
    const { certain, possible } = new Checker(module, budget).check({
        value,
        type,
        path: [],
        start,
    });
    return [...certain, ...possible];
}

/** What does not match, and what may not. */
type Findings = { certain: Finding[]; possible: Finding[] };

class Checker {
    #module: Module;
    #budget: Budget;
    /** The primitives that are known to match a type. */
    #matching = new Map<BlockValue, Set<ReadValue>>();

    constructor(module: Module, budget: Budget) {
        this.#module = module;
        this.#budget = budget;
    }

    check(compared: Compared): Findings {
        const { value, type } = compared;
        const reader = new DataReader(this.#budget);
        const data = reader.read(value);
        const certain = findMismatches(data, type, reader)
            .flatMap((found) => refine(found, data, type, reader))
            .map((mismatch) => this.#locate(mismatch, compared, false));
        const possible: Finding[] = [];
        for (const { path, block } of reader.partial) {
            certain.push(...this.#findMissing(path, block, compared));
        }
        for (const { path, value: unknown } of reader.unknown) {
            const found = this.#checkUnknown(path, unknown, compared);
            certain.push(...found.certain);
            possible.push(...found.possible);
        }
        for (const { path, block, name } of reader.optional) {
            for (const inner of typesAlong(type, path)) {
                // It is checked as if it was the only key, because nothing is known about others.
                const only = { ...this.#part(path, compared), value: pick(block, name) };
                const found = this.check({ ...only, type: inner.data });
                possible.push(
                    ...[...found.certain, ...found.possible].filter(
                        (finding) => finding.path.length > only.path.length,
                    ),
                );
            }
        }
        return { certain, possible: possible.map(assume) };
    }

    /** Checks a value that is one of a few, or of which only the kind is known. */
    #checkUnknown(path: Path, value: Unknown | View, compared: Compared): Findings {
        const types = typesAlong(compared.type, path);
        if (value instanceof Unknown) {
            const wrong = checkKinds(types, path, value.kinds);
            if (wrong.length > 0) {
                return {
                    certain: wrong.map((mismatch) =>
                        this.#locate(mismatch, compared, isDeclared(value)),
                    ),
                    possible: [],
                };
            }
        }
        const { options, isComplete: hasAll } = listOptions(value);
        if (types.length === 0 || options.length === 0 || this.#allMatch(options, types)) {
            return { certain: [], possible: [] };
        }
        const start = this.#part(path, compared);
        const found = types.flatMap((inner) =>
            options.map((option) => {
                const branch = findBranch(this.#module, start.start?.expression, option);
                return this.check({
                    value: option,
                    type: inner.data,
                    path: start.path,
                    start: branch ? { ...start.start, ...branch, key: undefined } : start.start,
                });
            }),
        );
        const isCertain =
            hasAll && found.length > 0 && found.every(({ certain }) => certain.length > 0);
        const certain = found.flatMap((each) => each.certain);
        const possible = found.flatMap((each) => each.possible);
        return isCertain
            ? { certain, possible }
            : { certain: [], possible: [...certain, ...possible] };
    }

    /**
     * Whether all of the values are primitives that match, which most of them do. The same ones are
     * often compared many times, such as for every item of an array.
     */
    #allMatch(options: readonly ReadValue[], types: readonly TypeInfo[]): boolean {
        return types.every(({ data }) => {
            let known = this.#matching.get(data);
            if (known === undefined) {
                known = new Set();
                this.#matching.set(data, known);
            }
            for (const option of options) {
                if (!isPrimitive(option)) {
                    return false;
                }
                if (!known.has(option)) {
                    if (findMismatches(option, data).length > 0) {
                        return false;
                    }
                    known.add(option);
                }
            }
            return true;
        });
    }

    /** Finds the keys that a block certainly does not have, although it may have others. */
    #findMissing(path: Path, block: View, compared: Compared): Finding[] {
        return typesAlong(compared.type, path).flatMap((type) =>
            type.kind !== "block"
                ? []
                : type.keys
                      .filter(
                          ({ name, isOptional }) =>
                              !isOptional && lookup(block, { type: "key", name }).exists === "no",
                      )
                      .map(({ name }) =>
                          this.#locate(
                              { path: [...path, name], expected: "a value", found: "nothing" },
                              compared,
                              false,
                          ),
                      ),
        );
    }

    /** @returns Where a part of what is compared is */
    #part(inner: Path, { value, path, start }: Compared): Pick<Compared, "path" | "start"> {
        return {
            path: [...path, ...inner],
            start: inner.length === 0 ? start : spotOf(this.#module, value, inner, start),
        };
    }

    #locate(mismatch: Mismatch, compared: Compared, isAssumed: boolean): Finding {
        const { path, expected, found } = mismatch;
        const isMissing = expected === "a value" && found === "nothing" && path.length > 0;
        const place = isMissing ? path.slice(0, -1) : path;
        return Object.assign(mismatch, {
            path: [...compared.path, ...path],
            spot: spotOf(this.#module, compared.value, place, compared.start),
            isAboutKey: isMissing || expected === "nothing",
            isMissing,
            isAssumed,
            compared,
        });
    }
}

/** @param start Where the value is, if it is only a part of something */
function spotOf(
    module: Module,
    value: ReadValue,
    path: Path,
    start: Partial<Spot> | undefined,
): Spot {
    const spot = {
        expression: undefined,
        statement: undefined,
        key: undefined,
        elsewhere: undefined,
        ...start,
    };
    return value instanceof View ? locateValue(module, value, path, spot) : spot;
}

function assume(finding: Finding): Finding {
    finding.isAssumed = true;
    return finding;
}

/** @returns A block with one of the keys of another one, which can have others */
function pick(view: View, name: string): View {
    const block = new Container("block");
    block.isOpen = true;
    const segment = toSegment(name);
    const { write, value } = lookup(view, segment);
    if (write !== undefined) {
        block.write(segment, { ...write, value, exists: "yes" });
    }
    return new View(block, view.time);
}

/** @returns The values that one can be, and whether it is certainly one of them */
function listOptions(value: Unknown | View): { options: ReadValue[]; isComplete: boolean } {
    if (value instanceof View) {
        const { container } = value;
        const options = container instanceof ChoiceContainer ? container.options : [];
        return { options: options.map(({ view }) => view), isComplete: true };
    }
    const { primitives, containers = [], hasContainers = false } = value.choice ?? {};
    return {
        options: [...(primitives ?? []), ...containers.map(({ view }) => view)],
        isComplete: primitives !== undefined && hasContainers,
    };
}

/** @returns The branch of a resolver that has a value */
function findBranch(
    module: Module,
    expression: Spot["expression"],
    value: ReadValue,
): Pick<Spot, "expression"> | undefined {
    if (expression?.type !== "resolver") {
        return undefined;
    }
    for (const { value: node } of expression.branches) {
        const inner = findBranch(module, node, value);
        if (inner !== undefined) {
            return inner;
        }
        const result = module.results.get(node)?.value ?? ("value" in node ? node.value : null);
        const isFound =
            value instanceof View
                ? value.container === (result instanceof View ? result.container : result)
                : value instanceof FloatValue
                  ? value.value === result
                  : value === result;
        if (isFound) {
            return { expression: node };
        }
    }
    return undefined;
}

/**
 * Finds out more about a value that matches no branch of a union, if everything else in it says
 * which branch it is meant for, such as a `kind`.
 */
function refine(
    mismatch: Mismatch,
    data: BconfValue,
    type: BlockValue,
    reader: DataReader,
): readonly Mismatch[] {
    const { path, expected } = mismatch;
    if (expected !== "a value that matches one of the types") {
        return [mismatch];
    }
    const [union, ...others] = typesAlong(type, path);
    const value = path.reduce<BconfValue | undefined>(
        (inner, part) =>
            typeof part === "number"
                ? (inner as BconfValue[])[part]
                : (inner as BlockValue).get(part),
        data,
    );
    if (union?.kind !== "union" || others.length > 0 || value === undefined) {
        return [mismatch];
    }
    const [branch, ...rest] = alternatives(union).filter((other) =>
        isMeantFor(value, other, reader),
    );
    if (branch === undefined || rest.length > 0) {
        return [mismatch];
    }
    const found = findMismatches(value, branch.data, reader).flatMap((inner) =>
        refine(inner, value, branch.data, reader),
    );
    return found.length === 0
        ? [mismatch]
        : found.map((inner) => Object.assign(inner, { path: [...path, ...inner.path] }));
}

/** @returns Whether no key which has only a few allowed values has another one */
export function isMeantFor(
    value: BconfValue,
    type: TypeInfo,
    options: Pick<DataReader, "isUnknown" | "isPartial">,
): boolean {
    return (
        value instanceof Map &&
        type.kind === "block" &&
        type.keys.every(
            ({ name, type: { values, data } }) =>
                values === undefined ||
                !value.has(name) ||
                findMismatches(value.get(name) as BconfValue, data, options).length === 0,
        )
    );
}

function typesAlong(type: BlockValue, path: Path): readonly TypeInfo[] {
    return path.reduce<readonly TypeInfo[]>(
        (types, part) => types.flatMap((inner) => typesInside(inner, toSegment(part))),
        [new TypeData(type, true)],
    );
}

/**
 * Checks a value of which only the kind is known, such as the result of `env()`.
 *
 * @param path Where it is
 */
export function checkKinds(
    types: readonly TypeInfo[],
    path: Path,
    kinds: readonly Kind[],
): Mismatch[] {
    const [first = "null"] = kinds;
    return types
        .filter((inner) => !inner.kinds.some((kind) => kinds.includes(kind)))
        .flatMap(({ data }) => findMismatches(KIND_SAMPLES[first], data).slice(0, 1))
        .map(({ expected }) => ({ path: [...path], expected, found: describeKinds(kinds) }));
}

// --- Schemas

/** An `@schema`, and the block that it is in. */
export type SchemaRecord = {
    container: Container;
    type: Type;
    /** What to mark if there is nothing better, which is the name of the directive. */
    range: Range;
    /** Whether the document certainly gets there. */
    isReached: Existence;
};

/**
 * Checks the blocks with a schema as they are at the end of the file.
 *
 * @param mayExist Whether a key could be in text that is not valid
 */
export function checkSchemas(
    module: Module,
    budget: Budget,
    mayExist: (name: string) => boolean,
): Problem[] {
    const problems: Problem[] = [];
    for (const { container, type, range: directive, isReached } of module.schemas) {
        if (isReached === "no") {
            continue;
        }
        const view = new View(container, module.end);
        for (const finding of check(module, view, type, budget)) {
            const { spot, isAboutKey, isMissing, isAssumed, path } = finding;
            if (isMissing && mayExist(String(path.at(-1)))) {
                continue;
            }
            const problem: Problem = {
                severity: "error",
                ...((isAssumed || isReached === "maybe") && { isConditional: true }),
                code: "eval.schema-mismatch",
                reason: describeMismatch(finding),
                range: rangeOfSpot(module, spot, isAboutKey ? "key" : "value") ?? directive,
                related: relatedTo(spot),
            };
            if (problems.length < MAX_SUGGESTIONS) {
                if (isMissing) {
                    suggestKey(problem, finding, module);
                } else {
                    suggestValue(problem, finding, module);
                }
            }
            problems.push(problem);
        }
        problems.push(...findDeprecated(module, view, type.data, budget));
    }
    // A value can be in several blocks that have a schema.
    const seen = new Set<string>();
    return problems.filter(({ reason, range: { from, to } }) => {
        const key = `${from} ${to} ${reason}`;
        const isNew = !seen.has(key);
        seen.add(key);
        return isNew;
    });
}

/** Adds the key that a missing one may be written as by mistake. */
function suggestKey(
    problem: Problem,
    { path, compared: { value: view, type, path: start } }: Finding,
    module: Module,
): void {
    const place = path.slice(start.length, -1);
    const name = path.at(-1);
    let block: ReadValue = view;
    for (const part of place) {
        const segment = toSegment(part);
        if (!(block instanceof View) || !fits(segment, block)) {
            return;
        }
        block = lookup(block, segment).value;
    }
    if (
        !(block instanceof View && view instanceof View) ||
        typeof name !== "string" ||
        !isPlain(name)
    ) {
        return;
    }
    const types = typesAlong(type, place).flatMap(alternatives);
    const known = new Set(types.flatMap(({ keys }) => keys.map((key) => key.name)));
    const similar = closest(
        name,
        namesIn(block, "key").filter((other) => !known.has(other)),
    );
    if (similar === undefined) {
        return;
    }
    const spot = locateValue(module, view, [...place, similar]);
    const range = spot.elsewhere === undefined ? spot.key : undefined;
    if (range !== undefined && module.syntax.source.slice(range.from, range.to) === similar) {
        problem.advice = `Is ${quote(similar)} a typing mistake?`;
        problem.related.push({ reason: `${quote(similar)} is here`, range });
        problem.fixes = [{ title: `Rename ${similar} to ${name}`, edits: [{ range, text: name }] }];
    }
}

/** Adds the string that was probably meant, if only a few are allowed. */
function suggestValue(
    problem: Problem,
    { path, spot: { expression, elsewhere }, compared }: Finding,
    { syntax: { source } }: Module,
): void {
    const [chunk, ...others] = expression?.type === "string" ? expression.chunks : [];
    if (chunk?.type !== "textChunk" || others.length > 0 || elsewhere !== undefined) {
        return;
    }
    const allowed = typesAlong(compared.type, path.slice(compared.path.length))
        .flatMap(({ values = [] }) => values)
        .filter((value) => typeof value === "string");
    const similar = closest(source.slice(chunk.start, chunk.end), allowed);
    if (similar !== undefined && isPlain(similar)) {
        suggest(problem, similar, rangeOf(chunk));
    }
}

// --- Deprecated values

const hasDeprecatedParts = new WeakMap<BlockValue, boolean>();

/** @returns Whether a type or a type in it is deprecated, which most of them are not */
function mentionsDeprecated(data: BconfValue): boolean {
    if (Array.isArray(data)) {
        return data.some(mentionsDeprecated);
    }
    if (!(data instanceof Map)) {
        return false;
    }
    const known = hasDeprecatedParts.get(data);
    if (known !== undefined) {
        return known;
    }
    const found =
        data.get("deprecated") === true || Array.from(data.values()).some(mentionsDeprecated);
    hasDeprecatedParts.set(data, found);
    return found;
}

function findDeprecated(
    module: Module,
    whole: ReadValue,
    type: BlockValue,
    budget: Budget,
    start?: Partial<Spot>,
): Problem[] {
    if (!mentionsDeprecated(type)) {
        return [];
    }
    const reader = new DataReader(budget);
    const problems: Problem[] = [];
    const report = (path: Path, { description }: TypeInfo, value?: BconfValue): void => {
        const spot = spotOf(module, whole, path, start);
        const range = rangeOfSpot(module, spot, value === undefined ? "key" : "value");
        if (range !== undefined && spot.elsewhere === undefined) {
            const name = quote(value === undefined ? path.at(-1) : value);
            const reason = `${name} is deprecated${description === undefined ? "" : `: ${description}`}`;
            problems.push({
                severity: "hint",
                code: "lint.deprecated",
                reason,
                range,
                related: [],
            });
        }
    };
    const visit = (value: BconfValue, outer: TypeInfo, path: Path): void => {
        if (!mentionsDeprecated(outer.data)) {
            return;
        }
        if (outer.isDeprecated && typeof path.at(-1) === "string") {
            report(path, outer);
            return;
        }
        if (reader.isUnknown(value)) {
            return;
        }
        if (outer.kind === "union") {
            const matching = outer.branches.filter(
                (branch) => findMismatches(value, branch.data, reader).length === 0,
            );
            const [first] = matching;
            if (first !== undefined && matching.every(({ isDeprecated }) => isDeprecated)) {
                report(
                    path,
                    first,
                    value instanceof Map || Array.isArray(value) ? undefined : value,
                );
            } else if (first !== undefined && matching.length === 1) {
                visit(value, first, path);
            }
        } else if (value instanceof Map) {
            for (const [name, item] of value) {
                outer.typesOf(name).forEach((inner) => visit(item, inner, [...path, name]));
            }
        } else if (Array.isArray(value)) {
            for (const [index, item] of value.entries()) {
                const inner = outer.itemType(index);
                if (inner !== undefined) {
                    visit(item, inner, [...path, index]);
                }
            }
        }
    };
    visit(reader.read(whole), new TypeData(type, true), []);
    for (const { path, value } of reader.unknown) {
        const place = spotOf(module, whole, path, start);
        for (const { data } of typesAlong(type, path)) {
            for (const option of listOptions(value).options) {
                const branch = findBranch(module, place.expression, option);
                const inner = branch ? { ...place, ...branch, key: undefined } : place;
                problems.push(...findDeprecated(module, option, data, budget, inner));
            }
        }
    }
    return problems;
}
