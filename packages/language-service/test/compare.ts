import * as core from "bconfjs/core";
import {
    BconfError,
    BlockValue,
    FloatValue,
    allTypeDirectives,
    bconfDirective,
    exportDirective,
    importDirective,
    typeOf,
    type FunctionContext,
    type DirectiveFn,
    type EvaluatorOpts,
    type ModifierFn,
    type Value as ActualValue,
} from "bconfjs/core";
import { Evaluator, Parser } from "bconfjs/tooling";
import { expect } from "vitest";
import type { Analysis, Entry, Problem, Shape, UnknownValue, Value } from "@bconf/language-service";
import { applyEdits } from "@bconf/language-service/editor";
import { BUILTIN_MODIFIERS } from "@bconf/language-service/utils";

type Options = Pick<EvaluatorOpts, "env" | "modifiers" | "directives">;

/** What `bconfjs` evaluates a document to, with the variables. */
export type Actual = { root: BlockValue; exports: ReadonlyMap<string, ActualValue> };

const BUILTINS = Object.fromEntries(
    Object.entries(core).filter((entry): entry is [string, ModifierFn] =>
        BUILTIN_MODIFIERS.has(entry[0]),
    ),
);

/** Evaluates a document with `bconfjs`, which returns its error if the document is not valid. */
export async function evaluate(
    source: string,
    files: Record<string, string | Uint8Array>,
    { env = {}, modifiers, directives }: Options = {},
): Promise<Actual | BconfError> {
    let root = new BlockValue();
    const exports = new Map<string, ActualValue>();
    try {
        // A directive can get the block that it is in, which still has its variables.
        const { document } = new Parser(`${source}\n@capture`, { filename: "/app.bconf" }).parse();
        const evaluator = new Evaluator({
            env,
            filename: "/app.bconf",
            loadFile: (specifier, from): { id: string; source: string | Uint8Array } => {
                const url = new URL(specifier, `file://${from}`);
                const text = files[url.pathname.slice(1)];
                if (url.protocol !== "file:" || text === undefined) {
                    throw new Error("There is no such file");
                }
                return { id: url.pathname, source: text };
            },
            modifiers: { ...BUILTINS, ...modifiers },
            directives: {
                ...allTypeDirectives,
                bconf: bconfDirective,
                import: importDirective,
                // What `evaluate()` returns has no floats, only numbers.
                export: (args, ctx): ReturnType<DirectiveFn> =>
                    exportDirective(args, observeExports(ctx, exports)),
                capture: (_args, ctx): undefined => {
                    ctx.after((block) => {
                        root = block;
                    });
                },
                ...directives,
            },
        });
        await evaluator.evaluate(document);
        return { root, exports };
    } catch (error) {
        if (error instanceof BconfError) {
            return error;
        }
        throw error;
    }
}

/** Also adds what the document itself exports to `exports`. */
function observeExports(
    context: FunctionContext,
    exports: Map<string, ActualValue>,
): FunctionContext {
    return new Proxy(context, {
        get: (target, key): unknown => {
            if (key === "export") {
                return (name: string, value: ActualValue): void => {
                    target.export(name, value);
                    if (target.filename === "/app.bconf") {
                        exports.set(name, value);
                    }
                };
            }
            const member: unknown = Reflect.get(target, key);
            return typeof member === "function"
                ? (...args: unknown[]): unknown => Reflect.apply(member, target, args)
                : member;
        },
    });
}

export type Comparison = {
    /** Everything that is claimed about the value and is not true. */
    wrong: string[];
    /** How many values are known, and how many are not. */
    known: number;
    unknown: number;
};

const NO_VARIABLES: ReadonlyMap<string, ActualValue> = new Map();
const MISSING: Entry = {
    exists: "no",
    value: {
        kind: "unknown",
        kinds: [],
        types: [],
        options: [],
        isComplete: false,
        shapes: [],
        hasMoreShapes: false,
    },
};

/** Checks everything that is claimed about what a document evaluates to, and what it exports. */
export function compare({ root, exports }: Analysis, actual: Actual): Comparison {
    const result: Comparison = { wrong: [], known: 0, unknown: 0 };
    compareValue(root, actual.root, "root", result);
    for (const name of new Set([...exports.keys(), ...actual.exports.keys()])) {
        const claimed = exports.get(name) ?? MISSING;
        compareEntry(claimed, actual.exports.get(name), `exports.${name}`, result);
    }
    return result;
}

