// Runs the built-in functions of `bconfjs`, which read the document through a context.

import type { ErrorCode, FunctionContext, Value } from "bconfjs";
import type { DirectiveNode, ModifierNode, Node } from "bconfjs/tooling";
import type { Frame, Result } from "./internal.ts";
import type { Reporter } from "./report.ts";
import { NotKnownError, concretize, type Budget } from "./values.ts";

/** Thrown where a function of `bconfjs` fails. */
class Failure extends Error {
    code: ErrorCode;
    node: { start: number };

    constructor(reason: string, code: ErrorCode, node: { start: number }) {
        super(reason);
        this.code = code;
        this.node = node;
    }
}

/**
 * Runs a function, and reports it if it fails.
 *
 * @returns `undefined` if it failed or needed an unknown value
 */
export async function attempt<T>(
    reporter: Reporter,
    frame: Frame,
    run: () => T | Promise<T>,
): Promise<T | undefined> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof Failure) {
            reporter.report(frame, error.code, error.message, error.node);
            return undefined;
        }
        if (error instanceof NotKnownError) {
            return undefined;
        }
        throw error;
    }
}

/** Reads something that a context does not have, so that the result is unknown. */
const unavailable = (): never => {
    throw new NotKnownError();
};

/** Creates a context. Nothing in it reaches the environment or other files. */
export function createContext(
    node: ModifierNode | DirectiveNode,
    filename: string,
): FunctionContext {
    return {
        node,
        filename,
        loc: { offset: node.start, row: 1, col: 1 },
        env: {},
        state: {},
        fail: (reason, { code = "eval.custom", at = node } = {}): never => {
            throw new Failure(reason, code, at);
        },
        lookup: async (): Promise<never> => unavailable(),
        resolve: async (): Promise<never> => unavailable(),
        load: async (): Promise<never> => unavailable(),
        scoped: unavailable,
        warn: (): void => {},
        export: (): void => {},
        after: (): void => {},
    };
}

/**
 * Creates a context for a directive, which can read its arguments.
 *
 * @param args Arguments that are already evaluated
 */
export function createDirectiveContext(
    node: DirectiveNode,
    filename: string,
    args: ReadonlyMap<Node, Result>,
    time: number,
    budget: Budget,
): FunctionContext {
    return {
        ...createContext(node, filename),
        resolve: async (arg): Promise<Value> => {
            const result = args.get(arg as Node);
            return result === undefined ? unavailable() : concretize(result.value, time, budget);
        },
    };
}
