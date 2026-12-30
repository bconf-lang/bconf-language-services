// The built-in directives. Each one gets the evaluation, the call, and the frame for its arguments.
// It returns the value of the call, or `undefined` if it has no result.
//
// The ones in `bconfjs` need values that are completely known, and wait for each of them. These check
// their arguments in the same way, as far as they are known.

import type { DirectiveNode, Statement } from "bconfjs/tooling";
import { addDeclarations, readDeclaration } from "./declarations.ts";
import type { Evaluation } from "./evaluate.ts";
import { checkImport, isRemoteUrl, resolveImport } from "./imports.ts";
import { locateValue, rangeOfSpot } from "./locate.ts";
import type { Frame, ImportRecord } from "./state.ts";
import { findIntendedName, addSuggestion } from "./suggest.ts";
import { quoteForMessage, rangeOf, rangeOfFirstLine } from "./syntax.ts";
import { hasOpenSelf, typeOfType } from "./type-data.ts";
import { SUPPORTED_VERSIONS } from "./type-info.ts";
import { readType } from "./type-reader.ts";
import type { Existence, Kind, Problem, ProblemCode, Segment } from "./types.ts";
import {
    ANYTHING,
    createShared,
    Container,
    View,
    bothExist,
    canBe,
    isPrimitive,
    lookup,
    namesIn,
    type Unknown,
    type Primitive,
    type Result,
    type StoredValue,
} from "./values.ts";
import type { LoadedImport } from "./workspace.ts";
import {
    expectedButFound,
    quoteWritten,
    writeFound,
    writeKinds,
    writeNode,
    writeOptions,
    writeWrongCount,
} from "./write.ts";

type DirectiveFn = (
    evaluation: Evaluation,
    node: DirectiveNode,
    frame: Frame,
) => Result | undefined;

const UNKNOWN_BLOCK = createShared(["block"]);

const checkOptions: DirectiveFn = (evaluation, node, frame) => {
    const call = new DirectiveCall(evaluation, node, frame);
    if (call.hasCount(1)) {
        const version = call.readOption(0, "version", "string");
        if (typeof version === "string" && !SUPPORTED_VERSIONS.includes(version)) {
            const what = quoteWritten(writeOptions(SUPPORTED_VERSIONS));
            const reason = expectedButFound(what, writeFound(version));
            call.failInOption("eval.unsupported-version", reason, 0, "version", "value");
        }
    }
    return undefined;
};

const createType: DirectiveFn = (evaluation, node, frame) =>
    readType(evaluation, node.args, node, { ...frame, isType: true });

const checkSchema: DirectiveFn = (evaluation, node, frame) => {
    const { module, reporter } = evaluation;
    const type = typeOfType(
        readType(evaluation, node.args, node, { ...frame, isType: true }).value,
    );
    if (hasOpenSelf(type.data)) {
        const reason = "`self` can only be used inside a block type";
        reporter.report(frame, "eval.invalid-type", reason, node.args[0] ?? node);
        return undefined;
    }
    if (frame.isDeclaration) {
        return undefined;
    }
    // Blocks are checked as they are at the end of the file.
    module.schemas.push({
        container: frame.scope.container,
        type,
        range: rangeOfFirstLine(node, module.syntax.source),
        isReached: frame.isSilent === true ? "no" : frame.isReached,
    });
    return undefined;
};

const declareFunction: DirectiveFn = (evaluation, node, frame) => {
    readDeclaration(evaluation, node, frame);
    return undefined;
};

/**
 * Exports each variable in the block by itself, so that the others still work if one is not valid.
 * The block has its own scope, which nothing else can read.
 */
const exportVariables: DirectiveFn = (evaluation, node, frame) => {
    const { module, state } = evaluation;
    const [block, ...others] = node.args;
    if (block?.type !== "block" || others.length > 0) {
        const isReached = bothExist(frame.isReached, "maybe");
        evaluation.evaluateAll(node.args, { ...frame, isReached, isSilent: true });
        if (node.args.length !== 1 || block === undefined) {
            const reason = writeWrongCount(node.args.length, 1, 1);
            evaluation.reporter.report(frame, "eval.invalid-argument", reason, node);
            return undefined;
        }
        // These can be a block, but it has to be written here.
        const canBeBlock = ["variable", "modifier", "directive", "resolver"].includes(block.type);
        const what = canBeBlock ? "a literal block" : "`block`";
        const reason = expectedButFound(what, writeNode(block, module.syntax.source));
        evaluation.reporter.report(frame, "eval.type-mismatch", reason, block);
        return undefined;
    }

    const scope = evaluation.createScope(block, new Container("block"), frame, undefined);
    for (const statement of block.body) {
        scope.times.push(state.time);
        if (statement.type !== "badStatement") {
            const outer = { ...frame, statement: { module, node: statement } };
            exportStatement(evaluation, statement, outer, { ...outer, scope });
        }
    }
    scope.times.push(state.time);
    return undefined;
};

