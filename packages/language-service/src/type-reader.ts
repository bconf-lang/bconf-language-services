// Reads the types that a document writes, like `src/types/read.js` in `bconfjs`, which needs values
// that are completely known and waits for each of them. The result is an ordinary block, so its
// entries can be read and traced like any others. `bconfjs` still decides whether a type is valid.

import { BlockValue, type Value as BconfValue } from "bconfjs";
import type {
    ArrayLiteralNode,
    BlockLiteralNode,
    DirectiveNode,
    Expression,
    ResolverNode,
    SpreadNode,
    Statement,
    StringLiteralNode,
    WordNode,
} from "bconfjs/tooling";
import { sortNames } from "./builtins.ts";
import type { Evaluation } from "./evaluate.ts";
import { locateValue, rangeOfSpot, relatedTo } from "./locate.ts";
import { OccurrenceRecord } from "./present.ts";
import { checkKinds, describeInvalid, describeWrongKind } from "./schema.ts";
import type { Frame } from "./state.ts";
import { findIntendedName, addSuggestion } from "./suggest.ts";
import { quoteForMessage, rangeOf, rangeOfFirstLine } from "./syntax.ts";
import { isDefault, isSame, readKnown, toType, typeOfType } from "./type-data.ts";
import { ANY, BUILTIN_TYPES, STRUCTURE, detailsTypeOf, kindOf } from "./type-info.ts";
import type { Location, Problem, Segment, TypeKind } from "./types.ts";
import {
    ANYTHING,
    createShared,
    ChoiceContainer,
    Container,
    Unknown,
    View,
    canBe,
    createArray,
    isComplete,
    isDeclared,
    isPrimitive,
    join,
    lookup,
    namesIn,
    placeIn,
    kindsOf,
    type Budget,
    type Found,
    type Origin,
    type Primitive,
    type ReadValue,
    type Result,
    type StoredValue,
} from "./values.ts";
import { expectedButFound, writeFound, writeNode } from "./write.ts";

const UNKNOWN_BLOCK = createShared(["block"]);

/** An entry of a type while it is read. */
type EntryResult = Result & {
    exists?: "yes" | "maybe" | undefined;
    definition?: Location | undefined;
    /** Whether it is from the type that this one is built on, where it was valid. */
    isInherited?: boolean;
};

/** What comes after a type. There are only contents if there is a `separator` before them. */
type Arguments = {
    details: Expression | WordNode | undefined;
    separator: Expression | WordNode | undefined;
    contents: readonly (Expression | WordNode)[];
};

const MAY_BE_ANYTHING: EntryResult = { value: ANYTHING, exists: "maybe" };

/**
 * Reads arguments such as `array : { min = 1 } : string`: a type, then maybe details and contents.
 *
 * @returns A block that is certainly a type, or an unknown one
 */
export function readType(
    evaluation: Evaluation,
    [node, ...rest]: readonly (Expression | WordNode)[],
    directive: DirectiveNode,
    frame: Frame,
): Result {
    return new SyntaxReader(evaluation, directive).readArguments(node, rest, frame);
}

/** Reads the arguments of a directive that takes types. */
export class SyntaxReader {
    #evaluation: Evaluation;
    #directive: DirectiveNode;

    constructor(evaluation: Evaluation, directive: DirectiveNode) {
        this.#evaluation = evaluation;
        this.#directive = directive;
    }

    readArguments(
        node: Expression | WordNode | undefined,
        rest: readonly (Expression | WordNode)[],
        frame: Frame,
    ): Result {
        if (node === undefined) {
            this.#wrongArgument("a type", node, frame);
            return { value: UNKNOWN_BLOCK };
        }
        const type = this.#read(node, frame);
        return rest.length === 0 ? type : this.#readDetails(type, rest, node, frame);
    }

    #wrongArgument(what: string, node: Expression | WordNode | undefined, frame: Frame): void {
        const reason = expectedButFound(
            what,
            writeNode(node, this.#evaluation.module.syntax.source),
        );
        const at = node ?? this.#directive;
        this.#evaluation.reporter.report(frame, "eval.invalid-argument", reason, at);
    }

