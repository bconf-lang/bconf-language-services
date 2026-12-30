// Finds the statements that a value comes from, in the writes that the evaluation kept.

import { writeKeyPath, rangeOf } from "./syntax.ts";
import type { Segment, Trace, TracedLocation, TraceStep } from "./types.ts";
import {
    Container,
    Unknown,
    View,
    countUntil,
    fits,
    isOwnChoice,
    lookup,
    normalizeIndex,
    type Origin,
    type Place,
    type StatementRef,
    type StoredValue,
    type Write,
} from "./values.ts";

/** More than anyone reads. */
const MAX_STEPS = 500;
/** How many writes and steps one trace goes through, since references can multiply them. */
const MAX_WORK = 500_000;
/** How many references in a row are followed, which keeps this from running out of stack. */
const MAX_DEPTH = 400;

/**
 * Ends with the statement that is nearest to the traced value, so that following a reference adds
 * one link and copies nothing.
 */
type Link = { statement: StatementRef; inner: Link | undefined };

/** `time` is when it reached the container that is being followed, which puts the steps in order. */
type Step = {
    status: TraceStep["status"];
    time: number;
    statement: StatementRef;
    link: Link | undefined;
};

type Steps = { steps: readonly Step[]; isComplete: boolean };

const NOTHING: Steps = { steps: [], isComplete: true };

/** Traces the values of one analysis, and keeps what it finds. */
export class Tracer {
    #kept = new WeakMap<Container, Map<string, Steps>>();
    /** What is only valid for one trace. */
    #incomplete = new Map<Container, Map<string, Steps>>();
    #work = 0;
    #depth = 0;

    trace({ view, path }: Place): Trace {
        this.#work = 0;
        this.#incomplete.clear();
        const { steps, isComplete } = this.#follow(view, path);
        return {
            steps: steps.map(({ status, statement, link }) => ({
                status,
                location: toTracedLocation(statement),
                through: listLinks(link).map(toTracedLocation),
            })),
            isComplete,
        };
    }

    #follow(view: View, path: readonly Segment[]): Steps {
        const { container, time, isCopy } = view;
        const key = `${time} ${isCopy} ${writeKeyPath(path)}`;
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

    /** Follows a path into what a container was copied from. */
    #followBase({ container, isCopy }: View, path: readonly Segment[]): Steps {
        const isVariable = path[0]?.type === "variable";
        const base = isVariable ? container.variableBase : container.base;
        if (base === undefined || (isVariable && isCopy)) {
            return NOTHING;
        }
        const steps = this.#follow(base, path);
        return container.origin === undefined ? steps : addLink(steps, container.origin);
    }

    /** Adds what was written in a container to the steps before it. */
    #followWrites(view: View, [first, ...rest]: readonly Segment[], before: Steps): Steps {
        const { container, time } = view;
        const segment = first && normalizeIndex(view, first);
        if (segment === undefined || (segment.type === "variable" && view.isCopy)) {
            return NOTHING;
        }

        const { writes = [] } = container.slotOf(segment) ?? {};
        const unclear = segment.type !== "variable" ? container.unclear : [];
        let parts: Steps[] = [before];
        let previous: StoredValue | undefined;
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

    /** @param rest Path into what was assigned */
    #followAssigned(write: Write, rest: readonly Segment[], time: number): Steps {
        const { assigned, isDirect } = write;
        const { value: whole, place } = assigned ?? {};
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
        const value =
            whole instanceof Unknown ? whole.as(first.type === "index" ? "array" : "block") : whole;
        if (whole instanceof Unknown && value === undefined) {
            return single(write, "possible");
        }
        if (!(value instanceof Container || value instanceof View)) {
            return NOTHING;
        }
        const view = value instanceof View ? value : new View(value, time);
        if (!fits(first, view)) {
            return NOTHING;
        }
        const steps = this.#follow(view, rest);
        if (steps.steps.length === 0 && !steps.isComplete) {
            return { ...single(write, "used"), isComplete: false };
        }
        if (steps.steps.length === 0 && lookup(view, first).exists === "maybe") {
            return single(write, "possible");
        }
        return value instanceof View && !isOwnChoice(value) ? addLink(steps, write) : steps;
    }
}

