// The built-in modifiers. `bconfjs` runs the ones that only take primitives. The others can give a
// result when only a part of a block or array is known, so they are written for that here.

import { BlockValue, type FunctionContext, type ModifierFn } from "bconfjs";
import * as core from "bconfjs/core";
import type { Primitive, Result, StatementRef, StoredValue } from "./internal.ts";
import type { Kind, Parameter, Segment, Signature } from "./types.ts";
import {
    Container,
    KINDS,
    Unknown,
    View,
    canBe,
    createArray,
    extendPlace,
    isComplete,
    isPrimitive,
    join,
    kindsOf,
    lookup,
    namesIn,
    type Budget,
} from "./values.ts";

const NUMBER: readonly Kind[] = ["int", "float"];
const PRIMITIVE: readonly Kind[] = ["string", "int", "float", "boolean", "null"];

function parameter(
    name: string,
    kinds: readonly Kind[],
    opts?: Omit<Parameter, "name" | "kinds">,
): Parameter {
    return { name, kinds, ...opts };
}

/** The parameters and results of the built-in modifiers, by name. */
export const BUILTIN_MODIFIERS: ReadonlyMap<string, Signature> = new Map(
    Object.entries({
        ref: { parameters: [parameter("key", ["string"])], returns: KINDS },
        defined: { parameters: [parameter("key", ["string"])], returns: ["boolean"] },
        env: {
            parameters: [
                parameter("name", ["string"]),
                parameter("fallback", ["string"], { isOptional: true }),
            ],
            returns: ["string"],
        },
        string: { parameters: [parameter("arg", PRIMITIVE)], returns: ["string"] },
        number: {
            parameters: [parameter("arg", ["string", "int", "float", "boolean"])],
            returns: NUMBER,
        },
        int: {
            parameters: [parameter("arg", ["string", "int", "float", "boolean"])],
            returns: ["int"],
        },
        float: {
            parameters: [parameter("arg", ["string", "int", "float", "boolean"])],
            returns: ["float"],
        },
        bool: { parameters: [parameter("arg", PRIMITIVE)], returns: ["boolean"] },
        eq: { parameters: [parameter("a", KINDS), parameter("b", KINDS)], returns: ["boolean"] },
        lt: { parameters: [parameter("a", NUMBER), parameter("b", NUMBER)], returns: ["boolean"] },
        gt: { parameters: [parameter("a", NUMBER), parameter("b", NUMBER)], returns: ["boolean"] },
        not: { parameters: [parameter("arg", ["boolean"])], returns: ["boolean"] },
        all: {
            parameters: [parameter("args", ["boolean"], { isVariadic: true })],
            returns: ["boolean"],
        },
        some: {
            parameters: [parameter("args", ["boolean"], { isVariadic: true })],
            returns: ["boolean"],
        },
        coalesce: {
            parameters: [parameter("args", KINDS, { isVariadic: true })],
            returns: KINDS.filter((kind) => kind !== "null"),
        },
        contains: {
            parameters: [parameter("source", ["string", "array"]), parameter("value", KINDS)],
            returns: ["boolean"],
        },
        len: { parameters: [parameter("source", ["string", "array"])], returns: ["int"] },
        keys: { parameters: [parameter("arg", ["block"])], returns: ["array"] },
        values: { parameters: [parameter("arg", ["block"])], returns: ["array"] },
        entries: { parameters: [parameter("arg", ["block"])], returns: ["array"] },
        trim: {
            parameters: [
                parameter("arg", ["string"]),
                parameter("side", ["string"], { isOptional: true }),
            ],
            returns: ["string"],
        },
        lower: { parameters: [parameter("arg", ["string"])], returns: ["string"] },
        upper: { parameters: [parameter("arg", ["string"])], returns: ["string"] },
        min: { parameters: [parameter("args", NUMBER, { isVariadic: true })], returns: NUMBER },
        max: { parameters: [parameter("args", NUMBER, { isVariadic: true })], returns: NUMBER },
        clamp: {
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

/** Calls a built-in modifier, other than `ref()` and `defined()`, which read the document. */
export async function callModifier(
    name: string,
    args: { results: readonly Result[]; isComplete: boolean },
    ctx: FunctionContext,
    statement: StatementRef,
    time: number,
    budget: Budget,
): Promise<Result> {
    const signature = BUILTIN_MODIFIERS.get(name) as Signature;
    const values = args.results.map(({ value }) =>
        value instanceof Container ? new View(value, time) : value,
    );
    const unknown = { value: new Unknown(signature.returns) };
    const isKnown = args.isComplete && !values.some((value) => value instanceof Unknown);

    if (!isKnown) {
        checkArguments(name, signature, values, args.isComplete, ctx);
    }
    const partial = args.isComplete
        ? await callPartly(name, args.results, values, ctx, statement, time, budget)
        : undefined;
    if (partial !== undefined) {
        return partial;
    }
    const canRun = values.every((value) => typeof value !== "string" || budget.takeText(value));
    if (!isKnown || !canRun || name === "env") {
        // The environment is never read, but this still checks the arguments.
        if (isKnown && canRun) {
            const [variable] = values;
            const env = typeof variable === "string" ? { [variable]: "" } : {};
            await run(name, values, { ...ctx, env });
        }
        return unknown;
    }
    return { value: await run(name, values, ctx) };
}

/**
 * Calls a modifier of `bconfjs` that takes primitives. For anything else it only has to fail, so it
 * gets an empty block or array.
 */
async function run(
    name: string,
    values: readonly StoredValue[],
    ctx: FunctionContext,
): Promise<Primitive> {
    const modifier = FUNCTIONS.get(name) as ModifierFn;
    const args = values.map((value) =>
        isPrimitive(value)
            ? value
            : value instanceof View && value.kind === "array"
              ? []
              : new BlockValue(),
    );
    return (await modifier(args, ctx)) as Primitive;
}

/**
 * Checks arguments that are not all known, in the same way as `bconfjs`.
 *
 * @param hasAll Whether there are no other arguments
 */
function checkArguments(
    name: string,
    { parameters }: Signature,
    values: readonly StoredValue[],
    hasAll: boolean,
    ctx: FunctionContext,
): void {
    const min = parameters.filter(({ isOptional = false }) => !isOptional).length;
    const max = parameters.at(-1)?.isVariadic ? Infinity : parameters.length;
    if (values.length > max || (hasAll && values.length < min)) {
        const count = max === Infinity ? `at least ${min}` : min === max ? min : `${min}-${max}`;
        ctx.fail(`${name}() expects ${count} argument(s) but received ${values.length}`, {
            code: "eval.invalid-argument",
        });
    }
    for (const [index, value] of values.entries()) {
        const { kinds } = (parameters[index] ?? parameters.at(-1)) as Parameter;
        if (!canBe(value, kinds)) {
            ctx.fail(
                `${name}() argument ${index + 1} must be ${describeKinds(kinds)} but found ${describe(value)}`,
                { code: "eval.type-mismatch" },
            );
        }
    }
}

/**
 * Calls a modifier that does not need to know all of its arguments.
 *
 * @param values The values of `results`
 * @returns `undefined` if it is not one of those modifiers, or the arguments are wrong
 */
async function callPartly(
    name: string,
    results: readonly Result[],
    values: readonly StoredValue[],
    ctx: FunctionContext,
    statement: StatementRef,
    time: number,
    budget: Budget,
): Promise<Result | undefined> {
    const [first, second] = values;
    const block = values.length === 1 && first instanceof View && first.kind === "block" && first;
    const array = first instanceof View && first.kind === "array" && first;

    switch (name) {
        case "coalesce": {
            const { returns } = BUILTIN_MODIFIERS.get(name) as Signature;
            const candidates: Result[] = [];
            for (const result of results) {
                const { value } = result;
                if (canBe(value, returns)) {
                    candidates.push(
                        value instanceof Unknown
                            ? {
                                  ...result,
                                  value: new Unknown(
                                      value.kinds.filter((kind) => returns.includes(kind)),
                                  ),
                              }
                            : result,
                    );
                }
                if (!canBe(result.value, ["null"])) {
                    return join(candidates);
                }
            }
            // Every argument can be null, so it may also fail.
            return candidates.length === 0 ? undefined : { value: new Unknown(returns) };
        }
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
                await run(name, [name === "trim" ? "" : 0, ...others], ctx);
            }
            return undefined;
        }
        case "eq": {
            const isContainer = values.some((value) => !canBe(value, PRIMITIVE));
            return values.length === 2 && isContainer ? { value: false } : undefined;
        }
        case "len":
            return values.length === 1 && array
                ? { value: array.container.length ?? new Unknown(["int"]) }
                : undefined;
        case "contains":
            if (values.length !== 2 || !array || second === undefined) {
                return undefined;
            }
            return budget.take(array.container.length ?? array.container.slots.size)
                ? { value: contains(array, second) }
                : { value: new Unknown(["boolean"]) };
        case "keys":
        case "values":
        case "entries": {
            if (!block) {
                return undefined;
            }
            if (!budget.take(1) || !isComplete(block)) {
                return { value: new Unknown(["array"]) };
            }
            const place = results[0]?.place ?? { view: block, path: [] };
            const keys = namesIn(block, "key");
            if (!budget.take(keys.length)) {
                return { value: new Unknown(["array"]) };
            }
            const names = new BlockValue(keys.map((key) => [key, null]));
            const sorted = (await core.keys([names], NO_CONTEXT)) as string[];
            const items = sorted.map((key) => {
                const segment: Segment = { type: "key", name: key };
                const value: Result = {
                    value: lookup(block, segment).value,
                    place: extendPlace(place, segment),
                };
                return name === "keys"
                    ? { value: key }
                    : name === "values"
                      ? value
                      : { value: createArray([{ value: key }, value], statement, time) };
            });
            return { value: createArray(items, statement, time) };
        }
        default:
            return undefined;
    }
}

function contains(array: View, item: StoredValue): boolean | Unknown {
    if (!canBe(item, PRIMITIVE)) {
        return false;
    }
    let isKnown = array.container.length !== undefined && isPrimitive(item);
    if (isPrimitive(item)) {
        const count = array.container.length ?? array.container.slots.size;
        for (let index = 0; index < count; index += 1) {
            const { value } = lookup(array, { type: "index", index });
            if (isPrimitive(value) && core.eq([value, item], NO_CONTEXT) === true) {
                return true;
            }
            isKnown &&= isPrimitive(value) || !canBe(value, PRIMITIVE);
        }
    }
    return isKnown ? false : new Unknown(["boolean"]);
}

/** For modifiers that only use their context to fail. */
const NO_CONTEXT = {} as FunctionContext;

const KIND_NAMES: Record<Kind, string> = {
    string: "a string",
    int: "an int",
    float: "a float",
    boolean: "a boolean",
    null: "null",
    array: "an array",
    block: "a block",
};

export function describeKinds(kinds: readonly Kind[]): string {
    if (kinds.length === KINDS.length) {
        return "a value";
    }
    const isNumber = NUMBER.every((kind) => kinds.includes(kind));
    const names = kinds
        .filter((kind) => !(isNumber && kind === "float"))
        .map((kind) => (isNumber && kind === "int" ? "a number" : KIND_NAMES[kind]));
    const last = names.pop() ?? "nothing";
    return names.length === 0 ? last : `${names.join(", ")} or ${last}`;
}

/** Describes a value for a message, in the same way as `bconfjs`. */
export function describe(value: StoredValue): string {
    if (!isPrimitive(value) || value === null || typeof value === "string") {
        return describeKinds(kindsOf(value));
    }
    return `${kindsOf(value)[0]} (${String(value)})`;
}
