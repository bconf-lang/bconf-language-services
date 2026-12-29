/* oxlint-disable no-await-in-loop -- a document is evaluated in order */
/**
 * @import {
 *   FunctionContext,
 *   Value as PlainValue
 * } from "bconfjs"
 * @import {
 *   DirectiveNode,
 *   Node,
 *   VariablePathNode
 * } from "bconfjs/tooling"
 * @import {Evaluation} from "./evaluate.js"
 * @import {
 *   DirectiveFn,
 *   Frame,
 *   ImportRecord,
 *   LoadedImport,
 *   PathResult,
 *   Result
 * } from "./internal.d.ts"
 * @import {
 *   Existence,
 *   Segment
 * } from "./types.d.ts"
 */

// The built-in directives. Each one gets the evaluation, the call, and the frame for its arguments.
// It returns the value of the call, or `undefined` if it has no result.

import { BlockValue } from "bconfjs";
import { bconfDirective, exportDirective, importDirective } from "bconfjs/core";
import { attempt, createContext, createDirectiveContext } from "./functions.js";
import { isRemote, resolveImport } from "./imports.js";
import { quote, rangeOf } from "./syntax.js";
import { ANYTHING, Container, Unknown, View, both } from "./values.js";

const UNKNOWN_BLOCK = new Unknown(["block"]);

/** @type {DirectiveFn} */
const checkOptions = async (evaluation, node, frame) => {
    const args = await evaluation.evaluateArguments(node, frame);
    const ctx = contextFor(evaluation, node, args);
    await attempt(evaluation.reporter, frame, () => bconfDirective(node.args, ctx));
    return undefined;
};

/** @type {DirectiveFn} */
const createType = async (evaluation, node, frame) => {
    await evaluation.evaluateArguments(node, { ...frame, isType: true });
    return { value: UNKNOWN_BLOCK };
};

/** @type {DirectiveFn} */
const checkSchema = async (evaluation, node, frame) => {
    await evaluation.evaluateArguments(node, { ...frame, isType: true });
    return undefined;
};

/** @type {DirectiveFn} */
const declareFunction = async (evaluation, node, frame) => {
    const { module } = evaluation;
    const [kind, name] = node.args;
    if (
        frame.isReached !== "no" &&
        kind?.type === "word" &&
        (kind.text === "modifier" || kind.text === "directive") &&
        name?.type === "word"
    ) {
        module.declarations.push({ type: kind.text, name: name.text, file: module.file, node });
    }
    // It is for tools, so nothing in it can make the document invalid.
    const isReached = both(frame.isReached, "maybe");
    await evaluation.evaluateArguments(node, { ...frame, isType: true, isReached });
    return undefined;
};

/**
 * Exports each variable in the block by itself, so that the others still work if one is not valid.
 * The block has its own scope, which nothing else can read.
 *
 * @type {DirectiveFn}
 */
const exportVariables = async (evaluation, node, frame) => {
    const { module, reporter, state } = evaluation;
    const [block, ...others] = node.args;
    if (block?.type !== "block" || others.length > 0) {
        const isReached = both(frame.isReached, "maybe");
        const args = await evaluation.evaluateArguments(node, { ...frame, isReached });
        const ctx = contextFor(evaluation, node, args);
        ctx.scoped = () => ({ ...ctx, run: async () => {} });
        await attempt(reporter, frame, () => exportDirective(node.args, ctx));
        return undefined;
    }

    const scope = evaluation.createScope(block, new Container("block"), frame);
    for (const statement of block.body) {
        scope.times.push(state.time);
        if (statement.type === "badStatement") {
            continue;
        }

        const outer = { ...frame, statement: evaluation.refer(statement) };
        const inner = { ...outer, scope };
        /** @type {PathResult} */
        let exported = { value: ANYTHING };
        /**
         * @param {Frame} from
         * @param {"export" | undefined} role
         * @returns {FunctionContext["resolve"]}
         */
        const resolveIn = (from, role) => async (variable) => {
            const { segments } = /** @type {VariablePathNode} */ (variable);
            const parts = await evaluation.readParts(segments, from);
            exported = evaluation.evaluatePath(parts, from, role);
            // This is only passed on to `export`, which uses `exported` instead.
            return null;
        };
        const ctx = createContext(node, module.file);
        ctx.resolve = resolveIn(outer, "export");
        ctx.scoped = () => ({
            ...ctx,
            resolve: resolveIn(inner, undefined),
            run: async () => evaluation.runStatement(statement, inner),
        });
        ctx.export = (name) => {
            exportVariable(evaluation, name, exported, outer);
        };
        const argument = { ...block, body: [statement] };
        await attempt(reporter, frame, () => exportDirective([argument], ctx));
    }
    scope.times.push(state.time);
    return undefined;
};

/**
 * @param {Evaluation} evaluation
 * @param {string} name
 * @param {PathResult} exported
 * @param {Frame} frame
 * @returns {void}
 */