    #report(reason: string, node: { start: number }, frame: Frame): Problem | undefined {
        return this.#evaluation.reporter.report(frame, "eval.invalid-type", reason, node);
    }

    #invalid(reason: string, node: { start: number }, frame: Frame): Result {
        this.#report(reason, node, frame);
        return { value: UNKNOWN_BLOCK };
    }

    /** Evaluates what comes after a mistake, only for the names in it. */
    #skip(nodes: readonly (Expression | WordNode)[], frame: Frame): Result {
        this.#evaluation.evaluateAll(nodes, { ...frame, isReached: "no" });
        return { value: UNKNOWN_BLOCK };
    }

    /**
     * Adds the details and contents in the last arguments to a copy of a type.
     *
     * @param at What to mark if the result is not valid
     */
    #readDetails(
        base: Result,
        args: readonly (Expression | WordNode)[],
        at: Expression | WordNode,
        frame: Frame,
    ): Result {
        const parts = this.split(args, "type", frame);
        if (parts === undefined) {
            return { value: UNKNOWN_BLOCK };
        }
        const { state } = this.#evaluation;
        const { value } = base;
        const view = value instanceof Container ? state.view(value) : value;
        const type = typeOfType(value);
        const kind = type.data === ANY && !type.isComplete ? undefined : kindOf(type.data);
        const isKnown = kind !== undefined && view instanceof View;
        const entries = new Map<string, EntryResult>();
        if (isKnown) {
            for (const name of namesIn(view, "key")) {
                entries.set(name, { ...entryOf(view, name, base), isInherited: true });
            }
        }

        const { details, separator, contents } = parts;
        const isValid = details === undefined || this.#addDetails(entries, details, kind, frame);
        if (separator !== undefined) {
            const [node, ...rest] = contents;
            const result = this.readArguments(node, rest, frame);
            if (kind !== undefined && STRUCTURE[kind]?.includes("contents") !== true) {
                const reason = `${quoteForMessage(kind)} cannot have contents`;
                return this.#invalid(reason, separator, frame);
            }
            entries.set("contents", result);
        }
        return isValid
            ? this.#create(entries, details ?? at, frame, isKnown)
            : { value: UNKNOWN_BLOCK };
    }

    /**
     * Finds the details and contents in what comes after a type or a name.
     *
     * @returns `undefined` if there is a mistake in it
     */
    split(
        args: readonly (Expression | WordNode)[],
        after: string,
        frame: Frame,
    ): Arguments | undefined {
        const [first, second, third] = args;
        const hasDetails = isWord(first, ":");
        if (!hasDetails && !isWord(first, "::")) {
            this.#wrongArgument(`\`:\` or \`::\` after the ${after}`, first, frame);
            this.#skip(args, frame);
            return undefined;
        }
        if (!hasDetails) {
            return { details: undefined, separator: first, contents: args.slice(1) };
        }
        // Most likely contents, which need `::` when there are no details.
        if (second === undefined || (second.type === "word" && second.value === null)) {
            this.#wrongArgument("a block of details", second, frame);
            this.#skip(args.slice(1), frame);
            return undefined;
        }
        if (third !== undefined && !isWord(third, ":")) {
            this.#wrongArgument("`:`", third, frame);
            this.#skip(args.slice(1), frame);
            return undefined;
        }
        return { details: second, separator: third, contents: args.slice(3) };
    }

    /** @returns Whether they are valid */
    #addDetails(
        entries: Map<string, EntryResult>,
        node: Expression | WordNode,
        kind: TypeKind | undefined,
        frame: Frame,
    ): boolean {
        const { state, reporter, module } = this.#evaluation;
        const { statement } = frame;
        const result = this.#evaluation.evaluate(node, frame);
        const { value } = result;
        if (!canBe(value, ["block"])) {
            const reason = expectedButFound("`block`", writeFound(value));
            this.#invalid(reason, node, frame);
            return false;
        }
        const allowed = kind && detailsTypeOf(kind).keys.map(({ name }) => name);
        const view = value instanceof Container ? state.view(value) : value;
        if (view instanceof View) {
            for (const name of namesIn(view, "key")) {
                const entry = entryOf(view, name, result);
                if (allowed?.includes(name) === false && entry.exists !== "maybe") {
                    const spot = locateValue(module, view, [name], { expression: node, statement });
                    const reason = `Unknown detail ${quoteForMessage(name)} of ${quoteForMessage(kind)}`;
                    const range = rangeOfSpot(module, spot, "key") ?? rangeOf(node);
                    const problem = reporter.reportAt(frame, "eval.invalid-type", reason, range);
                    const similar = findIntendedName(name, allowed);
                    const isWritten = module.syntax.source.slice(range.from, range.to) === name;
                    if (problem !== undefined && similar !== undefined && isWritten) {
                        addSuggestion(problem, similar);
                    }
                    return false;
                }
                const [mismatch] =
                    kind !== undefined &&
                    entry.exists === "yes" &&
                    entry.value instanceof Unknown &&
                    !isDeclared(entry.value)
                        ? checkKinds(detailsTypeOf(kind).typesOf(name), [name], entry.value.kinds)
                        : [];
                if (mismatch !== undefined) {
                    const spot = locateValue(module, view, [name], { expression: node, statement });
                    const range = rangeOfSpot(module, spot, "value") ?? rangeOf(node);
                    const types = detailsTypeOf(kind as TypeKind).typesOf(name);
                    const reason = describeWrongKind(types, kindsOf(entry.value));
                    reporter.reportAt(frame, "eval.invalid-type", reason, range);
                    return false;
                }
                const before = entries.get(name);
                entries.set(
                    name,
                    entry.exists === "maybe"
                        ? orElse(before, entry, { statement, time: state.time })
                        : entry,
                );
            }
        }
        if (!(view instanceof View && isComplete(view))) {
            for (const name of allowed ?? []) {
                if (!(view instanceof View) || !namesIn(view, "key").includes(name)) {
                    entries.set(name, MAY_BE_ANYTHING);
                }
            }
        }
        return true;
    }

    /** Reads one type, wherever it is written. */
    #read(node: Expression | WordNode, frame: Frame): Result {
        const { state, module } = this.#evaluation;
        const type = this.#readNode(node, frame);
        // The others have a value of their own, which stands for the type.
        if (["word", "block", "array", "resolver"].includes(node.type)) {
            module.results.set(node, { value: type.value, time: state.time });
        }
        return type;
    }

    #readNode(node: Expression | WordNode, frame: Frame): Result {
        switch (node.type) {
            case "word": {
                if (BUILTIN_TYPES.has(node.text)) {
                    return this.#create([["kind", { value: node.text }]], node, frame);
                }
                if (node.value === null) {
                    const reason = `Unknown type ${quoteForMessage(node.text)}`;
                    const similar = findIntendedName(node.text, BUILTIN_TYPES.keys());
                    const problem = this.#report(reason, node, frame);
                    if (problem !== undefined && similar !== undefined) {
                        addSuggestion(problem, similar);
                    }
                    return { value: UNKNOWN_BLOCK };
                }
                return this.#stand(this.#evaluation.evaluate(node, frame), node, frame);
            }
            case "block":
                return this.#readBlock(node, frame);
            case "array":
                return this.#readArray(node, frame);
            case "resolver":
                return this.#readUnion(node, frame);
            case "badExpression":
                return { value: UNKNOWN_BLOCK };
            default:
                return this.#stand(this.#evaluation.evaluate(node, frame), node, frame);
        }
    }

    /** @returns The type that a value stands for */
    #stand(result: Result, node: Expression | WordNode, frame: Frame): Result {
        const { state, budget, module } = this.#evaluation;
        const { value, place } = result;
        if (value instanceof Unknown) {
            return { value: canBe(value, ["block"]) ? UNKNOWN_BLOCK : ANYTHING };
        }
        if (isPrimitive(value)) {
            const entries = [
                ["kind", { value: "literal" }],
                ["value", result],
            ] as const;
            return this.#create(entries, node, frame);
        }

        const view = value instanceof Container ? state.view(value) : value;
        if (view.container instanceof ChoiceContainer) {
            return { value: UNKNOWN_BLOCK };
        }
        if (view.kind === "array") {
            const { length } = view.container;
            if (length === undefined || !budget.take(length)) {
                return { value: UNKNOWN_BLOCK };
            }
            const items: Result[] = [];
            for (let index = 0; index < length; index += 1) {
                const segment: Segment = { type: "index", index };
                const item = {
                    value: lookup(view, segment).value,
                    place: placeIn(view, segment, place),
                };
                const type = this.#stand(item, node, frame);
                if (type.value instanceof Unknown && !(item.value instanceof Unknown)) {
                    return type;
                }
                items.push(type);
            }
            return this.#createArray(items, { value: null }, node, frame);
        }
        if (view.container.type !== undefined) {
            return { value: view, place };
        }

        const type = toType(view, budget);
        if ("expected" in type) {
            const spot = locateValue(module, view, type.path, {
                expression: node,
                statement: frame.statement,
            });
            this.#evaluation.reporter.reportAt(
                frame,
                "eval.invalid-type",
                describeInvalid(type.data, type),
                rangeOfSpot(module, spot, "value") ?? rangeOf(node),
            );
            return { value: UNKNOWN_BLOCK };
        }
        if (!type.isComplete) {
            // It is one, but it could still have entries that `@type` would leave out.
            const entries = namesIn(view, "key").map(
                (name) => [name, entryOf(view, name, result)] as const,
            );
            return this.#create(entries, node, frame, isComplete(view));
        }
        // What is written by hand can have entries that `@type` leaves out.
        const entries = Array.from(type.data, ([name, data]): [string, EntryResult] => {
            const entry = entryOf(view, name, result);
            const isKept = isSame(
                readKnown(lookup(view, { type: "key", name }).value, budget),
                data,
            );
            return [name, isKept ? entry : { value: this.#store(data, frame) }];
        });
        return this.#create(entries, node, frame);
    }

    /** Turns data into a value of the document. */
    #store(data: BconfValue, frame: Frame): StoredValue {
        const { state } = this.#evaluation;
        if (Array.isArray(data)) {
            const items = data.map((item) => ({ value: this.#store(item, frame) }));
            return createArray(items, frame.statement, state.time);
        }
        if (!(data instanceof BlockValue)) {
            return data;
        }
        const container = new Container("block");
        for (const [name, item] of data) {
            const assigned = { value: this.#store(item, frame) };
            state.writeSlot(container, { type: "key", name }, frame.statement, {
                status: "used",
                assigned,
            });
        }
        return container;
    }

    #readUnion({ branches }: ResolverNode, frame: Frame): Result {
        const types: Result[] = [];
        let isValid = true;
        for (const { condition, value } of branches) {
            if (condition !== undefined && isValid) {
                const reason = "A union branch cannot have a condition";
                this.#invalid(reason, condition, frame);
                this.#skip([condition], frame);
                isValid = false;
            }
            types.push(this.#read(value, frame));
        }
        const [first] = types;
        if (!isValid || first === undefined) {
            return { value: UNKNOWN_BLOCK };
        }
        return types.length === 1
            ? first
            : this.#create(
                  [
                      ["kind", { value: "union" }],
                      ["types", this.#list(types, frame)],
                  ],
                  branches[0] as { start: number },
                  frame,
              );
    }

    /**
     * @param known How many of the first items are certainly there, if there may be others after
     *   them
     * @returns An array with the items, which may not exist if it can be empty
     */
    #list(items: readonly Result[], { statement }: Frame, known?: number): EntryResult {
        const array = createArray(items.slice(0, known), statement, this.#evaluation.state.time);
        if (known !== undefined) {
            array.isOpen = true;
            array.length = undefined;
        }
        return { value: array, exists: items.length > 0 ? "yes" : "maybe" };
    }

    #createArray(
        items: readonly Result[],
        contents: EntryResult | undefined,
        node: { start: number },
        frame: Frame,
        known?: number,
    ): Result {
        const entries: [string, EntryResult][] = [
            ["kind", { value: "array" }],
            ["items", this.#list(items, frame, known)],
        ];
        if (contents !== undefined) {
            entries.push(["contents", contents]);
        }
        return this.#create(entries, node, frame);
    }

    #readArray(node: ArrayLiteralNode, frame: Frame): Result {
        const items: Result[] = [];
        let contents: EntryResult | undefined = { value: null };
        /** How many items there are before the first ones that are not known. */
        let known: number | undefined;
        let isValid = true;
        for (const item of node.values) {
            if (contents?.value !== null && !(contents?.value instanceof Unknown) && isValid) {
                const reason = "Nothing can follow a spread of a type with contents";
                this.#invalid(reason, item, frame);
                isValid = false;
            }
            if (item.type !== "spread") {
                if (item.type === "badExpression") {
                    known ??= items.length;
                }
                items.push(this.#read(item, frame));
                continue;
            }

            const source = this.#readSpread(item, "array", frame);
            isValid &&= source.isValid;
            const { view } = source;
            if (view === undefined) {
                known ??= items.length;
                contents = MAY_BE_ANYTHING;
                continue;
            }
            const listed = lookup(view, { type: "key", name: "items" });
            const list = listed.value;
            if (
                list instanceof View &&
                listed.exists === "yes" &&
                list.container.length !== undefined
            ) {
                for (let index = 0; index < list.container.length; index += 1) {
                    const segment: Segment = { type: "index", index };
                    items.push({
                        value: lookup(list, segment).value,
                        place: { view, path: [{ type: "key", name: "items" }, segment] },
                    });
                }
            } else if (listed.exists !== "no") {
                known ??= items.length;
            }
            const found = lookup(view, { type: "key", name: "contents" });
            // Without the entry, they are `any`.
            contents =
                found.exists === "no" ? undefined : entryOf(view, "contents", { value: view });
        }
        return isValid
            ? this.#createArray(items, contents, node, frame, known)
            : { value: UNKNOWN_BLOCK };
    }

    /** @returns The type that a spread adds, or no `view` if it is not known */
    #readSpread(
        { source }: SpreadNode,
        kind: "array" | "block",
        frame: Frame,
    ): { view: View | undefined; isValid: boolean } {
        const { value } = this.#read(source, frame);
        if (value instanceof Unknown || isPrimitive(value)) {
            return { view: undefined, isValid: true };
        }
        const view = value instanceof Container ? this.#evaluation.state.view(value) : value;
        const { value: actual } = lookup(view, { type: "key", name: "kind" });
        if (typeof actual === "string" && actual !== kind) {
            const reason = expectedButFound(
                `a type of kind ${quoteForMessage(kind)}`,
                quoteForMessage(actual),
            );
            this.#invalid(reason, source, frame);
            return { view: undefined, isValid: false };
        }
        return { view: typeof actual === "string" ? view : undefined, isValid: true };
    }

    /**
     * Reads a block type. Each statement is a key and its type, a spread of another block type, or
     * a variable, which is private to the block.
     */
    #readBlock(node: BlockLiteralNode, outer: Frame): Result {
        const { state, module } = this.#evaluation;
        // The keys and variables are in the same block. A copy of it does not have the variables.
        const block = new BlockReader(new Container("block"));
        const scope = this.#evaluation.createScope(node, block.keys, outer, undefined);
        let isValid = true;
        for (const statement of node.body) {
            scope.times.push(state.time);
            const frame = { ...outer, scope, statement: { module, node: statement } };
            isValid = this.#readStatement(statement, block, frame) && isValid;
        }
        scope.times.push(state.time);
        if (!isValid) {
            return { value: UNKNOWN_BLOCK };
        }

        const { keys, optional, patterns, contents } = block;
        const names = namesIn(state.view(keys), "key");
        const isKnown = isComplete(state.view(keys));
        const entries: [string, EntryResult][] = [["kind", { value: "block" }]];
        if (names.length > 0 || !isKnown) {
            const value = new View(keys, state.time, true);
            entries.push(["keys", { value, exists: names.length > 0 ? "yes" : "maybe" }]);
        }
        const isOptionalKnown = isKnown && ![...optional.values()].includes("maybe");
        const list = sortNames([...optional].flatMap(([name, is]) => (is === "yes" ? name : [])));
        if (list.length > 0 || !isOptionalKnown) {
            const value = this.#list(
                list.map((name) => ({ value: name })),
                outer,
                // They are sorted, so another one can be before each of them.
                isOptionalKnown ? undefined : 0,
            );
            entries.push(["optional", value]);
        }
        if (patterns.length > 0 || block.hasUnknownPatterns) {
            const value = this.#list(patterns, outer, block.hasUnknownPatterns ? 0 : undefined);
            entries.push(["patterns", value]);
        }
        if (contents !== undefined) {
            entries.push(["contents", contents]);
        }
        return this.#create(entries, node, outer);
    }

    /** @returns Whether it is valid */
    #readStatement(statement: Statement, block: BlockReader, frame: Frame): boolean {
        const { state } = this.#evaluation;
        if (statement.type === "spread") {
            const { view, isValid } = this.#readSpread(statement, "block", frame);
            state.time += 1;
            if (view === undefined) {
                state.writeUnclear(block.keys, frame.statement);
                block.hasUnknownPatterns = true;
                block.contents = MAY_BE_ANYTHING;
            } else {
                this.#spread(view, block, frame);
            }
            return isValid;
        }
        if (statement.type === "badStatement") {
            state.writeUnclear(block.keys, frame.statement);
            return true;
        }

        const [key, ...rest] = statement.type === "keyValue" ? statement.path.segments : [];
        if (
            statement.type === "keyValue" &&
            key?.type === "variableKey" &&
            statement.value !== null
        ) {
            this.#evaluation.runStatement(statement, frame);
            return true;
        }
        if (
            statement.type !== "keyValue" ||
            statement.value === null ||
            rest.length > 0 ||
            !(key?.type === "identifier" || key?.type === "string")
        ) {
            if (
                statement.type === "keyValue" &&
                [key, ...rest].some((part) => part?.type === "badExpression")
            ) {
                state.writeUnclear(block.keys, frame.statement);
                return true;
            }
            const found =
                statement.type !== "keyValue"
                    ? `a ${statement.type}`
                    : statement.value === null
                      ? "a key without a type"
                      : "a key path";
            this.#invalid(expectedButFound("a key with a type", found), statement, frame);
            return false;
        }

        const parts = key.type === "identifier" ? [{ value: key.name }] : this.#readKey(key, frame);
        const { owner } = frame;
        const [name] = parts ?? [];
        const isName = parts?.length === 1 && typeof name?.value === "string";
        const segment: Segment | undefined = isName
            ? { type: "key", name: name.value as string }
            : undefined;
        const path = segment === undefined ? [] : [segment];
        const type = this.#read(statement.value, {
            ...frame,
            owner: typeof owner === "object" ? [...owner, ...path] : path,
        });
        state.time += 1;
        if (parts === undefined) {
            state.writeUnclear(block.keys, frame.statement);
            block.hasUnknownPatterns = true;
            return true;
        }
        if (segment?.type === "key") {
            const { exists } = lookup(state.view(block.keys), segment);
            const definition = { file: this.#evaluation.module.file, range: rangeOf(key) };
            state.writeSlot(block.keys, segment, frame.statement, {
                status: "used",
                assigned: type,
                definition,
                assignedKey: definition,
            });
            block.optional.set(segment.name, statement.op === "?=" ? "yes" : "no");
            const role = exists === "no" ? "declare" : "write";
            const place = { view: state.view(block.keys), path: [segment] };
            this.#evaluation.module.occurrences.push(
                new OccurrenceRecord(role, definition.range, segment, place, undefined),
            );
            return true;
        }
        if (statement.op === "?=") {
            this.#invalid(expectedButFound("`=`", "`?=`"), statement, frame);
            return false;
        }
        const pattern = new Container("block");
        const { statement: ref } = frame;
        state.writeSlot(pattern, { type: "key", name: "key" }, ref, {
            status: "used",
            assigned: this.#list(parts, frame),
        });
        state.writeSlot(pattern, { type: "key", name: "type" }, ref, {
            status: "used",
            assigned: type,
        });
        block.addPattern({ value: pattern }, state.view(pattern), this.#evaluation.budget);
        return true;
    }

    /** Adds what another block type lists, and its contents. */
    #spread(type: View, block: BlockReader, frame: Frame): void {
        const { state, budget } = this.#evaluation;
        const [keys, optional, patterns, contents] = [
            "keys",
            "optional",
            "patterns",
            "contents",
        ].map((name) => lookup(type, { type: "key", name })) as [Found, Found, Found, Found];
        const isOptional = readNames(optional);

        const names = keys.value instanceof View ? namesIn(keys.value, "key") : [];
        if (
            (keys.value instanceof View && !isComplete(keys.value)) ||
            (keys.value instanceof Unknown && keys.exists !== "no") ||
            !budget.take(names.length)
        ) {
            state.writeUnclear(block.keys, frame.statement);
        }
        for (const name of names) {
            const segment: Segment = { type: "key", name };
            const { exists, value, slot } = lookup(keys.value as View, segment);
            state.writeSlot(block.keys, segment, frame.statement, {
                status: exists === "yes" ? "used" : "possible",
                assigned: {
                    value,
                    place: { view: type, path: [{ type: "key", name: "keys" }, segment] },
                },
                definition: slot?.definition,
                source: keys.value as View,
            });
            block.optional.set(name, isOptional(name));
        }

        if (patterns.value instanceof View && patterns.value.container.length !== undefined) {
            for (let index = 0; index < patterns.value.container.length; index += 1) {
                const segment: Segment = { type: "index", index };
                const { value } = lookup(patterns.value, segment);
                const place = {
                    view: type,
                    path: [{ type: "key", name: "patterns" } as const, segment],
                };
                block.addPattern({ value, place }, value, budget);
            }
        } else if (patterns.exists !== "no") {
            block.hasUnknownPatterns = true;
        }

        if (contents.exists !== "no" && contents.value !== null) {
            const added = entryOf(type, "contents", { value: type });
            block.contents =
                added.exists === "maybe"
                    ? orElse(block.contents, added, {
                          statement: frame.statement,
                          time: state.time,
                      })
                    : added;
        }
    }

    /**
     * Reads a quoted key such as `"x-${@type string}"`.
     *
     * @returns Its texts and types, or only one text if it is not a pattern, or `undefined` if it
     *   is not known
     */
    #readKey(key: StringLiteralNode, frame: Frame): Result[] | undefined {
        const { reporter } = this.#evaluation;
        const parts: Result[] = [];
        let isKnown = true;
        const add = (text: string): void => {
            const last = parts.at(-1);
            if (typeof last?.value === "string") {
                last.value += text;
            } else if (text !== "") {
                parts.push({ value: text });
            }
        };
        for (const chunk of key.chunks) {
            if (chunk.type === "textChunk") {
                add(chunk.text);
                continue;
            }
            if (chunk.type === "escapeSequenceChunk") {
                add(chunk.value);
                continue;
            }
            const node = chunk.type === "badExpression" ? chunk : chunk.value;
            const result = this.#evaluation.evaluate(node, frame);
            const { value } = result;
            if (value instanceof Unknown) {
                isKnown = false;
            } else if (isPrimitive(value)) {
                add(String(value));
            } else if (value.kind === "array") {
                const reason = expectedButFound("a type or a primitive", writeFound(value));
                reporter.report(frame, "eval.type-mismatch", reason, chunk);
                isKnown = false;
            } else {
                const type = this.#stand(result, node, frame);
                const { data, isComplete: isTypeKnown } = typeOfType(type.value);
                if (isTypeKnown && !onlyMatchesStrings(data)) {
                    const reason = "A type in a key must only match strings";
                    this.#invalid(reason, chunk, frame);
                }
                isKnown &&= isTypeKnown && onlyMatchesStrings(data);
                parts.push(type);
            }
        }
        if (isKnown && parts.length === 0) {
            const reason = "A key cannot be an empty string";
            reporter.report(frame, "eval.invalid-key", reason, key);
            return undefined;
        }
        return isKnown ? parts : undefined;
    }

    /**
     * Creates a type from its entries, without the ones that are equal to their default.
     *
     * @param at What to mark if it is not valid
     * @param isWhole Whether it cannot have other entries
     */
    #create(
        entries: Iterable<readonly [string, EntryResult]>,
        at: { start: number },
        frame: Frame,
        isWhole = true,
    ): Result {
        const { state, budget, module, reporter } = this.#evaluation;
        const { statement } = frame;
        const container = new Container("block");
        container.isOpen = !isWhole;
        const inherited = new Set<string | number>();
        for (const [name, { exists = "yes", definition, isInherited, ...assigned }] of entries) {
            if (isInherited === true) {
                inherited.add(name);
            }
            const status = exists === "yes" ? "used" : "possible";
            state.writeSlot(container, { type: "key", name }, statement, {
                status,
                assigned,
                isDirect: assigned.place !== undefined,
                exists,
                definition,
                source: definition,
            });
        }

        const view = state.view(container);
        const type = toType(view, budget);
        if ("expected" in type) {
            const range = rangeOfFirstLine(at, module.syntax.source);
            const spot = locateValue(module, view, type.path);
            const source = rangeOfSpot(module, spot, "value");
            const isInherited = inherited.has(type.path[0] ?? "");
            const reason = describeInvalid(type.data, type);
            const problem = reporter.reportAt(
                frame,
                "eval.invalid-type",
                reason,
                isInherited ? range : (source ?? range),
            );
            if (isInherited) {
                problem?.related.push(...relatedTo(spot, source));
            }
            return { value: UNKNOWN_BLOCK };
        }
        const kind = kindOf(type.data);
        for (const [name, { writes }] of container.slots) {
            const { value } = lookup(view, { type: "key", name: String(name) });
            const data = readKnown(value, budget);
            if (data !== undefined && isDefault(kind, String(name), data)) {
                container.slots.delete(name);
            } else if (value instanceof Unknown && name !== "kind" && writes[0] !== undefined) {
                // It could turn out to be the default.
                writes[0].exists = "maybe";
            }
        }
        container.type = type;
        return { value: container };
    }
}