function compareValue(claimed: Value, actual: ActualValue, path: string, result: Comparison): void {
    const kind = typeOf(actual);
    if ("shapes" in claimed) {
        compareShapes(claimed, actual, path, result);
    }
    if (claimed.kind === "unknown") {
        result.unknown += 1;
        if (!claimed.kinds.includes(kind)) {
            result.wrong.push(`${path}: found ${kind} instead of ${claimed.kinds.join(", ")}`);
        }
        compareOptions(claimed, actual, path, result);
        return;
    }

    result.known += 1;
    if (claimed.kind !== kind) {
        result.wrong.push(`${path}: found ${kind} instead of ${claimed.kind}`);
    } else if (claimed.kind === "block" && actual instanceof BlockValue) {
        for (const type of ["key", "variable"] as const) {
            const entries = type === "key" ? actual : (actual.variables ?? NO_VARIABLES);
            const names = type === "key" ? claimed.keys() : claimed.variables();
            for (const name of new Set([...names, ...entries.keys()])) {
                const entry = claimed.get({ type, name });
                compareEntry(entry, entries.get(name), `${path}.${name}`, result);
            }
            if (type === "key" && claimed.isComplete && names.length < entries.size) {
                result.wrong.push(`${path}: found ${entries.size} keys instead of ${names.length}`);
            }
        }
    } else if (claimed.kind === "array" && Array.isArray(actual)) {
        if (claimed.length !== undefined && claimed.length !== actual.length) {
            result.wrong.push(`${path}: found ${actual.length} items instead of ${claimed.length}`);
        }
        for (let index = -actual.length - 1; index <= actual.length; index += 1) {
            compareEntry(claimed.get(index), actual.at(index), `${path}[${index}]`, result);
        }
    } else if (claimed.kind === "float" && actual instanceof FloatValue) {
        if (claimed.value.value !== actual.value) {
            result.wrong.push(`${path}: found ${actual.value} instead of ${claimed.value.value}`);
        }
    } else if ("value" in claimed && claimed.value !== actual) {
        result.wrong.push(`${path}: found another ${kind} than ${String(claimed.value)}`);
    }
}

/** Checks the values that something can be, of which one has to be right if there are no others. */
function compareOptions(
    { options, isComplete }: UnknownValue,
    actual: ActualValue,
    path: string,
    result: Comparison,
): void {
    const all = options.map((option) => {
        const inner: Comparison = { wrong: [], known: 0, unknown: 0 };
        compareValue(option, actual, path, inner);
        return inner.wrong;
    });
    const index = options.findIndex(({ kind }) => kind === typeOf(actual));
    // A block or array has what is known about every one that it can be.
    const isContainer = actual instanceof BlockValue || Array.isArray(actual);
    if (isContainer && index !== -1) {
        result.wrong.push(...(all[index] ?? []));
    } else if (isComplete && !all.some((wrong) => wrong.length === 0)) {
        result.wrong.push(`${path}: found none of the ${options.length} values that it can be`);
    }
}

/** Checks that the value is one of the shapes, if there are any. */
function compareShapes(
    { shapes, hasMoreShapes }: { shapes: readonly Shape[]; hasMoreShapes: boolean },
    actual: ActualValue,
    path: string,
    result: Comparison,
): void {
    const isOne = shapes.some(({ value }) => {
        const inner: Comparison = { wrong: [], known: 0, unknown: 0 };
        compareValue(value, actual, path, inner);
        return inner.wrong.length === 0;
    });
    if (shapes.length > 0 && !hasMoreShapes && !isOne) {
        result.wrong.push(`${path}: found none of the ${shapes.length} shapes that it can have`);
    }
}

function compareEntry(
    { exists, value }: Entry,
    actual: ActualValue | undefined,
    path: string,
    result: Comparison,
): void {
    if (actual === undefined ? exists === "yes" : exists === "no") {
        result.wrong.push(`${path}: found ${actual === undefined ? "nothing" : "a value"}`);
    } else if (actual !== undefined) {
        compareValue(value, actual, path, result);
    }
}

type Found = Pick<Problem, "severity" | "reason" | "fixes"> & { code: string };

function errorsOf(problems: readonly Found[]): string[] {
    return problems.filter(({ severity }) => severity === "error").map(({ reason }) => reason);
}

/**
 * Applies the first fix with a title, and checks that it solves its problem without making an
 * error, and that `bconfjs` accepts the result if nothing else is wrong.
 */
export async function applyFix({
    source,
    title,
    files,
    find,
    isProvided = true,
}: {
    source: string;
    title: string;
    files: Record<string, string>;
    /** Finds the problems of a document. */
    find: (source: string) => Promise<readonly Found[]>;
    /** Whether `bconfjs` has every function that the result calls. */
    isProvided?: boolean;
}): Promise<string> {
    const before = await find(source);
    const problem = before.find(({ fixes }) => fixes?.some((fix) => fix.title === title));
    expect(problem, `${title}: ${before.map(({ reason }) => reason).join()}`).toBeDefined();
    const fix = problem?.fixes?.find((other) => other.title === title);
    const fixed = applyEdits(source, fix?.edits ?? []);

    const after = await find(fixed);
    const count = (problems: readonly Found[]): number =>
        problems.filter(({ code, reason }) => code === problem?.code && reason === problem.reason)
            .length;
    // One declaration can solve this for several calls.
    expect(count(after)).toBeLessThan(count(before));
    expect(errorsOf(before)).toEqual(expect.arrayContaining(errorsOf(after)));
    if (isProvided && errorsOf(after).length === 0) {
        const env = { A: "1" };
        expect(await evaluate(fixed, files, { env })).not.toBeInstanceOf(BconfError);
    }
    return fixed;
}
