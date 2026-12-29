/* oxlint-disable no-await-in-loop -- a document is evaluated in order */
// Goes through a file in the order in which it is evaluated, and keeps what it finds. It does what
// the evaluator of `bconfjs` does, but goes on after errors and with values that it does not know.

import { FloatValue, type FunctionContext } from "bconfjs";
import type {
    ArrayLiteralNode,
    BlockLiteralNode,
    DirectiveNode,
    Expression,
    KeyComponent,
    KeyValueNode,
    ModifierNode,
    Node,
    ResolverNode,
    SpreadNode,
    Statement,
    StringLiteralNode,
    WordNode,
} from "bconfjs/tooling";
import { BUILTIN_MODIFIERS, callModifier, describe } from "./builtins.ts";
import { DIRECTIVES } from "./directives.ts";
import { attempt, createContext } from "./functions.ts";
import type {
    Frame,
    ImportLoader,
    Module,
    PathPart,
    PathResult,
    Result,
    Scope,
    StatementRef,
    StoredValue,
    VariableRecord,
    Write,
} from "./internal.ts";
import { findProblems } from "./problems.ts";
import { Reporter } from "./report.ts";
import { State } from "./state.ts";
import { formatPath, parseKeyPath, quote, rangeOf, type Syntax } from "./syntax.ts";
import type { Existence, Kind, Segment } from "./types.ts";
import {
    ANYTHING,
    Budget,
    Container,
    Unknown,
    View,
    asCopy,
    both,
    canBe,
    createArray,
    extendPlace,
    fits,
    isComplete,
    isPrimitive,
    join,
    knownSegments,
    lookup,
    namesIn,
} from "./values.ts";

/** A longer string is unknown. */
const MAX_TEXT_LENGTH = 1_000_000;
/** How deeply `ref()` and `defined()` can be nested in the strings that they read. */
const MAX_REFERENCE_DEPTH = 10;
/** What a nested one costs, because there can be many at every depth. */
const NESTED_REFERENCE_WORK = 1000;

const UNKNOWN_STRING = new Unknown(["string"]);

const PRIMITIVES: readonly Kind[] = ["string", "int", "float", "boolean", "null"];

/** Finds out what a file means. */
export async function evaluateFile(
    file: string,
    syntax: Syntax,
    loader: ImportLoader,
): Promise<Module> {
    const module: Module = {
        file,
        syntax,
        root: new Container("block"),
        exports: new Container("block"),
        end: 0,
        problems: [],
        undefinedNames: [],
        variables: [],
        occurrences: [],
        scopes: new Map(),
        results: new Map(),
        imports: [],
        calls: [],
        declarations: [],
        hasUnknownReads: false,
    };
    await new Evaluation(module, loader).run();
    findProblems(module, loader);
    return module;
}

/** Evaluates the statements and expressions of one file. */
export class Evaluation {
    module: Module;
    loader: ImportLoader;
    reporter: Reporter;
    state: State;
    budget = new Budget();
    /** How many `ref()` and `defined()` are being read, each because of the one before it. */
    #referenceDepth = 0;

    constructor(module: Module, loader: ImportLoader) {
        this.module = module;
        this.loader = loader;
        this.reporter = new Reporter(module);
        this.state = new State(module, this.reporter);
    }

