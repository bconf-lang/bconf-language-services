/**
 * @import {
 *   FunctionContext,
 *   ModifierFn,
 *   Value as PlainValue
 * } from "bconfjs"
 * @import {
 *   Primitive,
 *   Result,
 *   StatementRef,
 *   StoredValue
 * } from "./internal.d.ts"
 * @import {
 *   Kind,
 *   Parameter,
 *   Segment,
 *   Signature
 * } from "./types.d.ts"
 * @import {Budget} from "./values.js"
 */

// The built-in modifiers. `bconfjs` runs the ones that only take primitives. The others can give a
// result when only a part of a block or array is known, so they are written for that here.

import { BlockValue } from "bconfjs";
import * as core from "bconfjs/core";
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
} from "./values.js";

/** @type {readonly Kind[]} */
const NUMBER = ["int", "float"];
/** @type {readonly Kind[]} */
const PRIMITIVE = ["string", "int", "float", "boolean", "null"];

/**
 * @param {string} name
 * @param {readonly Kind[]} kinds
 * @param {Omit<Parameter, "name" | "kinds">} [opts]
 * @returns {Parameter}
 */
function parameter(name, kinds, opts) {
    return { name, kinds, ...opts };
}

/** @type {ReadonlyMap<string, Signature>} */
export const BUILTIN_MODIFIERS = new Map(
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

/**
 * The modifiers that `bconfjs` runs.
 *
 * @type {ReadonlyMap<string, ModifierFn>}
 */
const FUNCTIONS = new Map([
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

/**
 * Calls a built-in modifier, other than `ref()` and `defined()`, which read the document.
 *
 * @param {string} name
 * @param {{ results: readonly Result[]; isComplete: boolean }} args
 * @param {FunctionContext} ctx
 * @param {StatementRef} statement
 * @param {number} time
 * @param {Budget} budget
 * @returns {Promise<Result>}
 */
export async function callModifier(name, args, ctx, statement, time, budget) {
    const signature = /** @type {Signature} */ (BUILTIN_MODIFIERS.get(name));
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
 *
 * @param {string} name
 * @param {readonly StoredValue[]} values
 * @param {FunctionContext} ctx
 * @returns {Promise<Primitive>}
 */
async function run(name, values, ctx) {
    const modifier = /** @type {ModifierFn} */ (FUNCTIONS.get(name));
    const args = values.map((value) =>
        isPrimitive(value)
            ? value
            : value instanceof View && value.kind === "array"
              ? []
              : new BlockValue(),
    );
    return /** @type {Primitive} */ (await modifier(args, ctx));
}

/**
 * Checks arguments that are not all known, in the same way as `bconfjs`.
 *
 * @param {string} name
 * @param {Signature} signature
 * @param {readonly StoredValue[]} values
 * @param {boolean} hasAll Whether there are no other arguments
 * @param {FunctionContext} ctx
 * @returns {void}
 */
function checkArguments(name, { parameters }, values, hasAll, ctx) {
    const min = parameters.filter(({ isOptional = false }) => !isOptional).length;
    const max = parameters.at(-1)?.isVariadic ? Infinity : parameters.length;
    if (values.length > max || (hasAll && values.length < min)) {
        const count = max === Infinity ? `at least ${min}` : min === max ? min : `${min}-${max}`;
        ctx.fail(`${name}() expects ${count} argument(s) but received ${values.length}`, {
            code: "eval.invalid-argument",
        });
    }
    for (const [index, value] of values.entries()) {
        const { kinds } = /** @type {Parameter} */ (parameters[index] ?? parameters.at(-1));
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
 * @param {string} name
 * @param {readonly Result[]} results
 * @param {readonly StoredValue[]} values The values of `results`
 * @param {FunctionContext} ctx
 * @param {StatementRef} statement
 * @param {number} time
 * @param {Budget} budget
 * @returns {Promise<Result | undefined>} `undefined` if it is not one of those modifiers, or the
 *   arguments are wrong
 */
async function callPartly(name, results, values, ctx, statement, time, budget) {
    const [first, second] = values;
    const block = values.length === 1 && first instanceof View && first.kind === "block" && first;
    const array = first instanceof View && first.kind === "array" && first;

    switch (name) {
        case "coalesce": {
            const { returns } = /** @type {Signature} */ (BUILTIN_MODIFIERS.get(name));
            /** @type {Result[]} */
            const candidates = [];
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
            const sorted = /** @type {string[]} */ (await core.keys([names], NO_CONTEXT));
            const items = sorted.map((key) => {
                /** @type {Segment} */
                const segment = { type: "key", name: key };
                /** @type {Result} */
                const value = {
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

/**
 * @param {View} array
 * @param {StoredValue} item
 * @returns {boolean | Unknown}
 */
function contains(array, item) {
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
const NO_CONTEXT = /** @type {FunctionContext} */ (/** @type {unknown} */ ({}));

/** @type {Record<Kind, string>} */
const KIND_NAMES = {
    string: "a string",
    int: "an int",
    float: "a float",
    boolean: "a boolean",
    null: "null",
    array: "an array",
    block: "a block",
};

/**
 * @param {readonly Kind[]} kinds
 * @returns {string}
 */
export function describeKinds(kinds) {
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

/**
 * Describes a value for a message, in the same way as `bconfjs`.
 *
 * @param {StoredValue} value
 * @returns {string}
 */
export function describe(value) {
    if (!isPrimitive(value) || value === null || typeof value === "string") {
        return describeKinds(kindsOf(value));
    }
    return `${kindsOf(value)[0]} (${String(value)})`;
}
