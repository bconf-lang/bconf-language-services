/**
 * @import {
 *   DocumentNode,
 *   Node,
 *   Token
 * } from "bconfjs/tooling"
 * @import {
 *   Found,
 *   Module,
 *   OccurrenceRecord,
 *   Place,
 *   Scope,
 *   StoredValue
 * } from "./internal.d.ts"
 * @import {
 *   Analysis,
 *   ArrayInfo,
 *   BlockInfo,
 *   Call,
 *   Entry,
 *   Existence,
 *   FunctionDeclaration,
 *   Import,
 *   Location,
 *   Occurrence,
 *   Problem,
 *   Range,
 *   Segment,
 *   SyntaxNode,
 *   Trace,
 *   Value,
 *   Variable,
 *   VisibleVariable
 * } from "./types.d.ts"
 */

// What other code can ask about a file, once it was evaluated.

import { FloatValue } from "bconfjs";
import { collectImports } from "./problems.js";
import { Tracer } from "./trace.js";
import { ANYTHING, Container, Unknown, View, isComplete, lookup, namesIn } from "./values.js";

/** @type {Found} */
const MISSING = { exists: "no", value: ANYTHING, slot: undefined };

/** @implements {Analysis} */
export class FileAnalysis {
    /** @type {Module} */ module;
    /** @type {readonly Occurrence[]} */ occurrences;
    /** @type {WeakMap<Occurrence, Place>} */ #places = new WeakMap();
    #tracer = new Tracer();

    /** @param {Module} module */
    constructor(module) {
        this.module = module;
        this.occurrences = module.occurrences
            .toSorted((left, right) => left.range.from - right.range.from)
            .map((record) => {
                const occurrence = new FileOccurrence(record);
                this.#places.set(occurrence, record.place);
                return occurrence;
            });
    }

    /** @returns {string} */
    get file() {
        return this.module.file;
    }

    /** @returns {string} */
    get source() {
        return this.module.syntax.source;
    }

    /** @returns {DocumentNode} */
    get document() {
        return this.module.syntax.document;
    }

    /** @returns {readonly Token[]} */
    get tokens() {
        return this.module.syntax.tokens;
    }

    /** @returns {readonly Problem[]} */
    get problems() {
        return this.module.problems;
    }

    /** @returns {readonly Variable[]} */
    get variables() {
        return this.module.variables;
    }

    /** @returns {readonly Import[]} */
    get imports() {
        return this.module.imports;
    }

    /** @returns {readonly Call[]} */
    get calls() {
        return this.module.calls;
    }

    /** @returns {readonly FunctionDeclaration[]} */
    get declarations() {
        const { modules } = collectImports(this.module);
        return [...modules.add(this.module)].flatMap(({ declarations }) => declarations);
    }

    /** @returns {boolean} */
    get hasUnknownReads() {
        return this.module.hasUnknownReads;
    }

    /** @returns {ReadonlyMap<string, VisibleVariable>} */
    get exports() {
        return listVariables(new View(this.module.exports, this.module.end));
    }

    /** @returns {BlockInfo} */
    get root() {
        return new ViewInfo(this.#rootView);
    }

    /** @returns {View} */
    get #rootView() {
        return new View(this.module.root, this.module.end);
    }

    /**
     * @param {number} offset
     * @returns {Occurrence | undefined}
     */
    occurrenceAt(offset) {
        return this.occurrences.findLast(({ range }) => contains(range, offset));
    }

    /**
     * @param {Variable | Location} target
     * @returns {Occurrence[]}
     */
    occurrencesOf({ file, range }) {
        return this.occurrences.filter(
            ({ definition }) =>
                definition?.file === file &&
                definition.range.from === range.from &&
                definition.range.to === range.to,
        );
    }

