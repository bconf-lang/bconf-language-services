// What other code can ask about a file, once it was evaluated.

import { FloatValue } from "bconfjs";
import type { DocumentNode, Node, Token } from "bconfjs/tooling";
import { BUILTIN_MODIFIERS } from "./builtins.ts";
import { findBlockTypes, findDirective, findTypes, typesOfArgument } from "./expected.ts";
import { lint } from "./lint.ts";
import { collectImports, findHidden } from "./problems.ts";
import type { Module, OccurrenceRecord, Scope } from "./state.ts";
import { rangeOf } from "./syntax.ts";
import { Tracer } from "./trace.ts";
import { TypeData } from "./type-info.ts";
import type {
    Analysis,
    ArrayInfo,
    Assignment,
    Block,
    BlockInfo,
    Call,
    Entry,
    Finding,
    FunctionDeclaration,
    Import,
    LintOptions,
    Location,
    Occurrence,
    OpenDirective,
    Problem,
    Range,
    Segment,
    Signature,
    SyntaxNode,
    Trace,
    TypeInfo,
    Value,
    Variable,
    VisibleVariable,
} from "./types.ts";
import {
    Container,
    Unknown,
    View,
    isComplete,
    lookup,
    namesIn,
    resolvePlace,
    type Place,
    type StoredValue,
} from "./values.ts";

export class FileAnalysis implements Analysis {
    module: Module;
    /** Only created when somebody asks, because the files that others import do not need them. */
    #occurrences: readonly FileOccurrence[] | undefined;
    #assignments: readonly Assignment[] | undefined;
    #blocks: readonly Block[] | undefined;
    #problems: readonly Problem[] | undefined;
    #isHidden: ((name: string) => boolean) | undefined;
    #lintOptions: LintOptions;
    #tracer = new Tracer();

    constructor(module: Module, lintOptions: LintOptions) {
        this.module = module;
        this.#lintOptions = lintOptions;
    }

    get occurrences(): readonly Occurrence[] {
        this.#occurrences ??= this.module.occurrences
            .toSorted((left, right) => left.range.from - right.range.from)
            .map((record) => new FileOccurrence(record));
        return this.#occurrences;
    }

