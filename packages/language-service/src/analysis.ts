// What other code can ask about a file, once it was evaluated.

import { FloatValue } from "bconfjs";
import type { DocumentNode, Node, Token } from "bconfjs/tooling";
import { BUILTIN_MODIFIERS } from "./builtins.ts";
import { findCompletions } from "./completions.ts";
import { findBlockTypes, findDirective, findTypes, typesOfArgument } from "./expected.ts";
import { findCall, findFunction } from "./functions.ts";
import { findIgnoreComments, lint } from "./lint.ts";
import { collectImports, findHidden } from "./problems.ts";
import { explainNames } from "./suggest.ts";
import { OccurrenceRecord, ViewInfo, find, present, presentUncertainRead } from "./present.ts";
import { findOccurrences } from "./references.ts";
import type { Module, Scope } from "./state.ts";
import { rangeOf } from "./syntax.ts";
import { Tracer } from "./trace.ts";
import { BUILTIN_TYPES } from "./type-info.ts";
import type {
    Analysis,
    Assignment,
    Block,
    BlockInfo,
    BuiltinType,
    Call,
    Completion,
    Entry,
    Finding,
    FunctionDeclaration,
    FunctionName,
    IgnoreComment,
    Import,
    LintOptions,
    Location,
    Occurrence,
    OpenCall,
    OpenDirective,
    Problem,
    Range,
    Resolver,
    Segment,
    Signature,
    SyntaxNode,
    Trace,
    TypeInfo,
    UncertainRead,
    Value,
    Variable,
    VisibleVariable,
} from "./types.ts";
import { View, lookup, namesIn } from "./values.ts";

export class FileAnalysis implements Analysis {
    module: Module;
    /** Only created when somebody asks, because the files that others import do not need them. */
    #occurrences: readonly OccurrenceRecord[] | undefined;
    #blocks: readonly Block[] | undefined;
    #problems: readonly Problem[] | undefined;
    #documentProblems: readonly Problem[] | undefined;
    #isHidden: ((name: string) => boolean) | undefined;
    #lintOptions: LintOptions;
    #uncertainReads: readonly UncertainRead[] | undefined;
    #tracer = new Tracer();

    constructor(module: Module, lintOptions: LintOptions) {
        this.module = module;
        this.#lintOptions = lintOptions;
    }

    get occurrences(): readonly Occurrence[] {
        this.#occurrences ??= this.module.occurrences.toSorted(
            (left, right) => left.range.from - right.range.from,
        );
        return this.#occurrences;
    }

    get assignments(): readonly Assignment[] {
        return this.module.assignments;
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

    get resolvers(): readonly Resolver[] {
        return this.module.resolvers;
    }

    get uncertainReads(): readonly UncertainRead[] {
        this.#uncertainReads ??= this.module.uncertainReads.map((record) =>
            presentUncertainRead(this.module, record),
        );
        return this.#uncertainReads;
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
            const problems = this.documentProblems;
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

    get documentProblems(): readonly Problem[] {
        if (this.#documentProblems === undefined) {
            const problems = explainNames(this.module);
            this.#documentProblems = problems.some(isDeprecation)
                ? problems.filter((problem) => !isDeprecation(problem))
                : problems;
        }
        return this.#documentProblems;
    }

    get ignoreComments(): readonly IgnoreComment[] {
        return findIgnoreComments(this);
    }

    get deprecations(): readonly Finding[] {
        return this.module.problems.filter(isDeprecation);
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

    occurrencesOf(target: Variable | Location | Occurrence): Occurrence[] {
        return findOccurrences(this, target);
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

    variableAt(name: string, offset: number): VisibleVariable | undefined {
        const { scope: innermost, time } = this.#scopeAt(offset);
        let scope: Scope | undefined = innermost;
        while (scope !== undefined) {
            const found = lookup(new View(scope.container, time), { type: "variable", name });
            const { exists, value, slot } = found;
            if (exists !== "no") {
                const variable = slot?.variable;
                return variable && { variable, exists, value: present(value) };
            }
            scope = scope.parent;
        }
        return undefined;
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
            : target instanceof OccurrenceRecord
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

    completionsAt(offset: number): Completion[] {
        return findCompletions(this, offset);
    }

    functionAt(offset: number): FunctionName | undefined {
        return findFunction(this, offset);
    }

    callAt(offset: number): OpenCall | undefined {
        return findCall(this, offset);
    }

    builtinTypeAt(offset: number): (BuiltinType & { name: string; range: Range }) | undefined {
        const word = this.nodesAt(offset).at(-1);
        if (word?.type !== "word" || this.directiveAt(word.start)?.role !== "type") {
            return undefined;
        }
        const type = BUILTIN_TYPES.get(word.text);
        return type && { ...type, name: word.text, range: rangeOf(word) };
    }

    importAt(offset: number): Import | undefined {
        return this.imports.find(({ range }) => contains(range, offset));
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
        const index = countWhile(node.body, ({ start, end = start }) => end < offset);
        return { scope: found, time: times[index] ?? 0 };
    }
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

function isDeprecation({ code }: Problem): boolean {
    return code === "lint.deprecated";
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