/**
 * @param outer Where the directive is, which has the variable of a standalone export
 * @param inner The scope of the block
 */
function exportStatement(
    evaluation: Evaluation,
    statement: Statement,
    outer: Frame,
    inner: Frame,
): void {
    const { module, reporter, state } = evaluation;
    const [first, ...rest] = statement.type === "keyValue" ? statement.path.segments : [];
    if (statement.type !== "keyValue" || first?.type !== "variableKey") {
        const reason = "Only variables can be exported";
        reporter.report(outer, "eval.invalid-argument", reason, statement);
        return;
    }
    const isStandalone = statement.value === null;
    if (isStandalone && rest.length > 0) {
        const reason = "Cannot export a part of a variable";
        reporter.report(outer, "eval.invalid-argument", reason, statement);
        return;
    }
    if (!isStandalone) {
        evaluation.runStatement(statement, inner);
    }

    const segment: Segment = { type: "variable", name: first.name };
    const { value, place, variable } = evaluation.evaluatePath(
        [{ segment, node: first }],
        isStandalone ? outer : inner,
        isStandalone ? "export" : undefined,
    );
    if (variable !== undefined) {
        variable.isExported = true;
    }
    if (outer.isReached !== "no") {
        state.time += 1;
        const slot = state.writeSlot(module.exports, segment, outer.statement, {
            status: outer.isReached === "yes" ? "used" : "possible",
            assigned: { value, place },
            isDirect: true,
        });
        // The last export with a name is the one that other files see.
        slot.variable = variable;
    }
}

const importFile: DirectiveFn = (evaluation, node, frame) => {
    const { module, loader, reporter } = evaluation;
    const { specifier, isOptional } = readImport(new DirectiveCall(evaluation, node, frame));
    const file = specifier === undefined ? undefined : resolveImport(specifier, module.file);
    const isSkipped = frame.isReached === "no";
    const loaded =
        file === undefined || isSkipped
            ? undefined
            : loader.load(file, frame.isReached === "yes", evaluation.depth);

    const [path = node] = node.args;
    const isLiteral = path.type === "string" && path.chunks.length === 1;
    const status = loaded?.status ?? (file !== undefined && isSkipped ? "skipped" : "unknown");
    module.imports.push({
        node,
        range: rangeOf(node),
        path: rangeOf((isLiteral ? path.chunks[0] : undefined) ?? path),
        file: loaded?.file ?? file,
        status,
        module: loaded?.module,
        isOptional,
        isReached: frame.isReached,
    } satisfies ImportRecord);
    if (loaded?.module !== undefined) {
        addDeclarations(module, loaded.module, frame.isReached);
    }

    if (status === "not-found" && isOptional === "no") {
        const reason = `File ${quoteForMessage(specifier)} was not found`;
        // A directive that is not known can still do something with it, which would fail as well.
        reporter.report({ ...frame, isSilent: false }, "eval.file-load-failed", reason, path);
    } else if (status === "invalid") {
        const reason = `File ${quoteForMessage(specifier)} is not valid UTF-8`;
        reporter.report(frame, "syntax.unexpected", reason, path);
    } else if (status === "not-allowed") {
        const kind = isRemoteUrl(loaded?.file ?? file ?? "") ? "Remote file" : "File";
        const reason = `${kind} ${quoteForMessage(specifier)} is not loaded`;
        reporter.report({ ...frame, isReached: "yes" }, "import.not-loaded", reason, path, "info");
    } else if (specifier !== undefined && file === undefined && !isSkipped) {
        const reason = `File ${quoteForMessage(specifier)} is not loaded, because this file is not saved`;
        const certain = { ...frame, isReached: "yes" as const };
        reporter.report(certain, "import.not-loaded", reason, path, "info");
    }
    return { value: importedBlock(evaluation, loaded, isOptional, frame) };
};