function single({ statement, time }: Origin, status: TraceStep["status"]): Steps {
    return { steps: [{ status, time, statement, link: undefined }], isComplete: true };
}

function concat(parts: readonly Steps[]): Steps {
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
 */
function without(replaced: Steps, current: Steps): Steps {
    if (replaced.steps.length === 0 || current.steps.length === 0) {
        return replaced;
    }
    const nodes = new Set(current.steps.map(({ statement }) => statement.node));
    return {
        ...replaced,
        steps: replaced.steps.filter(({ statement }) => !nodes.has(statement.node)),
    };
}

/** Changes the status of the steps that a later or skipped statement is about. */
function setStatus(steps: Steps, status: TraceStep["status"]): Steps {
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
 * Adds the statement that brought the value on. One statement can do so more than once, or have
 * written the value itself, as in `a = [...[1, 2]]`, and is then only there once.
 *
 * @param isDirect Whether to leave the statement out
 */
function addLink(steps: Steps, { statement, time }: Origin, isDirect = false): Steps {
    return {
        ...steps,
        steps: steps.steps.map(({ status, statement: source, link: inner }) => ({
            status,
            time,
            statement: source,
            link:
                isDirect || (inner?.statement ?? source).node === statement.node
                    ? inner
                    : { statement, inner },
        })),
    };
}

/** @returns From where the value was written to where it ended up */
function listLinks(link: Link | undefined): StatementRef[] {
    const statements = [];
    for (let current = link; current !== undefined; current = current.inner) {
        statements.push(current.statement);
    }
    return statements.toReversed();
}

/**
 * @param left Ordered by time
 * @param right Ordered by time
 */
function merge(left: readonly Write[], right: readonly Write[]): readonly Write[] {
    return right.length === 0
        ? left
        : [...left, ...right].toSorted((first, second) => first.time - second.time);
}

export function toTracedLocation({ module: { file, syntax }, node }: StatementRef): TracedLocation {
    const range = rangeOf(node);
    return {
        file,
        range,
        source: syntax.source.slice(range.from, range.to),
        target: node.type === "keyValue" ? rangeOf(node.path) : range,
    };
}

/** A statement to show for a trace. `through` passes on the value of the statements before it. */
export type TracedStatement = { location: TracedLocation; status: TraceStep["status"] | "through" };

/**
 * Lists the statements of a trace from where the value was written to where it ended up. Steps next
 * to each other that went through the same statement only have it once, after them.
 */
export function listTraceStatements(steps: readonly TraceStep[]): TracedStatement[] {
    return listFrom(steps, 1);
}

function listFrom(steps: readonly TraceStep[], depth: number): TracedStatement[] {
    const statements: TracedStatement[] = [];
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
 * Lists the statements that set the value or a part of it, also if a later one replaced it. This
 * leaves out what only passed it on, and a `?=` that did nothing.
 */
export function listValueSources(steps: readonly TraceStep[]): TracedLocation[] {
    const places = new Map<string, TracedLocation>();
    for (const { status, location } of steps) {
        if (status !== "skipped") {
            places.set(`${location.range.from} ${location.file}`, location);
        }
    }
    return [...places.values()];
}

/** How many times a value was changed after it was first set. */
export function countValueChanges(steps: readonly TraceStep[]): number {
    const applied = groupByLink(
        steps.filter(({ status }) => status !== "skipped"),
        1,
    );
    const count = applied.reduce((sum, { via, steps: { length } }) => sum + (via ? 1 : length), 0);
    return Math.max(0, count - 1);
}

/**
 * @param depth Which statement in `through` to group them by, counted from the last one
 * @returns Only has steps in the same group if they are next to each other
 */
function groupByLink(
    steps: readonly TraceStep[],
    depth: number,
): { via: TracedLocation | undefined; steps: TraceStep[] }[] {
    const groups: { via: TracedLocation | undefined; steps: TraceStep[] }[] = [];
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
