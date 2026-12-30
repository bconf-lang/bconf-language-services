// The built-in modifiers. `bconfjs` runs the ones that only take primitives. The others can give a
// result when only a part of a block or array is known, so they are written for that here.

import { BlockValue, typeOf, type FunctionContext, type ModifierFn } from "bconfjs";
import * as core from "bconfjs/core";
import type { Expression, ModifierNode, SpreadNode } from "bconfjs/tooling";
import { ALWAYS, NEVER, all, createCondition, not, some, type Condition } from "./conditions.ts";
import type { Evaluation } from "./evaluate.ts";
import { partAt } from "./locate.ts";
import type { Frame } from "./state.ts";
import { quoteForMessage } from "./syntax.ts";
import { KINDS } from "./type-info.ts";
import type { Kind, Parameter, ProblemCode, Signature } from "./types.ts";
import {
    ANYTHING,
    ChoiceContainer,
    Container,
    PRIMITIVES,
    Unknown,
    View,
    canBe,
    conditionOf,
    conditionOfEqual,
    isDeclared,
    shouldBe,
    createArray,
    isComplete,
    isPrimitive,
    join,
    keyOf,
    lookup,
    namesIn,
    narrowToKinds,
    placeIn,
    type Origin,
    type Alternative,
    type Budget,
    type Primitive,
    type StoredValue,
    type StatementRef,
    type Result,
} from "./values.ts";
import {
    expectedButFound,
    quoteWritten,
    writeFound,
    writeKinds,
    writeWrongCount,
    writeData,
} from "./write.ts";

const NUMBER: readonly Kind[] = ["int", "float"];

function parameter(
    name: string,
    kinds: readonly Kind[],
    opts?: Omit<Parameter, "name" | "kinds">,
): Parameter {
    return { name, kinds, ...opts };
}

/** The parameters, results and descriptions of the built-in modifiers, by name. */
export const BUILTIN_MODIFIERS: ReadonlyMap<string, Signature> = new Map(
    Object.entries({
        ref: {
            description:
                "A copy of the value at a key path, which starts at the root of the document. Fails if there is none.",
            parameters: [parameter("key", ["string"])],
            returns: KINDS,
        },
        defined: {
            description: "Whether there is a value at a key path. `null` counts as one.",
            parameters: [parameter("key", ["string"])],
            returns: ["boolean"],
        },
        env: {
            description:
                "An environment variable, or `fallback` if it is not set. Fails if it is not set and there is no fallback.",
            parameters: [
                parameter("name", ["string"]),
                parameter("fallback", ["string"], { isOptional: true }),
            ],
            returns: ["string"],
        },
        string: {
            description: "The argument as a string.",
            parameters: [parameter("arg", PRIMITIVES)],
            returns: ["string"],
        },
        number: {
            description:
                "The argument as a number. A string has to be written like a number in bconf, which decides the type. `true` is `1` and `false` is `0`.",
            parameters: [parameter("arg", ["string", "int", "float", "boolean"])],
            returns: NUMBER,
        },
        int: {
            description:
                "The argument as an integer. A float is truncated toward zero, and a string has to be written like an integer.",
            parameters: [parameter("arg", ["string", "int", "float", "boolean"])],
            returns: ["int"],
        },
        float: {
            description:
                "The argument as a float. A string has to be written like a number in bconf.",
            parameters: [parameter("arg", ["string", "int", "float", "boolean"])],
            returns: ["float"],
        },
        bool: {
            description:
                'The argument as a boolean. A string has to be `"true"` or `"false"`, `0` and `null` are `false`, and other numbers are `true`.',
            parameters: [parameter("arg", PRIMITIVES)],
            returns: ["boolean"],
        },
        eq: {
            description:
                "Whether the two are equal. An int and a float are compared by value, and blocks and arrays are never equal.",
            parameters: [parameter("a", KINDS), parameter("b", KINDS)],
            returns: ["boolean"],
        },
        lt: {
            description: "Whether `a` is less than `b`.",
            parameters: [parameter("a", NUMBER), parameter("b", NUMBER)],
            returns: ["boolean"],
        },
        gt: {
            description: "Whether `a` is greater than `b`.",
            parameters: [parameter("a", NUMBER), parameter("b", NUMBER)],
            returns: ["boolean"],
        },
        not: {
            description: "`true` if the argument is `false`, and the other way around.",
            parameters: [parameter("arg", ["boolean"])],
            returns: ["boolean"],
        },
        all: {
            description: "Whether every argument is `true`.",
            parameters: [parameter("args", ["boolean"], { isVariadic: true })],
            returns: ["boolean"],
        },
        some: {
            description: "Whether at least one argument is `true`.",
            parameters: [parameter("args", ["boolean"], { isVariadic: true })],
            returns: ["boolean"],
        },
        coalesce: {
            description: "The first argument that is not `null`. Fails if all of them are.",
            parameters: [parameter("args", KINDS, { isVariadic: true })],
            returns: KINDS.filter((kind) => kind !== "null"),
        },
        contains: {
            description:
                "Whether a string contains another one, or an array has an item that is equal to `value`.",
            parameters: [parameter("source", ["string", "array"]), parameter("value", KINDS)],
            returns: ["boolean"],
        },
        len: {
            description:
                "The number of code points in a string, or the number of items in an array.",
            parameters: [parameter("source", ["string", "array"])],
            returns: ["int"],
        },
        keys: {
            description: "The keys of a block, sorted. It has no variables.",
            parameters: [parameter("arg", ["block"])],
            returns: ["array"],
        },
        values: {
            description: "The values of a block, in the order of `keys()`.",
            parameters: [parameter("arg", ["block"])],
            returns: ["array"],
        },
        entries: {
            description:
                "A `[key, value]` array for each key of a block, in the order of `keys()`.",
            parameters: [parameter("arg", ["block"])],
            returns: ["array"],
        },
        trim: {
            description:
                'The string without whitespace at its ends. `side` is `"start"`, `"end"` or `"both"`, which is the default.',
            parameters: [
                parameter("arg", ["string"]),
                parameter("side", ["string"], { isOptional: true }),
            ],
            returns: ["string"],
        },
        lower: {
            description: "The string in lowercase.",
            parameters: [parameter("arg", ["string"])],
            returns: ["string"],
        },
        upper: {
            description: "The string in uppercase.",
            parameters: [parameter("arg", ["string"])],
            returns: ["string"],
        },
        min: {
            description: "The lowest argument, which keeps its type.",
            parameters: [parameter("args", NUMBER, { isVariadic: true })],
            returns: NUMBER,
        },
        max: {
            description: "The highest argument, which keeps its type.",
            parameters: [parameter("args", NUMBER, { isVariadic: true })],
            returns: NUMBER,
        },
        clamp: {
            description: "`value`, but not below `min` and not above `max`.",
            parameters: [
                parameter("value", NUMBER),
                parameter("min", NUMBER),
                parameter("max", NUMBER),
            ],
            returns: NUMBER,
        },
    }),
);

