/**
 * @import {
 *   Origin,
 *   Place,
 *   StatementRef,
 *   StoredValue,
 *   Write
 * } from "./internal.d.ts"
 * @import {
 *   Segment,
 *   Trace,
 *   TracedLocation,
 *   TracedStatement,
 *   TraceStep
 * } from "./types.d.ts"
 */

// Finds the statements that a value comes from, in the writes that the evaluation kept.

import { formatPath, rangeOf } from "./syntax.js";
import { Container, Unknown, View, countUntil, lookup, normalizeIndex } from "./values.js";

/** More than anyone reads. */
const MAX_STEPS = 500;
/** How many writes and steps one trace goes through, since references can multiply them. */
const MAX_WORK = 500_000;
/** How many references in a row are followed, which keeps this from running out of stack. */
const MAX_DEPTH = 400;

/**
 * Ends with the statement that is nearest to the traced value, so that following a reference adds
 * one link and copies nothing.
 *
 * @typedef {{ statement: StatementRef; inner: Link | undefined }} Link
 */

/**
 * `time` is when it reached the container that is being followed, which puts the steps in order.
 *
 * @typedef {{
 *     status: TraceStep["status"];
 *     time: number;
 *     statement: StatementRef;
 *     link: Link | undefined;
 * }} Step
 */

/** @typedef {{ steps: readonly Step[]; isComplete: boolean }} Steps */

/** @type {Steps} */
const NOTHING = { steps: [], isComplete: true };

/** Traces the values of one analysis, and keeps what it finds. */
export class Tracer {
    /** @type {WeakMap<Container, Map<string, Steps>>} */ #kept = new WeakMap();
    /** @type {Map<Container, Map<string, Steps>>} What is only valid for one trace */
    #incomplete = new Map();
    #work = 0;
    #depth = 0;

    /**
     * @param {Place} place
     * @returns {Trace}
     */
    trace({ view, path }) {
        this.#work = 0;
        this.#incomplete.clear();
        const { steps, isComplete } = this.#follow(view, path);
        return {
            steps: steps.map(({ status, statement, link }) => ({
                status,
                location: locate(statement),
                through: listLinks(link).map(locate),
            })),
            isComplete,
        };
    }

    /**
     * @param {View} view
     * @param {readonly Segment[]} path
     * @returns {Steps}
     */
    #follow(view, path) {
        const { container, time, isCopy } = view;
        const key = `${time} ${isCopy} ${formatPath(path)}`;
        const known =
            this.#kept.get(container)?.get(key) ?? this.#incomplete.get(container)?.get(key);
        if (known !== undefined) {
            return known;
        }
        if (this.#depth >= MAX_DEPTH || this.#work >= MAX_WORK) {
            return { steps: [], isComplete: false };
        }

        this.#depth += 1;
        const steps = this.#followBase(view, path);
        const result = this.#followWrites(view, path, steps);
        this.#depth -= 1;