function exportVariable({ module, state }, name, { value, place, variable }, frame) {
    if (variable !== undefined) {
        variable.isExported = true;
    }
    if (frame.isReached === "no") {
        return;
    }
    state.time += 1;
    /** @type {Segment} */
    const segment = { type: "variable", name };
    state.writeSlot(module.exports, segment, frame.statement, {
        status: frame.isReached === "yes" ? "used" : "possible",
        assigned: { value, place },
        isDirect: true,
    });
    // The last export with a name is the one that other files see.
    module.exports.ensureSlot(segment).variable = variable;
}

/** @type {DirectiveFn} */
const importFile = async (evaluation, node, frame) => {
    const { module, loader } = evaluation;
    const { specifier, isOptional } = await readImport(evaluation, node, frame);
    const file = specifier === undefined ? undefined : resolveImport(specifier, module.file);
    const isSkipped = frame.isReached === "no";
    const loaded =
        file === undefined || isSkipped
            ? undefined
            : await loader.load(file, frame.isReached === "yes");

    const [path = node] = node.args;
    const isLiteral = path.type === "string" && path.chunks.length === 1;
    /** @type {ImportRecord} */
    const record = {
        node,
        range: rangeOf(node),
        path: rangeOf((isLiteral ? path.chunks[0] : undefined) ?? path),
        file: loaded?.file ?? file,
        status: loaded?.status ?? (file !== undefined && isSkipped ? "skipped" : "unknown"),
        module: loaded?.module,
        isOptional,
        isReached: frame.isReached,
    };
    module.imports.push(record);
    reportImport(evaluation, record, specifier, frame);
    return { value: importedBlock(evaluation, loaded, isOptional, frame) };
};

/**
 * Reads the arguments of an `@import`.
 *
 * @param {Evaluation} evaluation
 * @param {DirectiveNode} node
 * @param {Frame} frame
 * @returns {Promise<{ specifier: string | undefined; isOptional: Existence }>}
 */
async function readImport(evaluation, node, frame) {
    const args = await evaluation.evaluateArguments(node, frame);
    /** @type {{ specifier: string | undefined; isOptional: Existence }} */
    const found = { specifier: undefined, isOptional: "no" };
    /**
     * @param {string} specifier
     * @param {{ optional?: boolean }} [opts]
     * @returns {Promise<{ block: BlockValue; exports: Map<string, PlainValue> }>}
     */
    const load = async (specifier, opts) => {
        found.specifier = specifier;
        found.isOptional = opts?.optional === true ? "yes" : "no";
        // Only the arguments matter here, and not what the directive would do with the file.
        return { block: new BlockValue(), exports: new Map() };
    };
    const ctx = { ...contextFor(evaluation, node, args), load };
    await attempt(evaluation.reporter, frame, () => importDirective(node.args, ctx));

    const [path, options] = node.args;
    if (found.specifier === undefined && path !== undefined && options !== undefined) {
        // Options that are not known or not valid do not change which file it is.
        const silent = { ...frame, isReached: both(frame.isReached, "maybe") };
        await attempt(evaluation.reporter, silent, () => importDirective([path], ctx));
        found.isOptional = "maybe";
    }
    return found;
}

/**
 * @param {Evaluation} evaluation
 * @param {ImportRecord} record
 * @param {string | undefined} specifier
 * @param {Frame} frame
 * @returns {void}
 */
function reportImport({ reporter }, { status, file, node, isOptional }, specifier, frame) {
    const at = node.args[0] ?? node;
    if (status === "not-found" && isOptional === "no") {
        const reason = `File ${quote(specifier)} was not found`;
        reporter.report(frame, "eval.file-load-failed", reason, at);
    } else if (status === "not-allowed") {
        const kind = file !== undefined && isRemote(file) ? "Remote file" : "File";
        const reason = `${kind} ${quote(specifier)} is not loaded, so its values are not known`;
        reporter.report({ ...frame, isReached: "yes" }, "import.not-loaded", reason, at, "info");
    }
}

/**
 * @param {Evaluation} evaluation
 * @param {LoadedImport | undefined} loaded
 * @param {Existence} isOptional
 * @param {Frame} frame
 * @returns {Container | Unknown}
 */
function importedBlock({ state }, loaded, isOptional, { statement }) {
    if (loaded?.status !== "loaded") {
        const isEmpty = loaded?.status === "not-found" && isOptional === "yes";
        return isEmpty ? new Container("block") : UNKNOWN_BLOCK;
    }
    const { root, exports, end } = loaded.module;
    const block = Container.from("block", new View(root, end, true));
    block.variableBase = new View(exports, end);
    block.origin = { statement, time: state.time };
    return block;
}

/**
 * @param {Evaluation} evaluation
 * @param {DirectiveNode} node
 * @param {ReadonlyMap<Node, Result>} args
 * @returns {FunctionContext}
 */
function contextFor({ module, state, budget }, node, args) {
    return createDirectiveContext(node, module.file, args, state.time, budget);
}

/** @type {ReadonlyMap<string, DirectiveFn>} By name, without the `@` */
export const DIRECTIVES = new Map([
    ["bconf", checkOptions],
    ["import", importFile],
    ["export", exportVariables],
    ["type", createType],
    ["schema", checkSchema],
    ["declare", declareFunction],
]);

/** @type {readonly string[]} */
export const BUILTIN_DIRECTIVES = [...DIRECTIVES.keys()];
