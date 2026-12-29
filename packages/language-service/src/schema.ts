// Compares values with types: a block with its `@schema`, and the arguments of declared functions.
// `bconfjs` does the comparing, and this finds what in the document each mismatch is about.

import type { BlockValue, Value as BconfValue } from "bconfjs";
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
import type { Kind, Problem, Range, TypeInfo } from "./types.ts";
import {
    KIND_SAMPLES,
    View,
    fits,
    isDeclared,
    lookup,
    namesIn,
    type Budget,
    type Container,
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
    /** Whether it is only wrong if a declaration is right. */
    isAssumed: boolean;
};

/** Finds everything in a value that certainly does not match a type. */
export function check(
    module: Module,
    value: ReadValue,
    { data: type }: Type,
    budget: Budget,
    start?: Origin,
): Finding[] {
    const reader = new DataReader(budget);
    const data = reader.read(value);
    const mismatches = findMismatches(data, type, reader).flatMap((found) =>
        refine(found, data, type, reader),
    );
    const assumed = new Set<Mismatch>();
    for (const { path, value: unknown } of reader.unknown) {
        for (const mismatch of checkKinds(type, path, unknown.kinds)) {
            mismatches.push(mismatch);
            if (isDeclared(unknown)) {
                assumed.add(mismatch);
            }
        }
    }
    return mismatches.map((mismatch) => {
        const { path, expected, found } = mismatch;
        const isMissing = expected === "a value" && found === "nothing" && path.length > 0;
        const place = isMissing ? path.slice(0, -1) : path;
        return Object.assign(mismatch, {
            spot:
                value instanceof View
                    ? locateValue(module, value, place, start)
                    : {
                          expression: undefined,
                          statement: undefined,
                          ...start,
                          key: undefined,
                          elsewhere: undefined,
                      },
            isAboutKey: isMissing || expected === "nothing",
            isMissing,
            isAssumed: assumed.has(mismatch),
        });
    });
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

/** Checks a value of which only the kind is known, such as the result of `env()`. */
export function checkKinds(type: BlockValue, path: Path, kinds: readonly Kind[]): Mismatch[] {
    const [first = "null"] = kinds;
    return typesAlong(type, path)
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
    isReached: boolean;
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
        if (!isReached) {
            continue;
        }
        const view = new View(container, module.end);
        for (const finding of check(module, view, type, budget)) {
            const { spot, isAboutKey, isMissing, isAssumed, path } = finding;
            if (isMissing && mayExist(String(path.at(-1)))) {
                continue;
            }
            const problem: Problem = {
                severity: isAssumed ? "warning" : "error",
                code: "eval.schema-mismatch",
                reason: describeMismatch(finding),
                range: rangeOfSpot(module, spot, isAboutKey ? "key" : "value") ?? directive,
                related: relatedTo(spot),
            };
            if (problems.length < MAX_SUGGESTIONS) {
                if (isMissing) {
                    suggestKey(problem, finding, module, view, type);
                } else {
                    suggestValue(problem, finding, module, type);
                }
            }
            problems.push(problem);
        }
        problems.push(...findDeprecated(module, view, type, budget));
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
    { path }: Finding,
    module: Module,
    view: View,
    { data }: Type,
): void {
    const place = path.slice(0, -1);
    const name = path.at(-1);
    let block: ReadValue = view;
    for (const part of place) {
        const segment = toSegment(part);
        if (!(block instanceof View) || !fits(segment, block)) {
            return;
        }
        block = lookup(block, segment).value;
    }
    if (!(block instanceof View) || typeof name !== "string" || !isPlain(name)) {
        return;
    }
    const types = typesAlong(data, place).flatMap(alternatives);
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
        problem.reason += `. Is ${quote(similar)} a typing mistake?`;
        problem.related.push({ reason: `${quote(similar)} is here`, range });
        problem.fixes = [{ title: `Rename ${similar} to ${name}`, edits: [{ range, text: name }] }];
    }
}

/** Adds the string that was probably meant, if only a few are allowed. */
function suggestValue(
    problem: Problem,
    { path, spot: { expression, elsewhere } }: Finding,
    { syntax: { source } }: Module,
    { data }: Type,
): void {
    const [chunk, ...others] = expression?.type === "string" ? expression.chunks : [];
    if (chunk?.type !== "textChunk" || others.length > 0 || elsewhere !== undefined) {
        return;
    }
    const allowed = typesAlong(data, path)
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
    view: View,
    { data: type }: Type,
    budget: Budget,
): Problem[] {
    if (!mentionsDeprecated(type)) {
        return [];
    }
    const reader = new DataReader(budget);
    const problems: Problem[] = [];
    const report = (path: Path, { description }: TypeInfo, value?: BconfValue): void => {
        const spot = locateValue(module, view, path);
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
        if (reader.isUnknown(value) || !mentionsDeprecated(outer.data)) {
            return;
        }
        if (outer.isDeprecated && typeof path.at(-1) === "string") {
            report(path, outer);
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
    visit(reader.read(view), new TypeData(type, true), []);
    return problems;
}
