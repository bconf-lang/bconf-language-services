// Goes through a file in the order in which it is evaluated, and keeps what it finds. It does what
// the evaluator of `bconfjs` does, but goes on after errors and with values that it does not know.

import { FloatValue } from "bconfjs";
import type {
    ArrayLiteralNode,
    BlockLiteralNode,
    DirectiveNode,
    Expression,
    KeyComponent,
    KeyValueNode,
    ModifierNode,
    ResolverNode,
    SpreadNode,
    Statement,
    StringLiteralNode,
    WordNode,
} from "bconfjs/tooling";
import { BUILTIN_MODIFIERS, callModifier, type Arguments } from "./builtins.ts";
import { resolveCalls, setResult } from "./declarations.ts";
import { DIRECTIVES } from "./directives.ts";
import { OccurrenceRecord } from "./present.ts";
import { Reporter, describe, findProblems } from "./problems.ts";
import { State, type Frame, type Module, type Scope, type VariableRecord } from "./state.ts";
import { formatPath, parseKeyPath, quote, rangeOf, type Syntax } from "./syntax.ts";
import { KINDS } from "./type-info.ts";
import type { Existence, Segment } from "./types.ts";
import {
    ANYTHING,
    Budget,
    Container,
    PRIMITIVES,
    Unknown,
    View,
    asCopy,
    both,
    canBe,
    shouldBe,
    createArray,
    fits,
    isComplete,
    isPrimitive,
    join,
    lookup,
    namesIn,
    placeIn,
    type PathPart,
    type ReadValue,
    type Result,
    type StoredValue,
    type Write,
} from "./values.ts";
import type { ImportLoader } from "./workspace.ts";

/** A longer string is unknown. */
const MAX_TEXT_LENGTH = 1_000_000;
/** How deeply `ref()` and `defined()` can be nested in the strings that they read. */
const MAX_REFERENCE_DEPTH = 10;
/** What a nested one costs, because there can be many at every depth. */
const NESTED_REFERENCE_WORK = 1000;

const UNKNOWN_STRING = new Unknown(["string"]);

/** Finds out what a file means. */
export function evaluateFile(file: string, syntax: Syntax, loader: ImportLoader): Module {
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
        assignments: [],
        blocks: [],
        resolvers: [],
        scopes: new Map(),
        results: new Map(),
        imports: [],
        calls: [],
        declarations: [],
        declared: new Map(),
        customCalls: [],
        schemas: [],
        hasUnknownReads: false,
    };
    const evaluation = new Evaluation(module, loader);
    evaluation.run();
    resolveCalls(module);
    findProblems(module, evaluation.budget, loader.isCircular);
    return module;
}

/** Evaluates the statements and expressions of one file. */
export class Evaluation {
    module: Module;
    loader: ImportLoader;
    reporter: Reporter;
    state: State;
    budget = new Budget();
    /** How many expressions the current one is nested in. */
    depth = 0;
    /** How many `ref()` and `defined()` are being read, each because of the one before it. */
    #referenceDepth = 0;

    constructor(module: Module, loader: ImportLoader) {
        this.module = module;
        this.loader = loader;
        this.reporter = new Reporter(module);
        this.state = new State(module, this.reporter);
    }

