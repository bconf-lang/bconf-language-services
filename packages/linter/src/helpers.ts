// What several rules need.

import type { Node } from "bconfjs/tooling";
import type { Analysis, Kind, Range, Value } from "@bconf/language-service";
import { rangeOf } from "@bconf/language-service/utils";

/** The part of a node to mark, because one with many lines would hide everything else in it. */
export function firstLine({ source }: Analysis, node: Node): Range {
    const { from, to } = rangeOf(node);
    const [line = ""] = source.slice(from, to).split(/\r?\n/, 1);
    return { from, to: from + line.length };
}

/** Whether something in a range does more than make a value. */
export function hasEffects({ calls }: Analysis, { from, to }: Range): boolean {
    return calls.some(
        ({ node, isBuiltin }) =>
            node.start >= from &&
            node.start < to &&
            (!isBuiltin || ["@import", "@export", "@declare"].includes(node.name)),
    );
}

export function kindsOf(value: Value): readonly Kind[] {
    return value.kind === "unknown" ? value.kinds : [value.kind];
}

export function isContainer(kinds: readonly Kind[]): boolean {
    return kinds.every((kind) => kind === "block" || kind === "array");
}

/** Whether they cannot have the same type. Both kinds of numbers count as one. */
export function isDisjoint(left: Value, right: Value): boolean {
    const [first, second] = [left, right].map((value) =>
        kindsOf(value).map((kind) => (kind === "float" ? "int" : kind)),
    ) as [Kind[], Kind[]];
    return !first.some((kind) => second.includes(kind));
}

export function startOfLine(source: string, offset: number): number {
    return offset === 0 ? 0 : source.lastIndexOf("\n", offset - 1) + 1;
}

export function lineBreakOf(source: string): string {
    return source.includes("\r\n") ? "\r\n" : "\n";
}