    get assignments(): readonly Assignment[] {
        this.#assignments ??= this.module.assignments.map(
            ({ node, isReached, isSkipped, target }) => ({
                node,
                isReached,
                isSkipped,
                target: target && new FileOccurrence(target),
            }),
        );
        return this.#assignments;
    }

    get blocks(): readonly Block[] {
        this.#blocks ??= this.module.blocks.map(
            ({ node, path, isReached, isExposed, container }) => ({
                node,
                path,
                isReached,
                isExposed,
                value: new ViewInfo(new View(container, this.module.end)),
            }),
        );
        return this.#blocks;
    }

    get file(): string {
        return this.module.file;
    }

    get source(): string {
        return this.module.syntax.source;
    }

    get document(): DocumentNode {
        return this.module.syntax.document;
    }

    get tokens(): readonly Token[] {
        return this.module.syntax.tokens;
    }

    get problems(): readonly Problem[] {
        if (this.#problems === undefined) {
            const { deprecations, module } = this;
            // The rule for these can be off.
            const problems =
                deprecations.length === 0
                    ? module.problems
                    : module.problems.filter(({ code }) => code !== "lint.deprecated");
            const found = lint(this, this.#lintOptions);
            this.#problems =
                found.length === 0
                    ? problems
                    : [...problems, ...found].toSorted(
                          (left, right) => left.range.from - right.range.from,
                      );
        }
        return this.#problems;
    }

    get deprecations(): readonly Finding[] {
        return this.module.problems.filter(({ code }) => code === "lint.deprecated");
    }

    get hasSyntaxErrors(): boolean {
        return this.module.syntax.hasErrors;
    }

    get variables(): readonly Variable[] {
        return this.module.variables;
    }

    get imports(): readonly Import[] {
        return this.module.imports;
    }

    get calls(): readonly Call[] {
        return this.module.calls;
    }

    get declarations(): readonly FunctionDeclaration[] {
        const { modules } = collectImports(this.module);
        return [...modules.add(this.module)].flatMap(({ declarations }) => declarations);
    }

    get hasUnknownReads(): boolean {
        return this.module.hasUnknownReads;
    }

    get exports(): ReadonlyMap<string, VisibleVariable> {
        return listVariables(new View(this.module.exports, this.module.end));
    }

    get root(): BlockInfo {
        return new ViewInfo(this.#rootView);
    }

    get #rootView(): View {
        return new View(this.module.root, this.module.end);
    }

    occurrenceAt(offset: number): Occurrence | undefined {
        return this.occurrences.findLast(({ range }) => contains(range, offset));
    }

    occurrencesIn({ from, to }: Range): Occurrence[] {
        const countBefore = (offset: number): number =>
            countWhile(this.occurrences, ({ range }) => range.from < offset);
        return this.occurrences.slice(countBefore(from), countBefore(to));
    }

    isInInvalidText(name: string): boolean {
        this.#isHidden ??= findHidden(this.module, ["declare", "write", "read", "export"]);
        return this.#isHidden(name);
    }

    occurrencesOf({ file, range }: Variable | Location): Occurrence[] {
        return this.occurrences.filter(
            ({ definition }) =>
                definition?.file === file &&
                definition.range.from === range.from &&
                definition.range.to === range.to,
        );
    }

    variablesAt(offset: number): Map<string, VisibleVariable> {
        const found = this.#scopeAt(offset);
        const variables = new Map<string, VisibleVariable>();
        let scope: Scope | undefined = found.scope;
        while (scope !== undefined) {
            for (const [name, visible] of listVariables(new View(scope.container, found.time))) {
                // The ones in the blocks around it are shadowed.
                if (!variables.has(name)) {
                    variables.set(name, visible);
                }
            }
            scope = scope.parent;
        }
        return variables;
    }

    rootAt(offset: number): BlockInfo {
        return new ViewInfo(new View(this.module.root, this.#scopeAt(offset).time));
    }

    nodesAt(offset: number): SyntaxNode[] {
        const nodes: SyntaxNode[] = [];
        let current: SyntaxNode | undefined = this.document;
        while (current !== undefined) {
            nodes.push(current);
            const children = childrenOf(current);
            // They are in source order, so only the last one that starts before it can be around it.
            current = children[countWhile(children, ({ start }) => start <= offset) - 1];
            if (current !== undefined && !contains(rangeOf(current), offset)) {
                break;
            }
        }
        return nodes;
    }

    valueOf(node: Node): Value | undefined {
        switch (node.type) {
            case "int":
            case "boolean":
                return present(node.value);
            case "float":
                return present(new FloatValue(node.value));
            case "null":
                return present(null);
            case "word": {
                // One that is the name of a type stands for the type.
                const known = this.module.results.get(node);
                if (known !== undefined) {
                    return present(known.value, known.time);
                }
                return node.value === null ? undefined : this.valueOf(node.value);
            }
            default: {
                const known = this.module.results.get(node);
                return known && present(known.value, known.time);
            }
        }
    }

    get(path: readonly Segment[]): Entry {
        return find({ view: this.#rootView, path });
    }

    trace(target: readonly Segment[] | Occurrence): Trace {
        const place = isPath(target)
            ? { view: this.#rootView, path: target }
            : target instanceof FileOccurrence
              ? target.place
              : undefined;
        return place === undefined || place.path.length === 0
            ? { steps: [], isComplete: true }
            : this.#tracer.trace(place);
    }

    typesOf({ role, range, entry }: Occurrence): readonly TypeInfo[] {
        if (role === "read" || role === "export") {
            return entry.value.kind === "unknown" ? entry.value.types : [];
        }
        const nodes = this.nodesAt(range.from);
        return findTypes(this.module, nodes, range.from);
    }

    blockTypesAt(offset: number): readonly TypeInfo[] {
        const nodes = this.nodesAt(offset);
        const { node } = this.#scopeAt(offset).scope;
        return findBlockTypes(this.module, nodes.slice(0, nodes.indexOf(node) + 1), offset);
    }

    valueTypesAt(offset: number): readonly TypeInfo[] {
        const directive = this.directiveAt(offset);
        if (directive === undefined) {
            return findTypes(this.module, this.nodesAt(offset), offset);
        }
        const node = this.nodesAt(directive.start).findLast(({ type }) => type === "directive");
        return node?.type === "directive"
            ? typesOfArgument(this.module, node, directive.args.length)
            : [];
    }

    directiveAt(offset: number): OpenDirective | undefined {
        return findDirective(this.module.syntax, offset);
    }

    signatureOf(type: "modifier" | "directive", name: string): Signature | undefined {
        const builtin = type === "modifier" ? BUILTIN_MODIFIERS.get(name) : undefined;
        return builtin ?? this.module.declared.get(`${type} ${name}`)?.signature;
    }

    /** @returns The innermost block around an offset, and the time before the statement there */
    #scopeAt(offset: number): { scope: Scope; time: number } {
        const { scopes, syntax } = this.module;
        // The document is always around it.
        const found = this.nodesAt(offset)
            .flatMap((node) => scopes.get(node as Node | DocumentNode) ?? [])
            .findLast((scope) => isInside(scope, offset, syntax.source)) as Scope;
        const { times, node } = found;
        const index = node.body.findIndex(({ start, end = start }) => end >= offset);
        return { scope: found, time: times[index === -1 ? times.length - 1 : index] ?? 0 };
    }
}

class FileOccurrence implements Occurrence {
    #record: OccurrenceRecord;

    constructor(record: OccurrenceRecord) {
        this.#record = record;
    }

    get place(): Place {
        return this.#record.place;
    }

    get role(): Occurrence["role"] {
        return this.#record.role;
    }

    get range(): Range {
        return this.#record.range;
    }

    get segment(): Segment {
        return this.#record.segment;
    }

    get variable(): Variable | undefined {
        return this.#record.variable;
    }

    get definition(): Location | undefined {
        const { place, variable } = this.#record;
        return variable === undefined
            ? resolvePlace(place).slot?.definition
            : { file: variable.file, range: variable.range };
    }

    get entry(): Entry {
        return find(this.#record.place);
    }

    get before(): Entry {
        const { role, place } = this.#record;
        if (role === "read" || role === "export") {
            return this.entry;
        }
        // Every statement has a time of its own.
        const { container, time } = place.view;
        return find({ view: new View(container, time - 1), path: place.path });
    }
}

class ViewInfo implements BlockInfo {
    readonly kind = "block";
    #view: View;

    constructor(view: View) {
        this.#view = view;
    }

    get isComplete(): boolean {
        return isComplete(this.#view);
    }

    get type(): TypeInfo | undefined {
        const { type } = this.#view.container;
        return type && new TypeData(type.data, type.isComplete);
    }

    keys(): string[] {
        return namesIn(this.#view, "key");
    }

    variables(): string[] {
        return namesIn(this.#view, "variable");
    }

    get(segment: Segment): Entry {
        return find({ view: this.#view, path: [segment] });
    }
}

class ArrayViewInfo implements ArrayInfo {
    readonly kind = "array";
    #view: View;

    constructor(view: View) {
        this.#view = view;
    }

    get length(): number | undefined {
        return this.#view.container.length;
    }

    get(index: number): Entry {
        return find({ view: this.#view, path: [{ type: "index", index }] });
    }
}

/** @param time When to read a block or array that is not a view yet */
function present(value: StoredValue, time: number = Infinity): Value {
    if (value instanceof Unknown) {
        return { kind: "unknown", kinds: value.kinds, types: value.types };
    }
    if (value instanceof Container) {
        return present(new View(value, time));
    }
    if (value instanceof View) {
        return value.kind === "block" ? new ViewInfo(value) : new ArrayViewInfo(value);
    }
    if (value === null) {
        return { kind: "null", value };
    }
    if (value instanceof FloatValue) {
        return { kind: "float", value };
    }
    switch (typeof value) {
        case "string":
            return { kind: "string", value };
        case "boolean":
            return { kind: "boolean", value };
        default:
            return { kind: "int", value };
    }
}

function find(place: Place): Entry {
    const { exists, value } = resolvePlace(place);
    return { exists, value: present(value) };
}

function listVariables(view: View): Map<string, VisibleVariable> {
    const variables = new Map<string, VisibleVariable>();
    for (const name of namesIn(view, "variable")) {
        const { exists, value, slot } = lookup(view, { type: "variable", name });
        if (slot?.variable !== undefined) {
            variables.set(name, { variable: slot.variable, exists, value: present(value) });
        }
    }
    return variables;
}

function isPath(target: readonly Segment[] | Occurrence): target is readonly Segment[] {
    return Array.isArray(target);
}

function contains({ from, to }: Range, offset: number): boolean {
    return from <= offset && offset <= to;
}

/**
 * @param isEarly Has to be true for some of the first items, and for none after those
 * @returns How many items it is true for
 */
function countWhile<T>(items: readonly T[], isEarly: (item: T) => boolean): number {
    let low = 0;
    let high = items.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (isEarly(items[middle] as T)) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/** @returns Whether an offset is between the braces of a block */
function isInside(
    { node: { type, start, end = start } }: Scope,
    offset: number,
    source: string,
): boolean {
    return type === "doc" || (offset > start && (offset < end || source[end - 1] !== "}"));
}

function childrenOf(node: SyntaxNode): readonly SyntaxNode[] {
    switch (node.type) {
        case "doc":
        case "block":
            return node.body;
        case "keyValue":
            return node.value === null ? [node.path] : [node.path, node.value];
        case "keyPath":
        case "variable":
            return node.segments;
        case "directive":
        case "modifier":
            return node.args;
        case "spread":
            return [node.source];
        case "array":
            return node.values;
        case "resolver":
            return node.branches;
        case "resolverBranch":
            return node.condition === undefined ? [node.value] : [node.condition, node.value];
        case "string":
            return node.chunks;
        case "embeddedValueChunk":
            return [node.value];
        default:
            return [];
    }
}