        const cache = result.isComplete ? this.#kept : this.#incomplete;
        let entries = cache.get(container);
        if (entries === undefined) {
            entries = new Map();
            cache.set(container, entries);
        }
        entries.set(key, result);
        return result;
    }

    /**
     * Follows a path into what a container was copied from.
     *
     * @param {View} view
     * @param {readonly Segment[]} path
     * @returns {Steps}
     */
    #followBase({ container, isCopy }, path) {
        const isVariable = path[0]?.type === "variable";
        const base = isVariable ? container.variableBase : container.base;
        if (base === undefined || (isVariable && isCopy)) {
            return NOTHING;
        }
        const steps = this.#follow(base, path);
        return container.origin === undefined ? steps : addLink(steps, container.origin);
    }

    /**
     * Adds what was written in a container to the steps before it.
     *
     * @param {View} view
     * @param {readonly Segment[]} path
     * @param {Steps} before
     * @returns {Steps}
     */
    #followWrites(view, [first, ...rest], before) {
        const { container, time } = view;
        const segment = first && normalizeIndex(view, first);
        if (segment === undefined || (segment.type === "variable" && view.isCopy)) {
            return NOTHING;
        }

        const { writes = [] } = container.slotOf(segment) ?? {};
        const unclear = segment.type !== "variable" ? container.unclear : [];
        /** @type {Steps[]} */
        let parts = [before];
        /** @type {StoredValue | undefined} */
        let previous;
        for (const write of merge(
            writes.slice(0, countUntil(writes, time)),
            unclear.slice(0, countUntil(unclear, time)),
        )) {
            this.#work += 1;
            if (write.type === "whole") {
                const steps = this.#followAssigned(write, rest, time);
                this.#work += steps.steps.length;
                if (write.status === "used") {
                    const replaced = concat(parts);
                    this.#work += replaced.steps.length;
                    parts = [setStatus(without(replaced, steps), "replaced"), steps];
                } else {
                    parts.push(setStatus(steps, write.status));
                }
            } else if (rest.length === 0) {
                parts.push(single(write, write.status));
            } else if (write.value instanceof Container && write.value !== previous) {
                // The value became one of its own here, which has the changes from now on.
                parts = [this.#followWrites(new View(write.value, time), rest, concat(parts))];
            }
            previous = write.value;
        }
        return concat(parts);
    }

    /**
     * @param {Write} write
     * @param {readonly Segment[]} rest Path into what was assigned
     * @param {number} time
     * @returns {Steps}
     */
    #followAssigned(write, rest, time) {
        const { assigned, isDirect = false } = write;
        const { value, place } = assigned ?? {};
        if (place !== undefined) {
            const steps = this.#follow(place.view, [...place.path, ...rest]);
            // Without a step, only this statement is known.
            return steps.steps.length === 0
                ? { ...single(write, "used"), isComplete: steps.isComplete }
                : addLink(steps, write, isDirect);
        }

        const [first] = rest;
        if (first === undefined) {
            return single(write, "used");
        }
        if (value instanceof Unknown) {
            return single(write, "possible");
        }
        if (!(value instanceof Container || value instanceof View)) {
            return NOTHING;
        }
        const view = value instanceof View ? value : new View(value, time);
        if ((first.type === "index") !== (view.kind === "array")) {
            return NOTHING;
        }
        const steps = this.#follow(view, rest);
        if (steps.steps.length === 0 && !steps.isComplete) {
            return { ...single(write, "used"), isComplete: false };
        }
        if (steps.steps.length === 0 && lookup(view, first).exists === "maybe") {
            return single(write, "possible");
        }
        return value instanceof View ? addLink(steps, write) : steps;
    }
}

/**
 * @param {Origin} origin
 * @param {TraceStep["status"]} status
 * @returns {Steps}
 */
function single({ statement, time }, status) {
    return { steps: [{ status, time, statement, link: undefined }], isComplete: true };
}

/**
 * @param {readonly Steps[]} parts
 * @returns {Steps}
 */
function concat(parts) {
    const filled = parts.filter(({ steps, isComplete }) => steps.length > 0 || !isComplete);
    if (filled.length <= 1) {
        return filled[0] ?? NOTHING;
    }
    // A value can change after a later statement was skipped, so the parts can overlap.
    const steps = filled
        .flatMap((part) => part.steps)
        .toSorted((left, right) => left.time - right.time);
    return {
        // The last ones decide what the value is.
        steps: steps.slice(-MAX_STEPS),
        isComplete: steps.length <= MAX_STEPS && filled.every(({ isComplete }) => isComplete),
    };
}

/**
 * Leaves out what a new value still comes from, such as after `$x = { ...$x }`. The steps of the
 * new value already have it.
 *
 * @param {Steps} replaced
 * @param {Steps} current
 * @returns {Steps}
 */
function without(replaced, current) {
    if (replaced.steps.length === 0 || current.steps.length === 0) {
        return replaced;
    }
    const nodes = new Set(current.steps.map(({ statement }) => statement.node));
    return {
        ...replaced,
        steps: replaced.steps.filter(({ statement }) => !nodes.has(statement.node)),
    };
}