/** The modifiers that `bconfjs` runs. */
const FUNCTIONS: ReadonlyMap<string, ModifierFn> = new Map([
    ["env", core.env],
    // These only check their arguments here, because nothing can be looked up.
    ["ref", core.ref],
    ["defined", core.defined],
    ["string", core.string],
    ["number", core.number],
    ["int", core.int],
    ["float", core.float],
    ["bool", core.bool],
    ["eq", core.eq],
    ["lt", core.lt],
    ["gt", core.gt],
    ["not", core.not],
    ["all", core.all],
    ["some", core.some],
    ["coalesce", core.coalesce],
    ["contains", core.contains],
    ["len", core.len],
    ["keys", core.keys],
    ["values", core.values],
    ["entries", core.entries],
    ["trim", core.trim],
    ["lower", core.lower],
    ["upper", core.upper],
    ["min", core.min],
    ["max", core.max],
    ["clamp", core.clamp],
]);

/** The arguments whose position is known, and whether there are no others. */
export type Arguments = { results: readonly Result[]; isComplete: boolean };

type Context = Pick<FunctionContext, "node" | "env" | "fail">;

/** Thrown where a modifier fails. There is only one, because creating an error is slow. */
const FAILED = new Error("The call is wrong");

/** The modifiers that convert their argument, and what to. */
const CONVERSIONS: ReadonlyMap<string, string> = new Map([
    ["string", "string"],
    ["number", "number"],
    ["int", "int"],
    ["float", "float"],
    ["bool", "boolean"],
]);

/**
 * Says why a modifier of `bconfjs` failed, although its arguments have the right types.
 *
 * @returns The message and the argument that it is about, or `undefined` for what cannot fail
 */