    run(): void {
        const { document } = this.module.syntax;
        const scope: Scope = {
            node: document,
            container: this.module.root,
            parent: undefined,
            path: [],
            isExposed: false,
            times: [],
        };
        this.module.scopes.set(document, scope);
        this.#runStatements(document.body, {
            scope,
            isReached: "yes",
            isDeclaration: false,
            isType: false,
            isExposed: false,
            owner: undefined,
        });
        this.module.end = this.state.time;
    }

    // --- Statements

    runStatement(statement: Statement, frame: Frame): void {
        switch (statement.type) {
            case "keyValue":
                this.#assign(statement, frame);
                break;
            case "spread":
                this.#spreadIntoBlock(statement, frame);
                break;
            case "directive":
                this.#callDirective(statement, frame, true);
                break;
            case "badStatement":
                frame.scope.container.isBroken = true;
                break;
        }
    }

    /** @param frame Has the scope of the statements */
    #runStatements(statements: readonly Statement[], frame: Omit<Frame, "statement">): void {
        const { times } = frame.scope;
        for (const statement of statements) {
            times.push(this.state.time);
            this.runStatement(statement, {
                ...frame,
                statement: { module: this.module, node: statement },
            });
        }
        times.push(this.state.time);
    }

    #assign(statement: KeyValueNode, frame: Frame): void {
        const { op, value: node } = statement;
        const { container, path: scopePath } = frame.scope;
        const parts = this.readParts(statement.path.segments, frame);
        const segments = knownSegments(parts);

        const existing = op === "?=" ? this.state.exists(container, parts, segments) : "no";
        let result: Result = { value: true };
        if (node !== null) {
            const isAssigned = existing === "yes" ? "no" : existing === "no" ? "yes" : "maybe";
            const isKnown = segments.length === parts.length;
            const { owner } = frame;
            result = this.evaluate(
                node,
                {
                    ...frame,
                    isReached: both(frame.isReached, isAssigned),
                    owner: typeof owner === "object" ? [...owner, ...segments] : segments,
                },
                isKnown && scopePath ? [...scopePath, ...segments] : undefined,
            );
        }
        if (this.module.syntax.isInterrupted(statement)) {
            result = { value: ANYTHING };
        }

        this.state.time += 1;
        this.state.write(parts, segments, result, WRITE_STATUS[existing], frame);
        if (!frame.isType) {
            const { assignments, occurrences } = this.module;
            assignments.push({
                node: statement,
                isReached: frame.isReached,
                isSkipped: existing,
                target: segments.length === parts.length ? occurrences.at(-1) : undefined,
            });
        }
    }

    #spreadIntoBlock(node: SpreadNode, frame: Frame): void {
        const { container } = frame.scope;
        const { value, place } = this.evaluate(node.source, frame);
        this.state.time += 1;

        if (!shouldBe(value, ["block"])) {
            this.reporter.wrongType(node.source, "Spread source", "a block", value, frame);
        }
        if (!canBe(value, ["block"])) {
            return;
        }
        const view = value instanceof Container ? this.state.view(value) : value;
        // The first check is not about the names, which already take long to find.
        const names = view instanceof View && this.budget.take(1) ? namesIn(view, "key") : [];
        if (!(view instanceof View) || !this.budget.take(names.length)) {
            this.state.writeUnclear(container, frame.statement, view);
            return;
        }
        if (!isComplete(view)) {
            this.state.writeUnclear(container, frame.statement, view);
        }
        for (const name of names) {
            const segment: Segment = { type: "key", name };
            const found = lookup(view, segment);
            this.state.writeSlot(container, segment, frame.statement, {
                status: found.exists === "yes" ? "used" : "possible",
                assigned: {
                    value: asCopy(found.value),
                    place: placeIn(view, segment, place),
                },
                isDirect: place === undefined,
                definition: found.slot?.definition,
                source: view,
            });
        }
    }

    // --- Expressions

    /** @param path Where the value will be from the root of the file, if it is a part of it */
    evaluate(node: Expression | WordNode, frame: Frame, path?: readonly Segment[]): Result {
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
                return node.value === null
                    ? { value: ANYTHING }
                    : this.evaluate(node.value, frame, path);
            default: {
                this.depth += 1;
                const result = this.#evaluateNode(node, frame, path);
                this.depth -= 1;
                this.module.results.set(node, { value: result.value, time: this.state.time });
                return result;
            }
        }
    }

    /** Evaluates everything that is not a literal which says itself what it is. */
    #evaluateNode(
        node: Exclude<Expression, { type: Literal }>,
        frame: Frame,
        path: readonly Segment[] | undefined,
    ): Result {
        switch (node.type) {
            case "string":
                return this.#evaluateString(node, frame);
            case "array":
                return this.#evaluateArray(node, frame, path);
            case "block":
                return this.#evaluateBlock(node, frame, path);
            case "variable":
                return this.evaluatePath(this.readParts(node.segments, frame), frame, "read");
            case "modifier":
                return this.#callModifier(node, frame);
            case "resolver":
                return this.#evaluateResolver(node, frame, path);
            default:
                return this.#callDirective(node, frame, false);
        }
    }

    #evaluateBlock(
        node: BlockLiteralNode,
        frame: Frame,
        path: readonly Segment[] | undefined,
    ): Result {
        const container = new Container("block");
        const scope = this.createScope(node, container, frame, path);
        const { isReached, isExposed } = frame;
        if (!frame.isType) {
            this.module.blocks.push({ node, path, isReached, isExposed, container });
        }
        this.#runStatements(node.body, { ...frame, scope });
        return { value: container };
    }

    #evaluateArray(
        node: ArrayLiteralNode,
        frame: Frame,
        path: readonly Segment[] | undefined,
    ): Result {
        const { results, isComplete: hasAll } = this.#evaluateList(node.values, frame, path);
        const array = createArray(results, frame.statement, this.state.time);
        if (!hasAll) {
            array.isOpen = true;
            array.length = undefined;
        }
        return { value: array };
    }

    /** Evaluates the items of an array or the arguments of a modifier. */
    #evaluateList(
        nodes: readonly (Expression | SpreadNode)[],
        frame: Frame,
        path?: readonly Segment[],
    ): Arguments {
        const results: Result[] = [];
        let isKnown = true;
        for (const node of nodes) {
            if (node.type !== "spread") {
                const itemPath: Segment[] | undefined =
                    isKnown && path
                        ? [...path, { type: "index", index: results.length }]
                        : undefined;
                const result = this.evaluate(node, frame, itemPath);
                isKnown &&= node.type !== "badExpression";
                if (isKnown) {
                    results.push(result);
                }
                continue;
            }

            const { value, place } = this.evaluate(node.source, frame);
            if (!shouldBe(value, ["array"])) {
                this.reporter.wrongType(node.source, "Spread source", "an array", value, frame);
            }
            const view = value instanceof Container ? this.state.view(value) : value;
            if (!(view instanceof View && view.kind === "array")) {
                isKnown = false;
                continue;
            }
            const count = view.container.length;
            if (!isKnown || count === undefined || !this.budget.take(count)) {
                isKnown = false;
                continue;
            }
            for (let index = 0; index < count; index += 1) {
                const segment: Segment = { type: "index", index };
                results.push({
                    value: asCopy(lookup(view, segment).value),
                    place: placeIn(view, segment, place),
                });
            }
        }
        return { results, isComplete: isKnown };
    }

    /** Evaluates each of the arguments of a directive. */
    evaluateAll(nodes: readonly (Expression | WordNode)[], frame: Frame): StoredValue[] {
        return nodes.map((node) => this.evaluate(node, frame).value);
    }

    #evaluateString(node: StringLiteralNode, frame: Frame): Result {
        const isWhole = !this.module.syntax.isInterrupted(node);
        let text: string | undefined = isWhole ? "" : undefined;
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
                    const { value } = this.evaluate(chunk.value, frame);
                    if (!shouldBe(value, PRIMITIVES)) {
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
        return {
            value: text !== undefined && this.budget.takeText(text) ? text : UNKNOWN_STRING,
        };
    }

    #evaluateResolver(
        node: ResolverNode,
        frame: Frame,
        path: readonly Segment[] | undefined,
    ): Result {
        if (!frame.isType) {
            this.module.resolvers.push({ node, isReached: frame.isReached });
        }
        const candidates: Result[] = [];
        // Whether the next branch is reached, if the resolver is.
        let isNext: Existence = "yes";
        let canFail = false;
        for (const { condition, value: valueNode } of node.branches) {
            let isMet: Existence = "yes";
            if (condition !== undefined) {
                const inner = { ...frame, isReached: both(frame.isReached, isNext) };
                const { value } = this.evaluate(condition, inner);
                if (!shouldBe(value, ["boolean"])) {
                    const subject = "Resolver condition";
                    this.reporter.wrongType(condition, subject, "a boolean", value, inner);
                }
                isMet = value === true ? "yes" : value === false ? "no" : "maybe";
                canFail ||= isMet === "maybe";
            }

            const isTaken = both(isNext, isMet);
            const result = this.evaluate(
                valueNode,
                { ...frame, isReached: both(frame.isReached, isTaken) },
                isTaken === "yes" ? path : undefined,
            );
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
    readParts(nodes: readonly KeyComponent[], frame: Frame): PathPart[] {
        return nodes.map((node) => ({ segment: this.#readSegment(node, frame), node }));
    }

    #readSegment(node: KeyComponent, frame: Frame): Segment | undefined {
        switch (node.type) {
            case "identifier":
                return { type: "key", name: node.name };
            case "variableKey":
                return { type: "variable", name: node.name };
            case "indexKey":
                return { type: "index", index: node.index };
            case "string": {
                const { value } = this.evaluate(node, frame);
                if (value === "") {
                    const reason = "Quoted key cannot resolve to an empty string";
                    this.reporter.report(frame, "eval.invalid-key", reason, node);
                    return undefined;
                }
                return typeof value === "string" ? { type: "key", name: value } : undefined;
            }
            default:
                return undefined;
        }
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
                if (!shouldBe(current, [segment.type === "index" ? "array" : "block"])) {
                    this.reporter.mismatch(current, part, frame);
                    isValid = false;
                }
                current = current instanceof Unknown ? current.get(segment) : ANYTHING;
            }

            if (role === "read" && variable?.file === this.module.file) {
                variable.isRead = true;
            }
            if (role !== undefined) {
                const path =
                    index + 1 === segments.length ? segments : segments.slice(0, index + 1);
                const place = { view: start, path };
                this.module.occurrences.push(
                    new OccurrenceRecord(role, rangeOf(node), segment, place, variable),
                );
            }
        }
        return isValid
            ? { value: asCopy(current), place: { view: start, path: segments }, variable }
            : { value: ANYTHING };
    }

    // --- Modifiers

    #callModifier(node: ModifierNode, frame: Frame): Result {
        const { name } = node;
        const isBuiltin = BUILTIN_MODIFIERS.has(name);
        this.#keepCall(node, isBuiltin, frame);
        const args = this.#evaluateList(node.args, {
            ...frame,
            isExposed: frame.isExposed || !isBuiltin,
        });
        if (!isBuiltin) {
            this.#allowExports(frame);
            return { value: this.#keepCustomCall(node, args, frame) };
        }

        if (name === "ref" || name === "defined") {
            const path = args.results[0]?.value;
            if (typeof path !== "string") {
                this.module.hasUnknownReads = true;
            } else if (args.isComplete && args.results.length === 1) {
                return this.#readReference(node, path, frame);
            }
        }
        return callModifier(this, node, args, frame);
    }

    /** Evaluates `ref()` or `defined()`. */
    #readReference(node: ModifierNode, text: string, frame: Frame): Result {
        // The names have a place in the document if the path is written there without escapes.
        const [arg] = node.args;
        const [chunk] = arg?.type === "string" ? arg.chunks : [];
        const hasPlace =
            chunk?.type === "textChunk" &&
            this.module.syntax.source.slice(chunk.start, chunk.end) === text;
        const nodes = parseKeyPath(text, hasPlace ? chunk.start : 0);
        if (nodes === undefined) {
            const reason = `Invalid key path ${quote(text)}`;
            this.reporter.report(frame, "eval.invalid-key", reason, node);
            return { value: ANYTHING };
        }

        // A string with a value in it can read itself again, without end.
        const work = this.#referenceDepth === 0 ? 0 : NESTED_REFERENCE_WORK;
        if (this.#referenceDepth >= MAX_REFERENCE_DEPTH || !this.budget.take(work)) {
            this.module.hasUnknownReads = true;
            return { value: ANYTHING };
        }

        const { occurrences, root, scopes, syntax } = this.module;
        const { length } = occurrences;
        const scope = scopes.get(syntax.document) as Scope;
        // Everything that can be wrong is reported at the call instead.
        const inner = { ...frame, scope, isReached: both(frame.isReached, "maybe") };
        this.#referenceDepth += 1;
        const parts = this.readParts(nodes, inner);
        this.#referenceDepth -= 1;
        const segments = knownSegments(parts);
        const exists = this.state.exists(root, parts, segments);
        const result = this.#readPath(parts, root, inner, "read");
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
            const missing = segments.findIndex(
                (_, index) => this.state.exists(root, parts, segments.slice(0, index + 1)) === "no",
            );
            const place = (hasPlace ? nodes[missing] : arg) ?? node;
            let inside: ReadValue = this.state.view(root);
            for (const segment of segments.slice(0, missing)) {
                inside = inside instanceof View ? lookup(inside, segment).value : ANYTHING;
            }
            this.reporter.undefinedName(
                frame,
                "eval.undefined-key",
                text,
                place,
                segments,
                hasPlace && inside instanceof View
                    ? { view: inside, segment: segments[missing] }
                    : undefined,
            );
            return { value: ANYTHING };
        }
        return result;
    }

    // --- Directives

    #callDirective(node: DirectiveNode, frame: Frame, isStatement: boolean): Result {
        const directive = DIRECTIVES.get(node.name.slice(1));
        this.#keepCall(node, directive !== undefined, frame);

        const inner = { ...frame, owner: frame.owner ?? node.name };
        if (directive === undefined) {
            // It decides itself which arguments to evaluate.
            const isReached = both(frame.isReached, "maybe");
            const values = this.evaluateAll(node.args, { ...inner, isReached, isExposed: true });
            this.#allowExports(frame);
            const args = { results: values.map((value) => ({ value })), isComplete: true };
            return { value: this.#keepCustomCall(node, args, frame, isStatement) };
        }

        const result = directive(this, node, inner);
        if (isStatement && result !== undefined) {
            const produced = describe(result.value);
            const reason = `Directive ${quote(node.name)} must produce no result as a statement but produced ${produced}`;
            const problem = this.reporter.report(frame, "eval.function-failed", reason, node);
            if (problem !== undefined && node.name === "@import") {
                problem.advice = "Write `...@import` to add the keys of the file to this block";
                const range = { from: node.start, to: node.start };
                problem.fixes = [
                    { title: "Change to ...@import", edits: [{ range, text: "..." }] },
                ];
            }
        }
        return result ?? { value: null };
    }

    /** @returns What is known about the result, if the function is declared */
    #keepCustomCall(
        node: ModifierNode | DirectiveNode,
        args: Arguments,
        { isReached, statement }: Frame,
        isStatement = false,
    ): Unknown {
        const { module, state } = this;
        const result = new Unknown(KINDS);
        const { time } = state;
        const call = { node, args, time, statement, isReached, isStatement, result };
        module.customCalls.push(call);
        setResult(module, call);
        return result;
    }

    /** Custom functions can also export variables. */
    #allowExports({ isReached }: Frame): void {
        if (isReached !== "no") {
            this.module.exports.isOpen = true;
        }
    }

    // --- Other

    #keepCall(
        node: ModifierNode | DirectiveNode,
        isBuiltin: boolean,
        { isReached, owner }: Frame,
    ): void {
        const name = typeof owner === "object" ? formatPath(owner) : owner;
        this.module.calls.push({ node, isReached, isBuiltin, name });
    }

    /**
     * Creates the scope of a block in the place of a value.
     *
     * @param path Where the block will be from the root of the file, if it is a part of it
     */
    createScope(
        node: BlockLiteralNode,
        container: Container,
        { scope: parent, isExposed }: Frame,
        path: readonly Segment[] | undefined,
    ): Scope {
        const scope: Scope = { node, container, parent, path, isExposed, times: [] };
        this.module.scopes.set(node, scope);
        return scope;
    }
}

type Literal = "null" | "int" | "boolean" | "float" | "badExpression";

/** The value of a path, and the variable at the end of it if there is one. */
type PathResult = Result & { variable?: VariableRecord | undefined };

/** @returns The segments before the first one that is not known */
function knownSegments(parts: readonly PathPart[]): Segment[] {
    const segments = [];
    for (const { segment } of parts) {
        if (segment === undefined) {
            break;
        }
        segments.push(segment);
    }
    return segments;
}

/** What a statement does to a value that may already exist, which only `?=` checks. */
const WRITE_STATUS: Record<Existence, Write["status"]> = {
    no: "used",
    maybe: "possible",
    yes: "skipped",
};
