/* oxlint-disable no-await-in-loop -- a document is evaluated in order */
// The built-in directives. Each one gets the evaluation, the call, and the frame for its arguments.
// It returns the value of the call, or `undefined` if it has no result.

import {
    BlockValue,
    type FunctionContext,
    type ScopedContext,
    type Value as PlainValue,
} from "bconfjs";
import { bconfDirective, exportDirective, importDirective } from "bconfjs/core";
import type { DirectiveNode, Node, VariablePathNode } from "bconfjs/tooling";
import type { Evaluation } from "./evaluate.ts";
import { attempt, createContext, createDirectiveContext } from "./functions.ts";
import { isRemote, resolveImport } from "./imports.ts";
import type {
    DirectiveFn,
    Frame,
    ImportRecord,
    LoadedImport,
    PathResult,
    Result,
} from "./internal.ts";
import { quote, rangeOf } from "./syntax.ts";
import type { Existence, Segment } from "./types.ts";
import { ANYTHING, Container, Unknown, View, both } from "./values.ts";

const UNKNOWN_BLOCK = new Unknown(["block"]);

const checkOptions: DirectiveFn = async (evaluation, node, frame) => {
    const args = await evaluation.evaluateArguments(node, frame);
    const ctx = contextFor(evaluation, node, args);
    await attempt(evaluation.reporter, frame, () => bconfDirective(node.args, ctx));
    return undefined;
};

const createType: DirectiveFn = async (evaluation, node, frame) => {
    await evaluation.evaluateArguments(node, { ...frame, isType: true });
    return { value: UNKNOWN_BLOCK };
};

const checkSchema: DirectiveFn = async (evaluation, node, frame) => {
    await evaluation.evaluateArguments(node, { ...frame, isType: true });
    return undefined;
};

const declareFunction: DirectiveFn = async (evaluation, node, frame) => {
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
 */
const exportVariables: DirectiveFn = async (evaluation, node, frame) => {
    const { module, reporter, state } = evaluation;
    const [block, ...others] = node.args;
    if (block?.type !== "block" || others.length > 0) {
        const isReached = both(frame.isReached, "maybe");
        const args = await evaluation.evaluateArguments(node, { ...frame, isReached });
        const ctx = contextFor(evaluation, node, args);
        ctx.scoped = (): ScopedContext => ({ ...ctx, run: async (): Promise<void> => {} });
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
        let exported: PathResult = { value: ANYTHING };
        const resolveIn =
            (from: Frame, role: "export" | undefined): FunctionContext["resolve"] =>
            async (variable) => {
                const { segments } = variable as VariablePathNode;
                const parts = await evaluation.readParts(segments, from);
                exported = evaluation.evaluatePath(parts, from, role);
                // This is only passed on to `export`, which uses `exported` instead.
                return null;
            };
        const ctx = createContext(node, module.file);
        ctx.resolve = resolveIn(outer, "export");
        ctx.scoped = (): ScopedContext => ({
            ...ctx,
            resolve: resolveIn(inner, undefined),
            run: async (): Promise<void> => evaluation.runStatement(statement, inner),
        });
        ctx.export = (name): void => {
            exportVariable(evaluation, name, exported, outer);
        };
        const argument = { ...block, body: [statement] };
        await attempt(reporter, frame, () => exportDirective([argument], ctx));
    }
    scope.times.push(state.time);
    return undefined;
};

function exportVariable(
    { module, state }: Evaluation,
    name: string,
    { value, place, variable }: PathResult,
    frame: Frame,
): void {
    if (variable !== undefined) {
        variable.isExported = true;
    }
    if (frame.isReached === "no") {
        return;
    }
    state.time += 1;
    const segment: Segment = { type: "variable", name };
    state.writeSlot(module.exports, segment, frame.statement, {
        status: frame.isReached === "yes" ? "used" : "possible",
        assigned: { value, place },
        isDirect: true,
    });
    // The last export with a name is the one that other files see.
    module.exports.ensureSlot(segment).variable = variable;
}

const importFile: DirectiveFn = async (evaluation, node, frame) => {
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
    const record: ImportRecord = {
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

/** Reads the arguments of an `@import`. */
async function readImport(
    evaluation: Evaluation,
    node: DirectiveNode,
    frame: Frame,
): Promise<{ specifier: string | undefined; isOptional: Existence }> {
    const args = await evaluation.evaluateArguments(node, frame);
    const found: { specifier: string | undefined; isOptional: Existence } = {
        specifier: undefined,
        isOptional: "no",
    };
    const load = async (
        specifier: string,
        opts?: { optional?: boolean },
    ): Promise<{ block: BlockValue; exports: Map<string, PlainValue> }> => {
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

function reportImport(
    { reporter }: Evaluation,
    { status, file, node, isOptional }: ImportRecord,
    specifier: string | undefined,
    frame: Frame,
): void {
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

function importedBlock(
    { state }: Evaluation,
    loaded: LoadedImport | undefined,
    isOptional: Existence,
    { statement }: Frame,
): Container | Unknown {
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

function contextFor(
    { module, state, budget }: Evaluation,
    node: DirectiveNode,
    args: ReadonlyMap<Node, Result>,
): FunctionContext {
    return createDirectiveContext(node, module.file, args, state.time, budget);
}

/** By name, without the `@`. */
export const DIRECTIVES: ReadonlyMap<string, DirectiveFn> = new Map([
    ["bconf", checkOptions],
    ["import", importFile],
    ["export", exportVariables],
    ["type", createType],
    ["schema", checkSchema],
    ["declare", declareFunction],
]);

/** The names of the built-in directives, without the `@`. */
export const BUILTIN_DIRECTIVES: readonly string[] = [...DIRECTIVES.keys()];