/** Reads the arguments of an `@import`. */
function readImport(call: DirectiveCall): { specifier: string | undefined; isOptional: Existence } {
    const [, options] = call.node.args;
    const hasCount = call.hasCount(1, 2);
    const path = call.readString(0);
    const { specifier, reason } =
        path === undefined ? {} : checkImport(path, call.evaluation.module.file);
    if (reason !== undefined) {
        const reported = `Cannot import ${quoteForMessage(path)}: ${reason}`;
        call.fail("eval.invalid-import", reported, call.node.args[0]);
    }
    // Options that are not known or not valid do not change which file it is.
    let isOptional: Existence = options === undefined ? "no" : "maybe";
    if (hasCount && options !== undefined && specifier !== undefined) {
        const option = call.readOption(1, "optional", "boolean");
        if (option !== ANYTHING) {
            isOptional = option === true ? "yes" : "no";
        }
    }
    return { specifier, isOptional };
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

/** The arguments of a call. Only the first thing that is wrong with them is reported. */
class DirectiveCall {
    evaluation: Evaluation;
    node: DirectiveNode;
    #frame: Frame;
    #values: readonly StoredValue[];
    #hasFailed = false;

    constructor(evaluation: Evaluation, node: DirectiveNode, frame: Frame) {
        this.evaluation = evaluation;
        this.node = node;
        this.#frame = frame;
        this.#values = evaluation.evaluateAll(node.args, frame);
    }

    /** @param at What to mark, if it is not the directive */
    fail(code: ProblemCode, reason: string, at: { start: number } = this.node): void {
        if (!this.#hasFailed) {
            this.#hasFailed = true;
            this.evaluation.reporter.report(this.#frame, code, reason, at);
        }
    }

    /** Checks how many arguments there are. */
    hasCount(min: number, max = min): boolean {
        const { length } = this.node.args;
        const isValid = length >= min && length <= max;
        if (!isValid) {
            this.fail("eval.invalid-argument", writeWrongCount(length, min, max));
        }
        return isValid;
    }

    /** @returns `undefined` if it is wrong or not known */
    readString(index: number): string | undefined {
        const value = this.#read(index, "string");
        return typeof value === "string" ? value : undefined;
    }

    /**
     * Reads a block that can only have one option.
     *
     * @returns `undefined` if the option is not set, or `ANYTHING` if it is wrong or not known
     */
    readOption(index: number, option: string, kind: Kind): Primitive | Unknown | undefined {
        const { state, budget } = this.evaluation;
        const value = this.#read(index, "block");
        const view = value instanceof Container ? state.view(value) : value;
        const names = view instanceof View && budget.take(1) ? namesIn(view, "key") : [];
        if (!(view instanceof View) || !budget.take(names.length)) {
            return ANYTHING;
        }

        for (const name of names) {
            const found = lookup(view, { type: "key", name });
            const isValid = name === option && canBe(found.value, [kind]);
            if (found.exists === "yes" && !isValid) {
                const isOption = name === option;
                const reason = isOption
                    ? expectedButFound(quoteForMessage(writeKinds([kind])), writeFound(found.value))
                    : `Unknown option ${quoteForMessage(name)}`;
                const part = isOption ? "value" : "key";
                const problem = this.failInOption(
                    "eval.invalid-argument",
                    reason,
                    index,
                    name,
                    part,
                );
                if (
                    problem !== undefined &&
                    !isOption &&
                    findIntendedName(name, [option]) === option
                ) {
                    addSuggestion(problem, option);
                }
                return ANYTHING;
            }
        }
        const { exists, value: found } = lookup(view, { type: "key", name: option });
        if (exists === "no") {
            return undefined;
        }
        return exists === "yes" && isPrimitive(found) ? found : ANYTHING;
    }

    /** Marks the key or value of an option in the block that is an argument. */
    failInOption(
        code: ProblemCode,
        reason: string,
        index: number,
        option: string,
        part: "key" | "value",
    ): Problem | undefined {
        const { module, state } = this.evaluation;
        const node = this.node.args[index];
        const value = this.#values[index];
        const view = value instanceof Container ? state.view(value) : value;
        const spot =
            view instanceof View
                ? locateValue(module, view, [option], {
                      expression: node,
                      statement: this.#frame.statement,
                  })
                : undefined;
        const range = spot && rangeOfSpot(module, spot, part);
        if (this.#hasFailed || range === undefined) {
            this.fail(code, reason, node);
            return undefined;
        }
        this.#hasFailed = true;
        return this.evaluation.reporter.reportAt(this.#frame, code, reason, range);
    }

    /** @returns `ANYTHING` if it is wrong */
    #read(index: number, kind: Kind): StoredValue {
        const node = this.node.args[index];
        const value = this.#values[index];
        // A word is only a name here, also if it is one of a value.
        const isName = value === undefined || node === undefined || node.type === "word";
        if (!isName && canBe(value, [kind])) {
            return value;
        }
        const { source } = this.evaluation.module.syntax;
        const found = isName ? writeNode(node, source) : writeFound(value);
        const reason = expectedButFound(quoteForMessage(writeKinds([kind])), found);
        this.fail("eval.type-mismatch", reason, node);
        return ANYTHING;
    }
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