function describeFailure(
    name: string,
    values: readonly StoredValue[],
): [string, number | undefined] | undefined {
    const [first = null, second = null, third] = values;
    const target = CONVERSIONS.get(name);
    if (target !== undefined) {
        return [`Cannot convert ${writeFound(first)} to ${quoteForMessage(target)}`, 0];
    }
    switch (name) {
        case "trim":
            return [expectedButFound('`"start" | "end" | "both"`', writeFound(second)), 1];
        case "clamp": {
            const max = isPrimitive(third ?? null) ? writeData(third as Primitive) : "`max`";
            return [
                expectedButFound(`a minimum of at most ${quoteWritten(max)}`, writeFound(second)),
                1,
            ];
        }
        case "coalesce":
            return ["Every argument is `null`", undefined];
        case "contains":
            return [expectedButFound("`string`", writeFound(second)), 1];
        default:
            return undefined;
    }
}

/** Calls a built-in modifier, and reports the call if it is wrong. */
export function callModifier(
    { module, reporter, state, budget }: Evaluation,
    node: ModifierNode,
    args: Arguments,
    frame: Frame,
): Result {
    const { name } = node;
    const signature = BUILTIN_MODIFIERS.get(name) as Signature;
    const values = args.results.map(({ value }) =>
        value instanceof Container ? state.view(value) : value,
    );
    const isKnown = args.isComplete && !values.some((value) => value instanceof Unknown);
    // The modifiers only use these parts of a context. The environment is never read, so for `env()`
    // the variable is set, which still checks the arguments.
    const [variable] = values;
    /** Marks the argument with an index, or the call if it is not known where that is. */
    const report = (
        code: ProblemCode,
        reason: string,
        index: number | undefined,
        isAssumed = false,
    ): void => {
        const argument =
            index === undefined
                ? undefined
                : partAt<Expression | SpreadNode>(module, node.args, index);
        reporter.report(frame, code, reason, argument ?? node, "error", isAssumed);
    };
    const ctx: Context = {
        node,
        env: name === "env" && typeof variable === "string" ? { [variable]: "" } : {},
        fail: (given, { code = "eval.custom" } = {}): never => {
            const [reason, index] = describeFailure(name, values) ?? [given, undefined];
            report(code, reason, index);
            throw FAILED;
        },
    };

    try {
        // A conversion takes any type, and says itself what it cannot convert.
        const isAnyType = isKnown && CONVERSIONS.has(name);
        const wrong = findWrong(signature, values, args.isComplete, isAnyType);
        for (const { code, reason, index, isAssumed = false } of wrong) {
            report(code, reason, index, isAssumed);
            if (!isAssumed) {
                throw FAILED;
            }
        }
        const { parameters } = signature;
        for (const [index, value] of values.entries()) {
            const { kinds } = findParameter(parameters, index) as Parameter;
            const argument = partAt<Expression | SpreadNode>(module, node.args, index);
            reporter.wrongCases(argument ?? node, kinds, value, frame);
        }
        if (args.isComplete) {
            const { statement } = frame;
            const call = { name, args: args.results, values, ctx, statement, time: state.time };
            const result = callPartly(call, budget);
            if (result !== undefined) {
                return result;
            }
        }
        if (
            isKnown &&
            values.every((value) => typeof value !== "string" || budget.takeText(value))
        ) {
            const result = run(name, values, ctx);
            if (name !== "env") {
                return { value: result };
            }
        }
        return { value: createResult(name, signature, values, args.isComplete) };
    } catch (error) {
        if (error !== FAILED) {
            throw error;
        }
        return { value: ANYTHING };
    }
}

/** Longer names of results take more time to compare than they are worth. */
const MAX_ID_LENGTH = 200;

/** @returns What is known about the result of a call whose arguments are not all known */
function createResult(
    name: string,
    { returns }: Signature,
    values: readonly StoredValue[],
    hasAll: boolean,
): Unknown {
    const result = new Unknown(returns);
    // The same call always has the same result, except if it is about a path.
    if (!hasAll || name === "ref" || name === "defined") {
        return result;
    }
    result.condition = findCondition(name, values);
    const ids = values.map((value) =>
        isPrimitive(value)
            ? `${typeOf(value)} ${keyOf(value)}`
            : value instanceof Unknown
              ? value.id
              : undefined,
    );
    const id = `${name}(${ids.join()})`;
    return ids.includes(undefined) || id.length > MAX_ID_LENGTH ? result : result.identify(id);
}