/**
 * Changes the status of the steps that a later or skipped statement is about.
 *
 * @param {Steps} steps
 * @param {TraceStep["status"]} status
 * @returns {Steps}
 */
function setStatus(steps, status) {
    if (status === "used" || steps.steps.length === 0) {
        return steps;
    }
    return {
        ...steps,
        steps: steps.steps.map(({ status: before, time, statement, link }) => ({
            status:
                before === "used" || (status === "replaced" && before === "possible")
                    ? status
                    : before,
            time,
            statement,
            link,
        })),
    };
}

/**
 * @param {Steps} steps
 * @param {Origin} origin The statement that brought the value on
 * @param {boolean} [isDirect] Whether to leave the statement out
 * @returns {Steps}
 */
function addLink(steps, { statement, time }, isDirect = false) {
    return {
        ...steps,
        steps: steps.steps.map(({ status, statement: source, link: inner }) => ({
            status,
            time,
            statement: source,
            link: isDirect ? inner : { statement, inner },
        })),
    };
}

/**
 * @param {Link | undefined} link
 * @returns {StatementRef[]} From where the value was written to where it ended up
 */
function listLinks(link) {
    const statements = [];
    for (let current = link; current !== undefined; current = current.inner) {
        statements.push(current.statement);
    }
    return statements.toReversed();
}

/**
 * @param {readonly Write[]} left Ordered by time
 * @param {readonly Write[]} right Ordered by time
 * @returns {readonly Write[]}
 */
function merge(left, right) {
    return right.length === 0
        ? left
        : [...left, ...right].toSorted((first, second) => first.time - second.time);
}

/**
 * @param {StatementRef} statement
 * @returns {TracedLocation}
 */
export function locate({ module: { file, syntax }, node }) {
    const range = rangeOf(node);
    return {
        file,
        range,
        source: syntax.source.slice(range.from, range.to),
        target: node.type === "keyValue" ? rangeOf(node.path) : range,
    };
}

/**
 * Lists the statements of a trace from where the value was written to where it ended up. Steps next
 * to each other that went through the same statement only have it once, after them.
 *
 * @param {readonly TraceStep[]} steps
 * @returns {TracedStatement[]}
 */
export function listStatements(steps) {
    return listFrom(steps, 1);
}

/**
 * @param {readonly TraceStep[]} steps
 * @param {number} depth
 * @returns {TracedStatement[]}
 */
function listFrom(steps, depth) {
    /** @type {TracedStatement[]} */
    const statements = [];
    for (const { via, steps: inner } of groupByLink(steps, depth)) {
        if (via === undefined) {
            statements.push(...inner.map(({ status, location }) => ({ location, status })));
        } else {
            statements.push(...listFrom(inner, depth + 1), { location: via, status: "through" });
        }
    }
    return statements;
}

/**
 * How many times a value was changed after it was first set.
 *
 * @param {readonly TraceStep[]} steps
 * @returns {number}
 */
export function countChanges(steps) {
    const applied = groupByLink(
        steps.filter(({ status }) => status !== "skipped"),
        1,
    );
    const count = applied.reduce((sum, { via, steps: { length } }) => sum + (via ? 1 : length), 0);
    return Math.max(0, count - 1);
}

/**
 * @param {readonly TraceStep[]} steps
 * @param {number} depth Which statement in `through` to group them by, counted from the last one
 * @returns {{ via: TracedLocation | undefined; steps: TraceStep[] }[]} Only has steps in the same
 *   group if they are next to each other
 */
function groupByLink(steps, depth) {
    /** @type {{ via: TracedLocation | undefined; steps: TraceStep[] }[]} */
    const groups = [];
    for (const step of steps) {
        const via = step.through.at(-depth);
        const last = groups.at(-1);
        if (
            last !== undefined &&
            last.via?.file === via?.file &&
            last.via?.range.from === via?.range.from
        ) {
            last.steps.push(step);
        } else {
            groups.push({ via, steps: [step] });
        }
    }
    return groups;
}
