// Finds what in a document sets a value, so that a problem with it can be shown there.

import type { KeyPathNode, Node } from "bconfjs/tooling";
import type { Module } from "./state.ts";
import { rangeOf, rangeOfFirstLine } from "./syntax.ts";
import type { Location, Range, RelatedPlace, Segment } from "./types.ts";
import {
    Container,
    View,
    fits,
    lookup,
    resolvePlace,
    type ReadValue,
    type StatementRef,
    type Write,
} from "./values.ts";

export type Path = readonly (string | number)[];

/** What a value is written as, and by which statement. */
export type Origin = {
    expression: Node | KeyPathNode | undefined;
    statement: StatementRef | undefined;
};

export type Spot = Origin & {
    /** Where its key is. */
    key: Range | undefined;
    /** Where another file sets it. */
    elsewhere: Location | undefined;
    /** Whether `expression` is not the value itself, but has it in it. */
    isPart?: boolean;
};

/** Finds what in a file sets a part of a value, or the statement that brings it from another file. */
export function locateValue(module: Module, view: View, path: Path, start?: Origin): Spot {
    let spot: Spot = {
        expression: undefined,
        statement: undefined,
        key: undefined,
        elsewhere: undefined,
        ...start,
    };
    let current: ReadValue = view;
    for (const part of path) {
        const segment = partToSegment(part);
        if (!(current instanceof View) || !fits(segment, current)) {
            break;
        }
        const { slot, write, value } = lookup(current, segment);
        if (slot === undefined) {
            break;
        }
        spot = locatePart(module, spot, part, wholeWrite(slot.writes, write)) ?? {
            expression: undefined,
            statement: undefined,
            // Only parts of it were set, such as in `server.port = 80`.
            key: slot.definition?.file === module.file ? slot.definition.range : spot.key,
            elsewhere: undefined,
        };
        current = value;
    }
    return spot;
}

/** @returns The last write up to another one that set the whole value */
function wholeWrite(writes: readonly Write[], last: Write | undefined): Write | undefined {
    for (let index = last ? writes.lastIndexOf(last) : -1; index >= 0; index -= 1) {
        const write = writes[index];
        if (write?.type === "whole" && write.status !== "skipped") {
            return write;
        }
    }
    return undefined;
}

/** @param outer What the value is in */
function locatePart(
    module: Module,
    outer: Spot,
    part: string | number,
    write: Write | undefined,
): Spot | undefined {
    if (write === undefined) {
        return undefined;
    }
    const isWritten = write.statement === outer.statement;
    const { expression: array } = outer;
    const item =
        isWritten && typeof part === "number" && array?.type === "array"
            ? partAt<Node>(module, array.values, part)
            : undefined;
    const { own, elsewhere } = followWrite(module, write, item?.type === "spread");
    if (own === undefined || own.statement === outer.statement) {
        const expression = item?.type === "spread" ? item : (item ?? outer.expression);
        const isPart = item === undefined || item.type === "spread";
        const key = item === undefined ? outer.key : undefined;
        return { ...outer, expression, key, elsewhere, isPart };
    }
    const { node } = own.statement;
    const isAssigned = node.type === "keyValue";
    const key = isAssigned ? node.path.segments.at(-1) : undefined;
    return {
        expression: isAssigned
            ? (node.value ?? node.path)
            : node.type === "spread"
              ? node.source
              : node,
        statement: own.statement,
        key: key && rangeOf(key),
        elsewhere,
        isPart: node.type === "spread",
    };
}

/**
 * Follows a write to where the value was spread from.
 *
 * @param isSpread Whether it is an item that a spread added
 * @returns The last write in the file, and where another file has the value
 */
function followWrite(
    module: Module,
    write: Write,
    isSpread: boolean,
): { own: Write | undefined; elsewhere: Location | undefined } {
    let own: Write | undefined;
    let elsewhere: Location | undefined;
    let current: Write | undefined = write;
    let canFollow = isSpread;
    while (current !== undefined) {
        const { statement, assigned, isDirect }: Write = current;
        if (statement.module !== module) {
            const { node } = statement;
            const range = rangeOfFirstLine(node, statement.module.syntax.source);
            elsewhere = { file: statement.module.file, range };
        } else if (elsewhere === undefined) {
            own = current;
        }
        canFollow ||= isDirect || statement.node.type === "spread";
        if (!canFollow || assigned?.place === undefined) {
            break;
        }
        canFollow = false;
        const { slot, write: source } = resolvePlace(assigned.place);
        current = slot && wholeWrite(slot.writes, source);
    }
    return { own, elsewhere };
}

/** Where the items of each part of an array start, up to a spread whose length is not known. */
const STARTS = new WeakMap<object, { module: Module; starts: readonly number[] }>();

/** @returns What adds the item at an index: the item itself, a spread, or nothing */
export function partAt<T extends Node>(
    module: Module,
    parts: readonly T[],
    index: number,
): T | undefined {
    let { module: owner, starts } = STARTS.get(parts) ?? {};
    if (starts === undefined || owner !== module) {
        starts = startsOf(module, parts);
        owner = module;
        STARTS.set(parts, { module, starts });
    }
    // The last one that starts at the index or before it.
    let [low, high] = [0, starts.length];
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if ((starts[middle] as number) <= index) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return parts[low - 1];
}

function startsOf({ results }: Module, parts: readonly Node[]): number[] {
    const starts: number[] = [];
    let start = 0;
    for (const part of parts) {
        starts.push(start);
        if (part.type === "spread") {
            const value = results.get(part.source)?.value;
            const container = value instanceof View ? value.container : value;
            if (!(container instanceof Container) || container.length === undefined) {
                break;
            }
            start += container.length;
        } else {
            start += 1;
        }
    }
    return starts;
}

/** @param part What to mark, if both are in the file */
export function rangeOfSpot(
    { syntax: { source } }: Module,
    { expression, key }: Spot,
    part: "key" | "value",
): Range | undefined {
    const value = expression && rangeOfFirstLine(expression, source);
    return part === "key" ? (key ?? value) : (value ?? key);
}

export function partToSegment(part: string | number): Segment {
    return typeof part === "number" ? { type: "index", index: part } : { type: "key", name: part };
}

/**
 * @param range Where it is in the file, if that is not what the problem marks
 * @returns Where the value is from
 */
export function relatedTo({ elsewhere }: Spot, range?: Range): RelatedPlace[] {
    const reason = "The value is from here";
    if (elsewhere !== undefined) {
        return [{ reason, file: elsewhere.file, range: elsewhere.range }];
    }
    return range === undefined ? [] : [{ reason, range }];
}