/** @returns When a modifier returns `true`, if it only depends on other conditions */
function findCondition(name: string, values: readonly StoredValue[]): Condition | undefined {
    const [first, second] = values;
    switch (name) {
        case "eq":
            return first === undefined || second === undefined
                ? undefined
                : conditionOfBothEqual(first, second);
        case "not":
        case "all":
        case "some": {
            const conditions = values.map(conditionOf);
            const known = conditions.filter((condition) => condition !== undefined);
            if (known.length < conditions.length) {
                return undefined;
            }
            return name === "not" ? not(all(...known)) : (name === "all" ? all : some)(...known);
        }
        default:
            return undefined;
    }
}

function conditionOfBothEqual(left: StoredValue, right: StoredValue): Condition | undefined {
    return isPrimitive(right)
        ? conditionOfEqual(left, right)
        : isPrimitive(left)
          ? conditionOfEqual(right, left)
          : undefined;
}

/**
 * Calls a modifier of `bconfjs` that takes primitives. For anything else it only has to fail, so it
 * gets an empty block or array.
 */
function run(name: string, values: readonly StoredValue[], ctx: Context): Primitive {
    const modifier = FUNCTIONS.get(name) as ModifierFn;
    const args = values.map((value) =>
        isPrimitive(value)
            ? value
            : value instanceof View && value.kind === "array"
              ? []
              : new BlockValue(),
    );
    return modifier(args, ctx as FunctionContext) as Primitive;
}

type Wrong = {
    code: ProblemCode;
    reason: string;
    /** Which argument it is about, if it is about one. */
    index: number | undefined;
    /** Whether it is only wrong if a declaration is right. */
    isAssumed?: boolean;
};

/**
 * Checks the number and types of arguments in the same way as `bconfjs`, also if not all of them
 * are known.
 *
 * @param hasAll Whether there are no other arguments
 * @param isAnyType Whether it takes every type
 * @yields What is wrong
 */
function* findWrong(
    { parameters }: Signature,
    values: readonly StoredValue[],
    hasAll: boolean,
    isAnyType: boolean,
): Iterable<Wrong> {
    const min = parameters.filter(({ isOptional = false }) => !isOptional).length;
    const max = parameters.at(-1)?.isVariadic ? Infinity : parameters.length;
    if (values.length > max || (hasAll && values.length < min)) {
        const reason = writeWrongCount(values.length, min, max);
        yield { code: "eval.invalid-argument", reason, index: undefined };
    }
    for (const [index, value] of isAnyType ? [] : values.entries()) {
        const { kinds } = findParameter(parameters, index) as Parameter;
        if (!shouldBe(value, kinds)) {
            const reason = expectedButFound(quoteForMessage(writeKinds(kinds)), writeFound(value));
            const isAssumed = isDeclared(value);
            yield { code: "eval.type-mismatch", reason, index, isAssumed };
        }
    }
}

type Call = {
    name: string;
    args: readonly Result[];
    /** The values of `args`. */
    values: readonly StoredValue[];
    ctx: Context;
    statement: StatementRef;
    time: number;
};

/**
 * Calls a modifier that does not need to know all of its arguments.
 *
 * @returns `undefined` if it is not one of those modifiers, or the arguments are wrong
 */
function callPartly(
    { name, args, values, ctx, statement, time }: Call,
    budget: Budget,
): Result | undefined {
    const [first, second] = values;
    const block = values.length === 1 && first instanceof View && first.kind === "block" && first;
    const array = first instanceof View && first.kind === "array" && first;

    switch (name) {
        case "coalesce":
            return coalesce(args, { statement, time });
        case "all":
        case "some": {
            // One of these decides it, whatever the others are.
            const decisive = name === "some";
            const isValid = values.every((value) => canBe(value, ["boolean"]));
            return isValid && values.includes(decisive) ? { value: decisive } : undefined;
        }
        case "clamp":
        case "trim": {
            // The other arguments can be wrong whatever the first one is.
            const [, ...others] = values;
            if (first instanceof Unknown && others.every(isPrimitive)) {
                run(name, [name === "trim" ? "" : 0, ...others], ctx);
            }
            return undefined;
        }
        case "eq": {
            if (values.length !== 2 || first === undefined || second === undefined) {
                return undefined;
            }
            if (values.some((value) => !canBe(value, PRIMITIVES))) {
                return { value: false };
            }
            const condition = conditionOfBothEqual(first, second);
            return condition === ALWAYS || condition === NEVER
                ? { value: condition === ALWAYS }
                : undefined;
        }
        case "len": {
            const lengths = array ? lengthsOf(array) : undefined;
            if (values.length === 1 && lengths !== undefined) {
                return { value: join(lengths, { statement, time }).value };
            }
            return values.length === 1 && array
                ? { value: array.container.length ?? new Unknown(["int"]) }
                : undefined;
        }
        case "contains":
            if (values.length !== 2 || !array || second === undefined) {
                return undefined;
            }
            return budget.take(array.container.size)
                ? { value: contains(array, second) }
                : { value: new Unknown(["boolean"]) };
        case "keys":
        case "values":
        case "entries": {
            if (!block) {
                return undefined;
            }
            const names = budget.take(1) && isComplete(block) ? namesIn(block, "key") : undefined;
            if (names === undefined || !budget.take(names.length)) {
                return { value: new Unknown(["array"]) };
            }
            const found = sortNames(names).map((key) => {
                const segment = { type: "key", name: key } as const;
                return { key, segment, entry: lookup(block, segment) };
            });
            if (found.some(({ entry }) => entry.exists !== "yes")) {
                return { value: new Unknown(["array"]) };
            }
            const items = found.map(({ key, segment, entry }): Result => {
                if (name === "keys") {
                    return { value: key };
                }
                const value: Result = {
                    value: entry.value,
                    place: placeIn(block, segment, args[0]?.place),
                };
                return name === "values"
                    ? value
                    : { value: createArray([{ value: key }, value], statement, time) };
            });
            return { value: createArray(items, statement, time) };
        }
        default:
            return undefined;
    }
}

