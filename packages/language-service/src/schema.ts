// Compares values with types: a block with its `@schema`, and the arguments of declared functions.
// `bconfjs` does the comparing, and this finds what in the document each mismatch is about. The
// messages are written from the type and the value, and not from the words of `bconfjs`.

import { BlockValue, FloatValue, typeOf, type Value as BconfValue } from "bconfjs";
import { findMismatches, type Mismatch } from "bconfjs/tooling";
import { insertStatements, createRemovalFix, writePlaceholder } from "./fixes.ts";
import {
    locateValue,
    rangeOfSpot,
    relatedTo,
    partToSegment,
    type Origin,
    type Path,
    type Spot,
} from "./locate.ts";
import type { Module } from "./state.ts";
import { MAX_SUGGESTIONS, findIntendedName, isPlain, addSuggestion } from "./suggest.ts";
import { writeKeyPath, quoteForMessage, rangeOf } from "./syntax.ts";
import { DataReader, hasEntry, isKind } from "./type-data.ts";
import { TypeData, listUnionTypes, detailsTypeOf, typesInside } from "./type-info.ts";
import type { Existence, Fix, Kind, Problem, Range, TypeInfo, TypeKind } from "./types.ts";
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
import {
    expectedButFound,
    listNames,
    quoteWritten,
    writeCounts,
    writeExpected,
    writeFoundData,
    writeKinds,
    writeOptions,
    writeData,
} from "./write.ts";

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
    /** The type that the path from `from` on is in. */
    scope: { type: BlockValue; from: number };
    /** What `compared` has as data. */
    data: BconfValue;
    /** What `findMismatches` needs to leave out what is not known. */
    reader: DataReader;
    /** The kinds of the value, if only those are known. */
    kinds?: readonly Kind[];
    /** For a key which says what branch of a union a block is, the values that one has. */
    allowed?: readonly BconfValue[];
};

/** A mismatch of `bconfjs`, and what is known about it in addition. */
type Refined = Mismatch & {
    /** The type that the path from `depth` on is in, if it is not the whole type. */
    scope?: { type: BlockValue; depth: number };
    kinds?: readonly Kind[];
    allowed?: readonly BconfValue[];
};

/** A value and what it has to match. `path` is where it is in the whole value. */
type Compared = {
    value: ReadValue;
    type: BlockValue;
    path: Path;
    start: Partial<Spot> | undefined;
};

