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
import {
    ALWAYS,
    Facts,
    NEVER,
    all,
    createCondition,
    not,
    some,
    type Condition,
} from "./conditions.ts";
import { resolveCalls, setResult } from "./declarations.ts";
import { DIRECTIVES } from "./directives.ts";
import { OccurrenceRecord } from "./present.ts";
import { Reporter, describe, findProblems } from "./problems.ts";
import {
    State,
    type Frame,
    type Module,
    type Scope,
    type UncertainReadRecord,
    type VariableRecord,
} from "./state.ts";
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
    conditionOf,
    createArray,
    createShared,
    given,
    shouldBe,
    isPrimitive,
    join,
    lookup,
    placeIn,
    readPart,
    resolvePlace,
    type Alternative,
    type Branch,
    type Found,
    type Slot,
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

const UNKNOWN_STRING = createShared(["string"]);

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
        uncertainReads: [],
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
        this.state = new State(module, this.reporter, this.budget);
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
            facts: undefined,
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

        const { exists: existing, absence } =
            op === "?="
                ? this.state.exists(container, parts, segments, frame.facts)
                : { exists: "no" as const };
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
                    facts:
                        existing === "maybe" && absence?.isExact
                            ? Facts.assume(frame.facts, absence.when)
                            : frame.facts,
                    owner: typeof owner === "object" ? [...owner, ...segments] : segments,
                },
                isKnown && scopePath ? [...scopePath, ...segments] : undefined,
            );
        }
        if (this.module.syntax.isInterrupted(statement)) {
            result = { value: ANYTHING };
        }

        this.state.time += 1;
        this.state.write(parts, segments, result, WRITE_STATUS[existing], frame, absence);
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
        const source = value instanceof Container ? this.state.view(value) : value;
        const block = source instanceof Unknown ? source.as("block") : source;
        if (
            !(block instanceof View) ||
            !this.state.copyBlock(container, block, frame.statement, place)
        ) {
            this.state.writeUnclear(container, frame.statement, source);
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
        const candidates: Alternative[] = [];
        // Whether the next branch is reached, if the resolver is, and what is the case then.
        let isNext: Existence = "yes";
        let { facts } = frame;
        const missed: Condition[] = [];
        let canFail = false;
        for (const branch of node.branches) {
            const { condition, value: valueNode } = branch;
            let isMet: Existence = "yes";
            let when = ALWAYS;
            if (condition !== undefined) {
                const inner = { ...frame, facts, isReached: both(frame.isReached, isNext) };
                const { value } = this.evaluate(condition, inner);
                if (!shouldBe(value, ["boolean"])) {
                    const subject = "Resolver condition";
                    this.reporter.wrongType(condition, subject, "a boolean", value, inner);
                }
                when = conditionOf(value) ?? createCondition();
                isMet = facts?.decide(when) ?? decideAlone(when);
                canFail ||= isMet === "maybe";
            }

            const isTaken = both(isNext, isMet);
            const result = this.evaluate(
                valueNode,
                {
                    ...frame,
                    facts: Facts.assume(facts, when),
                    isReached: both(frame.isReached, isTaken),
                },
                isTaken === "yes" ? path : undefined,
            );
            if (isTaken !== "no") {
                const isUsed = all(...missed, when);
                const branches = [describeBranch(this.module, node, branch, isUsed)];
                candidates.push({ ...result, when: isUsed, branches });
            }
            missed.push(not(when));
            facts = Facts.assume(facts, not(when));
            isNext = both(isNext, isMet === "yes" ? "no" : isMet === "no" ? "yes" : "maybe");
        }

        if (candidates.length === 0) {
            if (!canFail) {
                const reason = "Resolver did not match any branch";
                this.reporter.report(frame, "eval.resolver-no-match", reason, node);
            }
            return { value: ANYTHING };
        }
        return join(candidates, { statement: frame.statement, time: this.state.time });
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
        const result = this.#readPath(parts, (scope ?? frame.scope).container, frame, role);
        this.#keepUncertain(result, frame);
        return result;
    }

    /** Reads a path from a block. */
    #readPath(
        parts: readonly PathPart[],
        container: Container,
        frame: Frame,
        role: "read" | "export" | undefined,
    ): PathResult {
        const { facts } = frame;
        const start = this.state.view(container);
        const segments = knownSegments(parts);
        let current: ReadValue = given(start, facts);
        let uncertain: UncertainReadRecord | undefined;
        let variable: VariableRecord | undefined;
        let isValid = true;
        for (const [index, part] of parts.entries()) {
            const { segment, node } = part;
            if (segment === undefined) {
                return { value: ANYTHING };
            }

            variable = undefined;
            const kind = segment.type === "index" ? "array" : "block";
            if (!shouldBe(current, [kind])) {
                this.reporter.mismatch(current, part, frame);
                isValid = false;
                current = ANYTHING;
            } else {
                // If it can also be something else, nothing after this is evaluated.
                const whole = current as View | Unknown;
                const { exists, absence, value, slot }: Found = readPart(whole, segment, facts);
                if (exists === "no") {
                    const view = whole instanceof Unknown ? whole.as(kind) : whole;
                    this.reporter.missing(view as View, segment, node, frame);
                    isValid = false;
                } else if (exists === "maybe" && absence !== undefined) {
                    const before = parts[index - 1];
                    const owner = before && {
                        from: (parts[0] as PathPart).node.start,
                        to: rangeOf(before.node).to,
                    };
                    uncertain ??= { node, segment, owner, absence, value: whole };
                }
                variable = slot?.variable;
                current = given(value, facts);
                if (role === "read") {
                    this.#markRead(slot);
                }
            }

            if (role !== undefined) {
                const path =
                    index + 1 === segments.length ? segments : segments.slice(0, index + 1);
                const place = { view: start, path, facts };
                this.module.occurrences.push(
                    new OccurrenceRecord(role, rangeOf(node), segment, place, variable),
                );
            }
        }
        return isValid
            ? {
                  value: asCopy(current),
                  place: { view: start, path: segments, facts },
                  variable,
                  uncertain,
              }
            : { value: ANYTHING };
    }

    #keepUncertain(
        { uncertain }: PathResult,
        { isReached, isSilent = false, isType }: Frame,
    ): void {
        if (uncertain !== undefined && isReached !== "no" && !isSilent && !isType) {
            this.module.uncertainReads.push(uncertain);
        }
    }

    #markRead(slot: Slot | undefined): void {
        for (const variable of slot?.allVariables ?? []) {
            if (variable.file === this.module.file) {
                variable.isRead = true;
            }
        }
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
        const inner = {
            ...frame,
            scope,
            isReached: both(frame.isReached, "maybe"),
            isSilent: true,
        };
        const { facts } = frame;
        this.#referenceDepth += 1;
        const parts = this.readParts(nodes, inner);
        this.#referenceDepth -= 1;
        const segments = knownSegments(parts);
        const { exists, absence } = this.state.exists(root, parts, segments, facts);
        const result = this.#readPath(parts, root, inner, "read");
        if (!hasPlace) {
            occurrences.length = length;
            this.module.hasUnknownReads = true;
        }
        if (node.name === "defined") {
            if (exists !== "maybe") {
                return { value: exists === "yes" };
            }
            const value = new Unknown(["boolean"]);
            if (absence !== undefined) {
                const isAbsent = absence.isExact
                    ? absence.when
                    : some(absence.when, createCondition());
                value.condition = not(isAbsent);
            }
            return { value };
        }
        if (exists === "no") {
            const missing = segments.findIndex(
                (_, index) =>
                    this.state.exists(root, parts, segments.slice(0, index + 1), facts).exists ===
                    "no",
            );
            const place = (hasPlace ? nodes[missing] : arg) ?? node;
            const { value: inside } = resolvePlace({
                view: this.state.view(root),
                path: segments.slice(0, missing),
                facts,
            });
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
        const { uncertain } = result;
        if (uncertain !== undefined && !hasPlace) {
            // Nothing in the text is where it seems to be.
            uncertain.node = arg ?? node;
            uncertain.owner = undefined;
        }
        this.#keepUncertain(result, frame);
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
            const values = this.evaluateAll(node.args, {
                ...inner,
                isReached,
                isSilent: true,
                isExposed: true,
            });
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
        { isReached, isSilent = false, statement }: Frame,
        isStatement = false,
    ): Unknown {
        const { module, state } = this;
        const result = new Unknown(KINDS);
        const { time } = state;
        const call = { node, args, time, statement, isReached, isSilent, isStatement, result };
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
type PathResult = Result & {
    variable?: VariableRecord | undefined;
    /** The first part of the path that may not exist. */
    uncertain?: UncertainReadRecord | undefined;
};

function decideAlone(condition: Condition): Existence {
    return condition === ALWAYS ? "yes" : condition === NEVER ? "no" : "maybe";
}

function describeBranch(
    module: Module,
    { branches }: ResolverNode,
    { condition, value }: ResolverNode["branches"][number],
    when: Condition,
): Branch {
    const [first] = branches;
    const isOther = condition === undefined && branches.length === 2;
    return { module, condition, value, otherwise: isOther ? first?.condition : undefined, when };
}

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
