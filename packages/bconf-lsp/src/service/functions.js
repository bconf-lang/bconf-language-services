/**
 * @import {
 *   ErrorCode,
 *   FunctionContext
 * } from "bconfjs"
 * @import {
 *   DirectiveNode,
 *   ModifierNode,
 *   Node
 * } from "bconfjs/tooling"
 * @import {
 *   Frame,
 *   Result
 * } from "./internal.d.ts"
 * @import {Reporter} from "./report.js"
 * @import {Budget} from "./values.js"
 */

// Runs the built-in functions of `bconfjs`, which read the document through a context.

import { NotKnownError, concretize } from "./values.js";

/** Thrown where a function of `bconfjs` fails. */
class Failure extends Error {
    /** @type {ErrorCode} */ code;
    /** @type {{ start: number }} */ node;

    /**
     * @param {string} reason
     * @param {ErrorCode} code
     * @param {{ start: number }} node
     */
    constructor(reason, code, node) {
        super(reason);
        this.code = code;
        this.node = node;
    }
}

/**
 * Runs a function, and reports it if it fails.
 *
 * @template T
 * @param {Reporter} reporter
 * @param {Frame} frame
 * @param {() => T | Promise<T>} run
 * @returns {Promise<T | undefined>} `undefined` if it failed or needed an unknown value
 */
export async function attempt(reporter, frame, run) {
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
const unavailable = () => {
    throw new NotKnownError();
};

/**
 * Creates a context. Nothing in it reaches the environment or other files.
 *
 * @param {ModifierNode | DirectiveNode} node
 * @param {string} filename
 * @returns {FunctionContext}
 */
export function createContext(node, filename) {
    return {
        node,
        filename,
        loc: { offset: node.start, row: 1, col: 1 },
        env: {},
        state: {},
        fail: (reason, { code = "eval.custom", at = node } = {}) => {
            throw new Failure(reason, code, at);
        },
        lookup: async () => unavailable(),
        resolve: async () => unavailable(),
        load: async () => unavailable(),
        scoped: unavailable,
        warn: () => {},
        export: () => {},
        after: () => {},
    };
}

/**
 * Creates a context for a directive, which can read its arguments.
 *
 * @param {DirectiveNode} node
 * @param {string} filename
 * @param {ReadonlyMap<Node, Result>} args Arguments that are already evaluated
 * @param {number} time
 * @param {Budget} budget
 * @returns {FunctionContext}
 */
export function createDirectiveContext(node, filename, args, time, budget) {
    return {
        ...createContext(node, filename),
        resolve: async (arg) => {
            const result = args.get(/** @type {Node} */ (arg));
            return result === undefined ? unavailable() : concretize(result.value, time, budget);
        },
    };
}