    /**
     * @param {number} offset
     * @returns {Map<string, VisibleVariable>}
     */
    variablesAt(offset) {
        const found = this.#scopeAt(offset);
        /** @type {Map<string, VisibleVariable>} */
        const variables = new Map();
        /** @type {Scope | undefined} */
        let scope = found.scope;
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

    /**
     * @param {number} offset
     * @returns {BlockInfo}
     */
    rootAt(offset) {
        return new ViewInfo(new View(this.module.root, this.#scopeAt(offset).time));
    }

    /**
     * @param {number} offset
     * @returns {SyntaxNode[]}
     */
    nodesAt(offset) {
        /** @type {SyntaxNode[]} */
        const nodes = [];
        /** @type {SyntaxNode | undefined} */
        let current = this.document;
        while (current !== undefined) {
            nodes.push(current);
            current = childrenOf(current).findLast(({ start, end = start }) =>
                contains({ from: start, to: end }, offset),
            );
        }
        return nodes;
    }

    /**
     * @param {Node} node
     * @returns {Value | undefined}
     */
    valueOf(node) {
        switch (node.type) {
            case "int":
            case "boolean":
                return present(node.value);
            case "float":
                return present(new FloatValue(node.value));
            case "null":
                return present(null);
            case "word":
                return node.value === null ? undefined : this.valueOf(node.value);
            default: {
                const known = this.module.results.get(node);
                return known && present(known.result.value, known.time);
            }
        }
    }

    /**
     * @param {readonly Segment[]} path
     * @returns {Entry}
     */
    get(path) {
        return find({ view: this.#rootView, path });
    }

    /**
     * @param {readonly Segment[] | Occurrence} target
     * @returns {Trace}
     */
    trace(target) {
        const place = isPath(target)
            ? { view: this.#rootView, path: target }
            : this.#places.get(target);
        return place === undefined || place.path.length === 0
            ? { steps: [], isComplete: true }
            : this.#tracer.trace(place);
    }

    /**
     * @param {number} offset
     * @returns {{ scope: Scope; time: number }} The innermost block around an offset, and the time
     *   before the statement there
     */
    #scopeAt(offset) {
        const { scopes, syntax } = this.module;
        // The document is always around it.
        const found = /** @type {Scope} */ (
            this.nodesAt(offset)
                .flatMap((node) => scopes.get(/** @type {Node | DocumentNode} */ (node)) ?? [])
                .findLast((scope) => isInside(scope, offset, syntax.source))
        );
        const { times, node } = found;
        const index = node.body.findIndex(({ start, end = start }) => end >= offset);
        return { scope: found, time: times[index === -1 ? times.length - 1 : index] ?? 0 };
    }
}

/** @implements {Occurrence} */
class FileOccurrence {
    /** @type {OccurrenceRecord} */ #record;

    /** @param {OccurrenceRecord} record */
    constructor(record) {
        this.#record = record;
    }

    /** @returns {Occurrence["role"]} */
    get role() {
        return this.#record.role;
    }

    /** @returns {Range} */
    get range() {
        return this.#record.range;
    }

    /** @returns {Segment} */
    get segment() {
        return this.#record.segment;
    }

    /** @returns {Variable | undefined} */
    get variable() {
        return this.#record.variable;
    }

    /** @returns {Location | undefined} */
    get definition() {
        const { place, variable } = this.#record;
        return variable === undefined
            ? resolvePlace(place).slot?.definition
            : { file: variable.file, range: variable.range };
    }

    /** @returns {Entry} */
    get entry() {
        return find(this.#record.place);
    }
}

/** @implements {BlockInfo} */
class ViewInfo {
    /** @type {"block"} */ kind = "block";
    /** @type {View} */ #view;

    /** @param {View} view */
    constructor(view) {
        this.#view = view;
    }

    /** @returns {boolean} */
    get isComplete() {
        return isComplete(this.#view);
    }

    /** @returns {string[]} */
    keys() {
        return namesIn(this.#view, "key");
    }

    /** @returns {string[]} */
    variables() {
        return namesIn(this.#view, "variable");
    }

    /**
     * @param {Segment} segment
     * @returns {Entry}
     */
    get(segment) {
        return find({ view: this.#view, path: [segment] });
    }
}

/** @implements {ArrayInfo} */
class ArrayViewInfo {
    /** @type {"array"} */ kind = "array";
    /** @type {View} */ #view;

    /** @param {View} view */
    constructor(view) {
        this.#view = view;
    }

    /** @returns {number | undefined} */
    get length() {
        return this.#view.container.length;
    }

    /**
     * @param {number} index
     * @returns {Entry}
     */
    get(index) {
        return find({ view: this.#view, path: [{ type: "index", index }] });
    }
}

/**
 * @param {StoredValue} value
 * @param {number} [time] When to read a block or array that is not a view yet
 * @returns {Value}
 */
function present(value, time = Infinity) {
    if (value instanceof Unknown) {
        return { kind: "unknown", kinds: value.kinds };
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

/**
 * @param {Place} place
 * @returns {Entry}
 */
function find(place) {
    const { exists, value } = resolvePlace(place);
    return { exists, value: present(value) };
}

/**
 * @param {Place} place
 * @returns {Found}
 */
function resolvePlace({ view, path }) {
    /** @type {Existence} */
    let exists = "yes";
    /** @type {Found} */
    let last = { exists: "yes", value: view, slot: undefined };
    for (const segment of path) {
        const { value: current } = last;
        /** @type {Found} */
        let found = MISSING;
        if (current instanceof Unknown) {
            found = { ...MISSING, exists: "maybe" };
        } else if (
            current instanceof View &&
            (segment.type === "index") === (current.kind === "array")
        ) {
            found = lookup(current, segment);
        }
        if (found.exists === "no") {
            return MISSING;
        }
        exists = found.exists === "maybe" ? "maybe" : exists;
        last = found;
    }
    return { ...last, exists };
}

/**
 * @param {View} view
 * @returns {Map<string, VisibleVariable>}
 */
function listVariables(view) {
    /** @type {Map<string, VisibleVariable>} */
    const variables = new Map();
    for (const name of namesIn(view, "variable")) {
        const { exists, value, slot } = lookup(view, { type: "variable", name });
        if (slot?.variable !== undefined) {
            variables.set(name, { variable: slot.variable, exists, value: present(value) });
        }
    }
    return variables;
}

/**
 * @param {readonly Segment[] | Occurrence} target
 * @returns {target is readonly Segment[]}
 */
function isPath(target) {
    return Array.isArray(target);
}

/**
 * @param {Range} range
 * @param {number} offset
 * @returns {boolean}
 */
function contains({ from, to }, offset) {
    return from <= offset && offset <= to;
}

/**
 * @param {Scope} scope
 * @param {number} offset
 * @param {string} source
 * @returns {boolean} Whether an offset is between the braces of a block
 */
function isInside({ node: { type, start, end = start } }, offset, source) {
    return type === "doc" || (offset > start && (offset < end || source[end - 1] !== "}"));
}

/**
 * @param {SyntaxNode} node
 * @returns {readonly SyntaxNode[]}
 */
function childrenOf(node) {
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