/** Finds everything in a value that does not match a type, the certain ones first. */
export function compareWithType(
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

type Known = Pick<Finding, "data" | "reader">;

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
        const known = { data, reader };
        const certain = findMismatches(data, type, reader)
            .flatMap((found) => refine(found, data, type, reader))
            .map((mismatch) => this.#locate(mismatch, compared, known, false));
        const possible: Finding[] = [];
        for (const { path, block } of reader.partial) {
            certain.push(...this.#findMissing(path, block, compared, known));
        }
        for (const { path, value: unknown } of reader.unknown) {
            const found = this.#checkUnknown(path, unknown, compared, known);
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
    #checkUnknown(path: Path, value: Unknown | View, compared: Compared, known: Known): Findings {
        const types = typesAlong(compared.type, path);
        if (value instanceof Unknown) {
            const wrong = checkKinds(types, path, value.kinds);
            if (wrong.length > 0) {
                return {
                    certain: wrong.map((mismatch) =>
                        this.#locate(mismatch, compared, known, isDeclared(value)),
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
    #findMissing(path: Path, block: View, compared: Compared, known: Known): Finding[] {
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
                              known,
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

    #locate(mismatch: Refined, compared: Compared, known: Known, isAssumed: boolean): Finding {
        const { path, expected: wanted, found, scope } = mismatch;
        const isMissing = wanted === "a value" && found === "nothing" && path.length > 0;
        const place = isMissing ? path.slice(0, -1) : path;
        return Object.assign(mismatch, known, {
            path: [...compared.path, ...path],
            scope: {
                type: scope?.type ?? compared.type,
                from: compared.path.length + (scope?.depth ?? 0),
            },
            spot: spotOf(this.#module, compared.value, place, compared.start),
            isAboutKey: isMissing || wanted === "nothing",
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
    const segment = partToSegment(name);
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
 * which branch it is meant for, such as a `kind`, or if it has a value for that which none has.
 */
function refine(
    mismatch: Mismatch,
    data: BconfValue,
    type: BlockValue,
    reader: DataReader,
): readonly Refined[] {
    const { path, expected: wanted } = mismatch;
    if (wanted !== "a value that matches one of the types") {
        return [mismatch];
    }
    const [union, ...others] = typesAlong(type, path);
    const value = dataAt(data, path);
    if (union?.kind !== "union" || others.length > 0 || value === undefined) {
        return [mismatch];
    }
    const branches = listUnionTypes(union);
    const [branch, ...rest] = branches.filter((other) => isMeantFor(value, other, reader));
    if (branch === undefined) {
        const key = findDiscriminant(value, branches, reader);
        return key === undefined
            ? [mismatch]
            : [{ ...mismatch, ...key, path: [...path, key.name] }];
    }
    if (rest.length > 0) {
        return [mismatch];
    }
    const found = findMismatches(value, branch.data, reader).flatMap((inner) =>
        refine(inner, value, branch.data, reader),
    );
    return found.length === 0
        ? [mismatch]
        : found.map((inner: Refined) =>
              Object.assign(inner, {
                  path: [...path, ...inner.path],
                  scope: {
                      type: inner.scope?.type ?? branch.data,
                      depth: path.length + (inner.scope?.depth ?? 0),
                  },
              }),
          );
}

/** @returns The key whose value no branch of a union has, and the values that they have for it */
function findDiscriminant(
    value: BconfValue,
    branches: readonly TypeInfo[],
    options: Pick<DataReader, "isUnknown" | "isPartial">,
): { name: string; allowed: readonly BconfValue[] } | undefined {
    const blocks = branches.filter(({ kind }) => kind === "block");
    if (!(value instanceof Map) || blocks.length === 0) {
        return undefined;
    }
    for (const [name, found] of value) {
        const types = blocks.map((block) => block.keys.find((key) => key.name === name)?.type);
        const isMismatch = types.every(
            (type) =>
                type?.values !== undefined && findMismatches(found, type.data, options).length > 0,
        );
        if (isMismatch) {
            return { name, allowed: types.flatMap((type) => type?.values ?? []) };
        }
    }
    return undefined;
}

function dataAt(data: BconfValue, path: Path): BconfValue | undefined {
    return path.reduce<BconfValue | undefined>(
        (inner, part) =>
            typeof part === "number"
                ? (inner as BconfValue[] | undefined)?.[part]
                : (inner as BlockValue | undefined)?.get?.(part),
        data,
    );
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
        (types, part) => types.flatMap((inner) => typesInside(inner, partToSegment(part))),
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
): Refined[] {
    const [first = "null"] = kinds;
    return types
        .filter((inner) => !inner.kinds.some((kind) => kinds.includes(kind)))
        .flatMap(({ data }) => findMismatches(KIND_SAMPLES[first], data).slice(0, 1))
        .map((mismatch) => Object.assign(mismatch, { path: [...path], kinds }));
}

// --- Messages

/** @returns What the path of a finding has to match */
function typesOfFinding({ scope, path }: Finding): readonly TypeInfo[] {
    return typesAlong(scope.type, path.slice(scope.from));
}

/** Whether it is about a key that a strict block type does not have. */
export function isUnknownKey(finding: Finding): boolean {
    const { expected: wanted, scope, path } = finding;
    return (
        wanted === "nothing" &&
        typesOfFinding(finding).length === 0 &&
        typesAlong(scope.type, path.slice(scope.from, -1)).some(({ kind }) => kind === "block")
    );
}

/** @returns The message for a value of which only the kinds are known */
export function describeWrongKind(types: readonly TypeInfo[], kinds: readonly Kind[]): string {
    const type = types.find((inner) => !inner.kinds.some((kind) => kinds.includes(kind)));
    return expectedButFound(
        quoteForMessage(writeExpected(type ?? (types[0] as TypeInfo))),
        quoteForMessage(writeKinds(kinds)),
    );
}

/** @returns Why data does not match a type, which it is certain that it does not */
function describeData(type: TypeInfo, value: BconfValue, subject: string): string {
    const found = writeFoundData(value);
    const wrong = (what: string, instead = found): string =>
        expectedButFound(`${what}${subject}`, instead);
    const { data, kind } = type;
    const values = data.get("values");
    if (Array.isArray(values) && values.length > 0) {
        return wrong(quoteWritten(writeOptions(values)));
    }
    const isOfKind = type.kinds.includes(typeOf(value));
    const min = data.get("min");
    const max = data.get("max");
    if (isOfKind && typeof value === "string" && kind === "string") {
        return wrong(writeCounts(min, max, "character"), String(Array.from(value).length));
    }
    if (isOfKind && (kind === "int" || kind === "float" || kind === "number")) {
        const [low, high] = [min, max].map((limit) =>
            limit === undefined || limit === null ? undefined : writeData(limit),
        );
        if (low !== undefined && high !== undefined) {
            return wrong(low === high ? quoteForMessage(low) : `a number from ${low} to ${high}`);
        }
        return wrong(`a number of ${low === undefined ? `at most ${high}` : `at least ${low}`}`);
    }
    if (Array.isArray(value) && kind === "array") {
        const items = (data.get("items") ?? []) as BconfValue[];
        const low = Math.max(Number(min ?? 0), items.length);
        const high = data.get("contents") === null ? items.length : max;
        return wrong(writeCounts(low === 0 ? undefined : low, high, "item"), String(value.length));
    }
    if (value instanceof Map && kind === "block") {
        return wrong(writeCounts(min, max, "key"), String(value.size));
    }
    return wrong(quoteForMessage(writeExpected(type)));
}

/**
 * @param type The data of something that is meant to be a type
 * @returns Why it is not a valid one. What `bconfjs` says is only used for what has no message
 *   here.
 */
export function describeInvalid(
    type: BconfValue,
    { path, expected: wanted }: Pick<Mismatch, "path" | "expected">,
): string {
    const value = dataAt(type, path);
    const parent = dataAt(type, path.slice(0, -1));
    const name = path.at(-1);
    const kind = parent instanceof Map ? parent.get("kind") : undefined;
    if (typeof name === "string" && kind !== undefined && !hasEntry(kind, name)) {
        return `Unknown detail ${quoteForMessage(name)} of ${writeFoundData(kind).replaceAll('"', "")}`;
    }
    if (value === undefined) {
        return `Missing key ${quoteForMessage(name ?? "kind")}`;
    }
    const inStructure = describeStructure(value, parent, path);
    if (inStructure !== undefined) {
        return inStructure;
    }
    if (typeof name === "string" && typeof kind === "string") {
        const wrong = detailsTypeOf(kind as TypeKind)
            .typesOf(name)
            .find((detail) => findMismatches(value, detail.data).length > 0);
        if (wrong !== undefined) {
            return describeData(wrong, value, "");
        }
    }
    // A `default`, an example or an allowed value has to match the type that it is in.
    for (const [detail, skipped] of [
        ["default", 1],
        ["examples", 2],
        ["values", 2],
    ] as const) {
        const at = path.lastIndexOf(detail);
        const outer = at === -1 ? undefined : dataAt(type, path.slice(0, at));
        // Without them, because the type is not valid with them.
        const bare =
            outer instanceof BlockValue
                ? new BlockValue(
                      Array.from(outer).filter(
                          ([entry]) => !["default", "examples", "values"].includes(entry),
                      ),
                  )
                : undefined;
        const [inner] = bare ? typesAlong(bare, path.slice(at + skipped)) : [];
        if (inner !== undefined) {
            return describeData(inner, value, "");
        }
    }
    return expectedButFound(wanted, writeFoundData(value));
}

/** @returns Why a part of the data of a type is wrong that no type describes */
function describeStructure(
    value: BconfValue,
    parent: BconfValue | undefined,
    path: Path,
): string | undefined {
    const [name, list] = [path.at(-1), path.at(-2)];
    if (name === "kind" && !(typeof value === "string" && isKind(value))) {
        const found = writeFoundData(value);
        return typeof value === "string"
            ? `Unknown kind of type ${found}`
            : expectedButFound("`string`", found);
    }
    if (name === "optional" && Array.isArray(value) && parent instanceof Map) {
        const keys = parent.get("keys");
        const unlisted = value.find((key) => !(keys instanceof Map && keys.has(key as string)));
        const repeated = value.find((key, index) => value.indexOf(key) !== index);
        if (unlisted !== undefined) {
            return `Unknown key ${quoteForMessage(unlisted)}`;
        }
        return repeated === undefined ? undefined : `Duplicate item ${writeFoundData(repeated)}`;
    }
    if (list === "patterns" && value instanceof Map && value.has("key")) {
        return "Duplicate pattern";
    }
    const isText = Array.isArray(value) && value.every((part) => typeof part === "string");
    return name === "key" && path.at(-3) === "patterns" && isText
        ? "A pattern needs a type"
        : undefined;
}

/**
 * @param subject What the value is for, if the marked text does not say it
 * @returns The message for anything but a missing key
 */
function describeFinding(finding: Finding, subject: string): string {
    const { path, compared, kinds, allowed, reader, scope } = finding;
    const inner = path.slice(compared.path.length);
    const value = dataAt(finding.data, inner);
    if (isUnknownKey(finding)) {
        const name = subject === "" ? String(path.at(-1)) : writePath(path);
        return `Unknown key ${quoteForMessage(name)}`;
    }
    const types = typesOfFinding(finding);
    if (allowed !== undefined && value !== undefined) {
        const what = quoteWritten(writeOptions(allowed));
        return expectedButFound(`${what}${subject}`, writeFoundData(value));
    }
    if (kinds !== undefined) {
        return describeWrongKind(types, kinds).replace(", found", `${subject}, found`);
    }
    const wrong =
        value === undefined
            ? undefined
            : types.find((type) => findMismatches(value, type.data, reader).length > 0);
    if (wrong !== undefined && value !== undefined) {
        return describeData(wrong, value, subject);
    }
    // It matches its own type, so that it is something that the array around it does not allow.
    if (types.length > 0 && value !== undefined) {
        const isItem =
            typeof path.at(-1) === "number" &&
            typesAlong(scope.type, path.slice(scope.from, -1)).some(
                ({ data }) => data.get("unique") === true,
            );
        return isItem
            ? `Duplicate item ${writeFoundData(value)}`
            : expectedButFound(
                  `${quoteWritten(writeExpected(types[0] as TypeInfo))}${subject}`,
                  writeFoundData(value),
              );
    }
    // Something in a value that has to be a type is not right.
    for (let length = inner.length - 1; length >= 0; length -= 1) {
        const end = compared.path.length + length;
        const isType = typesAlong(scope.type, path.slice(scope.from, end)).some(
            ({ kind }) => kind === "type",
        );
        const type = isType ? dataAt(finding.data, inner.slice(0, length)) : undefined;
        if (type !== undefined) {
            return describeInvalid(type, { ...finding, path: inner.slice(length) });
        }
    }
    return expectedButFound(
        finding.expected,
        value === undefined ? "nothing" : writeFoundData(value),
    );
}

function writePath(path: Path): string {
    return writeKeyPath(path.map(partToSegment));
}

/** What is reported for one or more findings. */
export type Report = Pick<Problem, "reason" | "advice" | "range" | "related" | "fixes"> & {
    isAssumed: boolean;
};

/**
 * Turns findings into what is reported. The keys that one block is missing are one problem.
 *
 * @param fallback What to mark if there is nothing better
 * @param fixable How many of them can get a fix, because creating them takes a while
 */
export function reportFindings(
    module: Module,
    findings: readonly Finding[],
    fallback: Range,
    fixable: number,
): Report[] {
    const groups: Finding[][] = [];
    /** The missing keys of each block, by what was compared and where the block is in it. */
    const missing = new Map<ReadValue, Map<string, Finding[]>>();
    for (const finding of findings) {
        if (!finding.isMissing) {
            groups.push([finding]);
            continue;
        }
        const { compared, path, isAssumed } = finding;
        const blocks = missing.get(compared.value) ?? new Map<string, Finding[]>();
        missing.set(compared.value, blocks);
        const block = JSON.stringify([isAssumed, path.slice(0, -1)]);
        const group = blocks.get(block);
        if (group === undefined) {
            const created = [finding];
            blocks.set(block, created);
            groups.push(created);
        } else {
            group.push(finding);
        }
    }
    return groups.map((group, index) => toReport(module, group, fallback, index < fixable));
}

function toReport(
    module: Module,
    group: readonly Finding[],
    fallback: Range,
    isFixable: boolean,
): Report {
    const first = group[0] as Finding;
    const { spot, isAboutKey, isMissing, path } = first;
    const found = rangeOfSpot(module, spot, isAboutKey ? "key" : "value");
    // Whether the marked text is what the message is about.
    const isMarked =
        found !== undefined &&
        spot.elsewhere === undefined &&
        (isAboutKey || (spot.expression !== undefined && spot.isPart !== true));
    const result: Report = {
        reason: "",
        range: found ?? fallback,
        related: relatedTo(spot),
        isAssumed: group.some(({ isAssumed }) => isAssumed),
    };
    if (isMissing) {
        const keys = new Map(group.map((finding) => [String(finding.path.at(-1)), finding]));
        const names = [...keys.keys()].map((name) =>
            isMarked || path.length === 1 ? name : writePath([...path.slice(0, -1), name]),
        );
        const [type] = typesOfFinding(first);
        const written =
            type === undefined || names.length > 1
                ? ""
                : ` of type ${quoteWritten(writeExpected(type))}`;
        result.reason = `Missing key${names.length > 1 ? "s" : ""} ${listNames(names)}${written}`;
        if (isFixable) {
            fixMissing(result, [...keys.values()], module);
        }
        return result;
    }
    const subject = isMarked || path.length === 0 ? "" : ` for ${quoteForMessage(writePath(path))}`;
    result.reason = describeFinding(first, subject);
    if (isFixable) {
        if (isUnknownKey(first)) {
            fixUnknownKey(result, first, module);
        } else {
            suggestValue(result, first, module);
        }
    }
    return result;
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
    const deprecated = new Set<string>();
    let count = 0;
    for (const { container, type, range: directive, isReached } of module.schemas) {
        if (isReached === "no") {
            continue;
        }
        const view = new View(container, module.end);
        const findings = compareWithType(module, view, type, budget).filter(
            ({ isMissing, path }) => !isMissing || !mayExist(String(path.at(-1))),
        );
        const reports = reportFindings(module, findings, directive, MAX_SUGGESTIONS - count);
        count += reports.length;
        for (const { isAssumed, ...found } of reports) {
            problems.push({
                severity: "error",
                ...((isAssumed || isReached === "maybe") && { isConditional: true }),
                code: "eval.schema-mismatch",
                ...found,
            });
        }
        addDeprecations(module, view, type.data, budget, deprecated);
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

// --- Fixes

/** @returns The block that has a path, if a part of what was compared */
function blockAt(value: ReadValue, path: Path): View | undefined {
    let block: ReadValue = value;
    for (const part of path) {
        const segment = partToSegment(part);
        if (!(block instanceof View) || !fits(segment, block)) {
            return undefined;
        }
        block = lookup(block, segment).value;
    }
    return block instanceof View ? block : undefined;
}

/** @returns The keys that the types of a block at a path list */
function listedKeys({ scope, path }: Finding): Set<string> {
    const types = typesAlong(scope.type, path.slice(scope.from, -1)).flatMap(listUnionTypes);
    return new Set(types.flatMap(({ keys }) => keys.map((key) => key.name)));
}

/** Offers to rename a key that a missing one may be written as, and to add the missing ones. */
function fixMissing(result: Report, group: readonly Finding[], module: Module): void {
    const first = group[0] as Finding;
    const { compared, path, spot } = first;
    const { source, isUnclosed } = module.syntax;
    const place = path.slice(compared.path.length, -1);
    const block = blockAt(compared.value, place);
    if (block === undefined || isUnclosed) {
        return;
    }
    const fixes: Fix[] = [];
    const known = listedKeys(first);
    const others = namesIn(block, "key").filter((other) => !known.has(other));
    for (const finding of group) {
        const name = String(finding.path.at(-1));
        const similar = isPlain(name) ? findIntendedName(name, others) : undefined;
        if (similar === undefined || !(compared.value instanceof View)) {
            continue;
        }
        const found = locateValue(module, compared.value, [...place, similar]);
        const range = found.elsewhere === undefined ? found.key : undefined;
        if (range !== undefined && source.slice(range.from, range.to) === similar) {
            result.related.push({ reason: `${quoteForMessage(similar)} is here`, range });
            fixes.push({ title: `Rename ${similar} to ${name}`, edits: [{ range, text: name }] });
        }
    }

    // Only a block that is written here can be added to.
    const scope = [...module.scopes.values()].find(
        ({ container }) => container === block.container,
    );
    const isWritten =
        scope !== undefined &&
        spot.elsewhere === undefined &&
        (spot.expression === scope.node || (spot.expression === undefined && path.length === 1));
    if (isWritten) {
        const statements = group.flatMap((finding) => {
            const [type] = typesOfFinding(finding);
            const value = type && writePlaceholder(type);
            const name = writeKeyPath([{ type: "key", name: String(finding.path.at(-1)) }]);
            return value === undefined ? [] : `${name} = ${value}`;
        });
        const edit =
            statements.length === group.length
                ? insertStatements(source, scope.node, statements)
                : undefined;
        if (edit !== undefined) {
            const name = String(path.at(-1));
            const title = group.length === 1 ? `Add ${name}` : `Add ${group.length} missing keys`;
            fixes.push({ title, edits: [edit] });
        }
    }
    if (fixes.length > 0) {
        result.fixes = fixes;
    }
}

/** Offers the key that was probably meant, and to remove the one that should not be there. */
function fixUnknownKey(result: Report, finding: Finding, module: Module): void {
    const { compared, path, spot } = finding;
    const { source } = module.syntax;
    const { range } = result;
    const name = String(path.at(-1));
    const block = blockAt(compared.value, path.slice(compared.path.length, -1));
    if (spot.elsewhere !== undefined || block === undefined) {
        return;
    }
    const isHere = source.slice(range.from, range.to) === name;
    const names = new Set(namesIn(block, "key"));
    const similar = findIntendedName(
        name,
        [...listedKeys(finding)].filter((key) => !names.has(key)),
    );
    if (isHere && similar !== undefined && isPlain(similar)) {
        addSuggestion(result, similar);
    }

    // Removing it is only right if this is all that there is of the key.
    const uses = module.occurrences.filter(
        ({ segment }) => segment.type === "key" && segment.name === name,
    );
    const written = uses.find((use) => use.range.from === range.from);
    const id = written?.definition;
    const same = uses.filter(({ definition }) => definition?.range.from === id?.range.from);
    const assignment = module.assignments.find(({ node }) =>
        node.path.segments.some(({ start }) => start === range.from),
    );
    if (id !== undefined && same.length === 1 && assignment && !module.hasUnknownReads) {
        const statement = rangeOf(assignment.node);
        result.fixes = [
            ...(result.fixes ?? []),
            createRemovalFix(`Remove ${name}`, source, [statement]),
        ];
    }
}

/** Adds the string that was probably meant, if only a few are allowed. */
function suggestValue(result: Report, finding: Finding, { syntax: { source } }: Module): void {
    const { expression, elsewhere } = finding.spot;
    const [chunk, ...others] = expression?.type === "string" ? expression.chunks : [];
    if (chunk?.type !== "textChunk" || others.length > 0 || elsewhere !== undefined) {
        return;
    }
    const values = finding.allowed ?? typesOfFinding(finding).flatMap((type) => type.values ?? []);
    const similar = findIntendedName(
        source.slice(chunk.start, chunk.end),
        values.filter((value) => typeof value === "string"),
    );
    if (similar !== undefined && isPlain(similar)) {
        addSuggestion(result, similar, rangeOf(chunk));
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

/** Adds the uses of what a type says is deprecated. A value can be in several blocks with a schema. */
function addDeprecations(
    module: Module,
    whole: ReadValue,
    type: BlockValue,
    budget: Budget,
    /** The ranges of the ones that were found already. */
    seen: Set<string>,
    start?: Partial<Spot>,
): void {
    if (!mentionsDeprecated(type)) {
        return;
    }
    const reader = new DataReader(budget);
    const { deprecations } = module;
    /** @param value What to name, if that is not the last key of the path */
    const report = (path: Path, { description }: TypeInfo, value?: string): void => {
        const spot = spotOf(module, whole, path, start);
        const range = rangeOfSpot(module, spot, value === undefined ? "key" : "value");
        if (
            range !== undefined &&
            spot.elsewhere === undefined &&
            !seen.has(`${range.from} ${range.to}`)
        ) {
            seen.add(`${range.from} ${range.to}`);
            const name = value ?? String(path.at(-1));
            deprecations.push({ range, name, ...(description !== undefined && { description }) });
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
                    value instanceof Map || Array.isArray(value) ? undefined : String(value),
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
                addDeprecations(module, option, data, budget, seen, inner);
            }
        }
    }
}