/** @returns The length of each array that it can be, or `undefined` if some are not known */
function lengthsOf({ container }: View): Alternative[] | undefined {
    if (!(container instanceof ChoiceContainer)) {
        return undefined;
    }
    const lengths = container.options.flatMap(({ view, when }) => {
        const { length } = view.container;
        return length === undefined ? [] : { value: length, when };
    });
    return lengths.length === container.options.length ? lengths : undefined;
}

function coalesce(args: readonly Result[], origin: Origin): Result | undefined {
    const { returns } = BUILTIN_MODIFIERS.get("coalesce") as Signature;
    const candidates: Alternative[] = [];
    // What has to be the case for an argument to be used, because the ones before it are `null`.
    const skipped: Condition[] = [];
    for (const arg of args) {
        const { value } = arg;
        const isNull = conditionOfEqual(value, null) ?? createCondition();
        if (canBe(value, returns)) {
            const when = all(...skipped, not(isNull));
            candidates.push({ ...arg, value: narrowToKinds(value, returns), when });
        }
        if (!canBe(value, ["null"])) {
            return join(candidates, origin);
        }
        skipped.push(isNull);
    }
    // Every argument can be null, but then it fails.
    return candidates.length === 0 ? undefined : join(candidates, origin);
}

/** With how many items a value is compared if it is not known. */
const MAX_COMPARED = 20;

function contains(array: View, item: StoredValue): boolean | Unknown {
    if (!canBe(item, PRIMITIVES)) {
        return false;
    }
    const { length } = array.container;
    let isKnown = length !== undefined && isPrimitive(item);
    if (length !== undefined && length <= MAX_COMPARED && !isPrimitive(item)) {
        const conditions = Array.from({ length }, (_, index) => {
            const { value } = lookup(array, { type: "index", index });
            return isPrimitive(value) ? conditionOfEqual(item, value) : undefined;
        }).filter((condition) => condition !== undefined);
        const result = new Unknown(["boolean"]);
        if (conditions.length === length) {
            result.condition = some(...conditions);
        }
        return result;
    }
    if (isPrimitive(item)) {
        const count = array.container.size;
        for (let index = 0; index < count; index += 1) {
            const { value } = lookup(array, { type: "index", index });
            if (isPrimitive(value) && core.eq([value, item], NO_CONTEXT) === true) {
                return true;
            }
            isKnown &&= isPrimitive(value) || !canBe(value, PRIMITIVES);
        }
    }
    return isKnown ? false : new Unknown(["boolean"]);
}

/** @returns The parameter that an argument is for, because the last one can take several */
export function findParameter(
    parameters: readonly Parameter[],
    argument: number,
): Parameter | undefined {
    const last = parameters.at(-1);
    return parameters[argument] ?? (last?.isVariadic === true ? last : undefined);
}

/** @returns The names in the order that `keys()` has, which is not the one that JavaScript has */
export function sortNames(names: readonly string[]): string[] {
    const block = new BlockValue(names.map((name) => [name, null]));
    return core.keys([block], NO_CONTEXT) as string[];
}

/** For modifiers that only use their context to fail. */
const NO_CONTEXT = {} as FunctionContext;