/** What a block type lists while it is read. */
class BlockReader {
    keys: Container;
    optional = new Map<string, "yes" | "maybe" | "no">();
    patterns: Result[] = [];
    /** The data of the key of each one, to find the same one again. */
    #patternKeys: BconfValue[] = [];
    hasUnknownPatterns = false;
    contents: EntryResult | undefined;

    constructor(keys: Container) {
        this.keys = keys;
    }

    /** A pattern with the same key as an earlier one replaces it. */
    addPattern(pattern: Result, value: ReadValue, budget: Budget): void {
        const key =
            value instanceof View
                ? readKnown(lookup(value, { type: "key", name: "key" }).value, budget)
                : undefined;
        if (key === undefined) {
            this.hasUnknownPatterns = true;
            return;
        }
        const known = this.#patternKeys.findIndex((other) => isSame(other, key));
        const index = known === -1 ? this.patterns.length : known;
        this.patterns[index] = pattern;
        this.#patternKeys[index] = key;
    }
}

/** @param result What the block was read from */
function entryOf(view: View, name: string, { place }: Result): EntryResult {
    const segment: Segment = { type: "key", name };
    const { exists, value, slot } = lookup(view, segment);
    return {
        value,
        place: placeIn(view, segment, place),
        exists: exists === "yes" ? "yes" : "maybe",
        definition: slot?.definition,
    };
}