    async run(): Promise<void> {
        const { syntax, root } = this.module;
        const { document } = syntax;
        const scope: Scope = {
            node: document,
            container: root,
            parent: undefined,
            path: [],
            isExposed: false,
            times: [],
        };
        this.module.scopes.set(document, scope);
        await this.#runStatements(document.body, {
            scope,
            isReached: "yes",
            isType: false,
            isExposed: false,
            path: undefined,
            owner: { path: [], name: undefined },
        });
        this.module.end = this.state.time;
    }

    // --- Statements

    async runStatement(statement: Statement, frame: Frame): Promise<void> {
        switch (statement.type) {
            case "keyValue":
                await this.#assign(statement, frame);
                break;
            case "spread":
                await this.#spreadIntoBlock(statement, frame);
                break;
            case "directive":
                await this.#callDirective(statement, frame, true);
                break;
            case "badStatement":
                break;
        }
    }

    /** @param frame Has the scope of the statements */
    async #runStatements(
        statements: readonly Statement[],
        frame: Omit<Frame, "statement">,
    ): Promise<void> {
        const { times } = frame.scope;
        for (const statement of statements) {
            times.push(this.state.time);
            await this.runStatement(statement, { ...frame, statement: this.refer(statement) });
        }
        times.push(this.state.time);
    }

    async #assign(statement: KeyValueNode, frame: Frame): Promise<void> {
        const { op, value: node } = statement;
        const { container, path: scopePath } = frame.scope;
        const parts = await this.readParts(statement.path.segments, frame);
        const segments = knownSegments(parts);
        const path = segments.length === parts.length ? segments : undefined;

        const existing = op === "?=" ? this.state.exists(container, parts) : "no";
        const isReached = both(
            frame.isReached,
            existing === "yes" ? "no" : existing === "no" ? "yes" : "maybe",
        );
        const ownerPath = [...frame.owner.path, ...segments];
        let result: Result = { value: true };
        if (node !== null) {
            result = await this.evaluate(node, {
                ...frame,
                isReached,
                path: scopePath && path && [...scopePath, ...path],
                owner: { path: ownerPath, name: formatPath(ownerPath) },
            });
        }
        if (this.module.syntax.isInterrupted(statement)) {
            result = { value: ANYTHING };
        }

        this.state.time += 1;
        this.state.write(parts, result, WRITE_STATUS[existing], frame);
    }

    async #spreadIntoBlock(node: SpreadNode, frame: Frame): Promise<void> {
        const { container } = frame.scope;
        const { value, place } = await this.evaluate(node.source, { ...frame, path: undefined });
        this.state.time += 1;

        if (!canBe(value, ["block"])) {
            this.reporter.wrongType(node.source, "Spread source", "a block", value, frame);
            return;
        }
        const view = value instanceof Container ? this.state.view(value) : value;
        // The first check is not about the names, which already take long to find.
        const names = view instanceof View && this.budget.take(1) ? namesIn(view, "key") : [];
        if (!(view instanceof View) || !this.budget.take(names.length)) {
            this.state.writeUnclear(container, frame.statement);
            return;
        }
        if (!isComplete(view)) {
            this.state.writeUnclear(container, frame.statement);
        }
        for (const name of names) {
            const segment: Segment = { type: "key", name };
            const found = lookup(view, segment);
            this.state.writeSlot(container, segment, frame.statement, {
                status: found.exists === "yes" ? "used" : "possible",
                assigned: {
                    value: asCopy(found.value),
                    place: extendPlace(place ?? { view, path: [] }, segment),
                },
                isDirect: place === undefined,
                definition: found.slot?.definition,
            });
        }
    }

    // --- Expressions

    async evaluate(node: Expression | WordNode, frame: Frame): Promise<Result> {
        let result: Result;
        switch (node.type) {
            case "null":
                return { value: null };
            case "int":
            case "boolean":
                return { value: node.value };
            case "float":
                return { value: new FloatValue(node.value) };
            case "badExpression":
                return { value: ANYTHING };
            case "word":
                return node.value === null ? { value: ANYTHING } : this.evaluate(node.value, frame);
            case "string":
                result = await this.#evaluateString(node, frame);
                break;
            case "array":
                result = await this.#evaluateArray(node, frame);
                break;
            case "block":
                result = await this.#evaluateBlock(node, frame);
                break;
            case "variable":
                result = this.evaluatePath(
                    await this.readParts(node.segments, frame),
                    frame,
                    "read",
                );
                break;
            case "modifier":
                result = await this.#callModifier(node, frame);
                break;
            case "resolver":
                result = await this.#evaluateResolver(node, frame);
                break;
            case "directive":
                result = await this.#callDirective(node, frame);
                break;
        }
        this.module.results.set(node, { result, time: this.state.time });
        return result;
    }

    async #evaluateBlock(node: BlockLiteralNode, frame: Frame): Promise<Result> {
        const container = new Container("block");
        const scope = this.createScope(node, container, frame);
        await this.#runStatements(node.body, { ...frame, scope });
        return { value: container };
    }

    async #evaluateArray(node: ArrayLiteralNode, frame: Frame): Promise<Result> {
        const { results, isComplete: hasAll } = await this.#evaluateList(node.values, frame);
        const array = createArray(results, frame.statement, this.state.time);
        if (!hasAll) {
            array.isOpen = true;
            array.length = undefined;
        }
        return { value: array };
    }

    /**
     * Evaluates the items of an array or the arguments of a modifier.
     *
     * @returns Only the ones whose position is known
     */
    async #evaluateList(
        nodes: readonly (Expression | SpreadNode)[],
        frame: Frame,
    ): Promise<{ results: Result[]; isComplete: boolean }> {
        const results: Result[] = [];
        let isKnown = true;
        for (const node of nodes) {
            if (node.type !== "spread") {
                const segment: Segment = { type: "index", index: results.length };
                const path = isKnown ? frame.path && [...frame.path, segment] : undefined;
                const result = await this.evaluate(node, { ...frame, path });
                isKnown &&= node.type !== "badExpression";
                if (isKnown) {
                    results.push(result);
                }
                continue;
            }

            const { value, place } = await this.evaluate(node.source, {
                ...frame,
                path: undefined,
            });
            if (!canBe(value, ["array"])) {
                this.reporter.wrongType(node.source, "Spread source", "an array", value, frame);
            }
            const view = value instanceof Container ? this.state.view(value) : value;
            const count =
                view instanceof View && view.kind === "array" ? view.container.length : undefined;
            isKnown &&= count !== undefined && this.budget.take(count);
            if (!isKnown) {
                continue;
            }
            for (let index = 0; index < (count ?? 0); index += 1) {
                const segment: Segment = { type: "index", index };
                const array = view as View;
                results.push({
                    value: asCopy(lookup(array, segment).value),
                    place: extendPlace(place ?? { view: array, path: [] }, segment),
                });
            }
        }
        return { results, isComplete: isKnown };
    }

    async #evaluateString(node: StringLiteralNode, frame: Frame): Promise<Result> {
        let text: string | undefined = "";
        for (const chunk of node.chunks) {
            let part: string | undefined;
            switch (chunk.type) {
                case "textChunk":
                    part = chunk.text;
                    break;
                case "escapeSequenceChunk":
                    part = chunk.value;
                    break;
                case "embeddedValueChunk": {
                    const { value } = await this.evaluate(chunk.value, {
                        ...frame,
                        path: undefined,
                    });
                    if (!canBe(value, PRIMITIVES)) {
                        const expected = "a primitive value";
                        this.reporter.wrongType(chunk, "Embedded value", expected, value, frame);
                    }
                    part = isPrimitive(value) ? String(value) : undefined;
                    break;
                }
                case "badExpression":
                    break;
            }
            text = text === undefined || part === undefined ? undefined : text + part;
            if (text !== undefined && text.length > MAX_TEXT_LENGTH) {
                text = undefined;
            }
        }
        if (text !== undefined && !this.budget.takeText(text)) {
            text = undefined;
        }
        return { value: text ?? UNKNOWN_STRING };
    }

    async #evaluateResolver(node: ResolverNode, frame: Frame): Promise<Result> {
        const candidates: Result[] = [];
        // Whether the next branch is reached, if the resolver is.
        let isNext: Existence = "yes";
        let canFail = false;
        for (const { condition, value: node_ } of node.branches) {
            let isMet: Existence = "yes";
            if (condition !== undefined) {
                const inner = {
                    ...frame,
                    path: undefined,
                    isReached: both(frame.isReached, isNext),
                };
                const { value } = await this.evaluate(condition, inner);
                if (!canBe(value, ["boolean"])) {
                    this.reporter.wrongType(
                        condition,
                        "Resolver condition",
                        "a boolean",
                        value,
                        inner,
                    );
                }
                isMet = value === true ? "yes" : value === false ? "no" : "maybe";
                canFail ||= isMet === "maybe";
            }

            const isTaken = both(isNext, isMet);
            const result = await this.evaluate(node_, {
                ...frame,
                path: isTaken === "yes" ? frame.path : undefined,
                isReached: both(frame.isReached, isTaken),
            });
            if (isTaken !== "no") {
                candidates.push(result);
            }
            isNext = both(isNext, isMet === "yes" ? "no" : isMet === "no" ? "yes" : "maybe");
        }

        if (candidates.length === 0) {
            if (!canFail) {
                const reason = "Resolver did not match any branch";
                this.reporter.report(frame, "eval.resolver-no-match", reason, node);
            }
            return { value: ANYTHING };
        }
        return join(candidates);
    }

    // --- Paths

    /** Reads the names in a path, which can have embedded values. */
    async readParts(nodes: readonly KeyComponent[], frame: Frame): Promise<PathPart[]> {
        const parts: PathPart[] = [];
        for (const node of nodes) {
            let segment: Segment | undefined;
            switch (node.type) {
                case "identifier":
                    segment = { type: "key", name: node.name };
                    break;
                case "variableKey":
                    segment = { type: "variable", name: node.name };
                    break;
                case "indexKey":
                    segment = { type: "index", index: node.index };
                    break;
                case "string": {
                    const { value } = await this.evaluate(node, { ...frame, path: undefined });
                    if (value === "") {
                        const reason = "Quoted key cannot resolve to an empty string";
                        this.reporter.report(frame, "eval.invalid-key", reason, node);
                    } else if (typeof value === "string") {
                        segment = { type: "key", name: value };
                    }
                    break;
                }
                case "badExpression":
                    break;
            }
            parts.push({ segment, node });
        }
        return parts;
    }

    /**
     * Reads the value of a variable path, which starts in the nearest scope that has the variable.
     *
     * @param role `undefined` to not keep where it is used
     */
    evaluatePath(
        parts: readonly PathPart[],
        frame: Frame,
        role: "read" | "export" | undefined,
    ): PathResult {
        const first = parts[0]?.segment;
        if (first?.type !== "variable") {
            return { value: ANYTHING };
        }
        let scope: Scope | undefined = frame.scope;
        while (
            scope !== undefined &&
            lookup(this.state.view(scope.container), first).exists === "no"
        ) {
            scope = scope.parent;
        }
        return this.#readPath(parts, (scope ?? frame.scope).container, frame, role);
    }

    /** Reads a path from a block. */
    #readPath(
        parts: readonly PathPart[],
        container: Container,
        frame: Frame,
        role: "read" | "export" | undefined,
    ): PathResult {
        const start = this.state.view(container);
        const segments = knownSegments(parts);
        let current: StoredValue = start;
        let variable: VariableRecord | undefined;
        let isValid = true;
        for (const [index, part] of parts.entries()) {
            const { segment, node } = part;
            if (segment === undefined) {
                return { value: ANYTHING };
            }

            variable = undefined;
            if (current instanceof View && fits(segment, current)) {
                const { exists, value, slot } = lookup(current, segment);
                if (exists === "no") {
                    this.reporter.missing(current, segment, node, frame);
                    isValid = false;
                }
                variable = slot?.variable;
                current = value;
            } else {
                if (!canBe(current, [segment.type === "index" ? "array" : "block"])) {
                    this.reporter.mismatch(current, part, frame);
                    isValid = false;
                }
                current = ANYTHING;
            }

            if (role !== undefined) {
                this.module.occurrences.push({
                    role,
                    range: rangeOf(node),
                    segment,
                    place: { view: start, path: segments.slice(0, index + 1) },
                    variable,
                });
            }
        }
        return isValid
            ? { value: asCopy(current), place: { view: start, path: segments }, variable }
            : { value: ANYTHING };
    }

    // --- Modifiers

    async #callModifier(node: ModifierNode, frame: Frame): Promise<Result> {
        const { name } = node;
        const isBuiltin = BUILTIN_MODIFIERS.has(name);
        this.module.calls.push({
            node,
            isReached: frame.isReached,
            isBuiltin,
            name: frame.owner.name,
        });
        const args = await this.#evaluateList(node.args, {
            ...frame,
            path: undefined,
            isExposed: frame.isExposed || !isBuiltin,
        });
        if (!isBuiltin) {
            this.#allowExports(frame);
            return { value: ANYTHING };
        }

        const isReference = name === "ref" || name === "defined";
        const path = args.results[0]?.value;
        const result = await attempt(this.reporter, frame, () => {
            const ctx = createContext(node, this.module.file);
            const isAlone = args.isComplete && args.results.length === 1;
            if (isReference && isAlone && typeof path === "string") {
                return this.#readReference(node, path, frame, ctx);
            }
            const { statement } = frame;
            return callModifier(name, args, ctx, statement, this.state.time, this.budget);
        });
        if (isReference && typeof path !== "string") {
            this.module.hasUnknownReads = true;
        }
        return result ?? { value: ANYTHING };
    }

    /** Evaluates `ref()` or `defined()`. */
    async #readReference(
        node: ModifierNode,
        text: string,
        frame: Frame,
        ctx: FunctionContext,
    ): Promise<Result> {
        // The names have a place in the document if the path is written there without escapes.
        const [arg] = node.args;
        const [chunk] = arg?.type === "string" ? arg.chunks : [];
        const hasPlace =
            chunk?.type === "textChunk" &&
            this.module.syntax.source.slice(chunk.start, chunk.end) === text;
        const nodes = parseKeyPath(text, hasPlace ? chunk.start : 0);
        if (nodes === undefined) {
            return ctx.fail(`Invalid key path ${quote(text)}`, { code: "eval.invalid-key" });
        }

        // A string with a value in it can read itself again, without end.
        const work = this.#referenceDepth === 0 ? 0 : NESTED_REFERENCE_WORK;
        if (this.#referenceDepth >= MAX_REFERENCE_DEPTH || !this.budget.take(work)) {
            this.module.hasUnknownReads = true;
            return { value: ANYTHING };
        }

        const { occurrences } = this.module;
        const { length } = occurrences;
        const root = this.module.scopes.get(this.module.syntax.document) as Scope;
        // Everything that can be wrong is reported at the call instead.
        const inner = { ...frame, scope: root, isReached: both(frame.isReached, "maybe") };
        this.#referenceDepth += 1;
        const parts = await this.readParts(nodes, inner).finally(() => {
            this.#referenceDepth -= 1;
        });
        const { container } = root;
        const exists = this.state.exists(container, parts);
        const result = this.#readPath(parts, container, inner, "read");
        if (!hasPlace) {
            occurrences.length = length;
            this.module.hasUnknownReads = true;
        }
        if (node.name === "defined") {
            return {
                value: exists === "maybe" ? new Unknown(["boolean"]) : exists === "yes",
            };
        }
        if (exists === "no") {
            this.reporter.undefinedName(frame, "eval.undefined-key", text, node, parts);
            return { value: ANYTHING };
        }
        return result;
    }

    // --- Directives

    async #callDirective(node: DirectiveNode, frame: Frame, isStatement = false): Promise<Result> {
        const directive = DIRECTIVES.get(node.name.slice(1));
        this.module.calls.push({
            node,
            isReached: frame.isReached,
            isBuiltin: directive !== undefined,
            name: frame.owner.name,
        });

        const owner = { ...frame.owner, name: frame.owner.name ?? node.name };
        const inner = { ...frame, owner, path: undefined };
        if (directive === undefined) {
            // It decides itself which arguments to evaluate.
            const isReached = both(frame.isReached, "maybe");
            await this.evaluateArguments(node, { ...inner, isReached, isExposed: true });
            this.#allowExports(frame);
            return { value: ANYTHING };
        }

        const result = await directive(this, node, inner);
        if (isStatement && result !== undefined) {
            const produced = describe(result.value);
            const reason = `Directive ${quote(node.name)} must produce no result as a statement but produced ${produced}`;
            this.reporter.report(frame, "eval.function-failed", reason, node);
        }
        return result ?? { value: null };
    }

    /** Custom functions can also export variables. */
    #allowExports({ isReached }: Frame): void {
        if (isReached !== "no") {
            this.module.exports.isOpen = true;
        }
    }

    /** @returns The value of each argument */
    async evaluateArguments(node: DirectiveNode, frame: Frame): Promise<Map<Node, Result>> {
        const results = new Map<Node, Result>();
        for (const arg of node.args) {
            results.set(arg, await this.evaluate(arg, frame));
        }
        return results;
    }

    // --- Other

    refer(node: Statement): StatementRef {
        return { module: this.module, node };
    }

    /** Creates the scope of a block in the place of a value. */
    createScope(
        node: Scope["node"],
        container: Container,
        { scope: parent, path, isExposed }: Frame,
    ): Scope {
        const scope: Scope = { node, container, parent, path, isExposed, times: [] };
        this.module.scopes.set(node, scope);
        return scope;
    }
}

/** What a statement does to a value that may already exist, which only `?=` checks. */
const WRITE_STATUS: Record<Existence, Write["status"]> = {
    no: "used",
    maybe: "possible",
    yes: "skipped",
};