/** @returns An entry that may be replaced with another one */
function orElse(before: EntryResult | undefined, after: EntryResult, origin: Origin): EntryResult {
    return before === undefined || before.exists === "maybe"
        ? { ...after, exists: "maybe" }
        : { value: join([before, after], origin).value, exists: "yes" };
}

/** @returns Whether a name is in the entry `optional` of a type */
function readNames({ exists, value }: Found): (name: string) => "yes" | "maybe" | "no" {
    if (exists === "no") {
        return () => "no";
    }
    if (!(value instanceof View) || value.container.length === undefined) {
        return () => "maybe";
    }
    const names = new Set<Primitive>();
    let isKnown = true;
    for (let index = 0; index < value.container.length; index += 1) {
        const { value: name } = lookup(value, { type: "index", index });
        if (isPrimitive(name)) {
            names.add(name);
        } else {
            isKnown = false;
        }
    }
    return (name) => (names.has(name) ? "yes" : isKnown ? "no" : "maybe");
}

function onlyMatchesStrings(type: BlockValue): boolean {
    const kind = kindOf(type);
    return (
        kind === "string" ||
        (kind === "literal" && typeof type.get("value") === "string") ||
        (kind === "union" && (type.get("types") as BlockValue[]).every(onlyMatchesStrings))
    );
}

function isWord(node: Expression | WordNode | undefined, text: string): boolean {
    return node?.type === "word" && node.text === text;
}
