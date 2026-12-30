// The comments that turn rules off.

import type { Analysis, Fix, Range } from "@bconf/language-service";
import { startOfLine, lineBreakOf } from "./helpers.ts";

/** A `// bconf-ignore` or `// bconf-ignore-file` comment. */
export type IgnoreComment = {
    /** The comment itself. */
    range: Range;
    /** The rules that it names, or none if it is for every lint rule. */
    rules: readonly string[];
    /**
     * Where the problems that it is for start: a line with what follows it in a string, or the
     * file.
     */
    target: Range;
    isForFile: boolean;
};

/**
 * Finds the comments that turn off rules. One that has its line for itself is for the next line
 * with something else on it.
 */
export function findIgnoreComments({
    source,
    tokens,
}: Pick<Analysis, "source" | "tokens">): IgnoreComment[] {
    if (!source.includes("bconf-ignore")) {
        return [];
    }
    const comments: IgnoreComment[] = [];
    /** The last line that a comment was for, which several comments before it can share. */
    let line = { from: 0, to: 0 };
    for (const [index, { type, literal, offset }] of tokens.entries()) {
        const [text, isForFile, rest = ""] =
            (type === "Comment" && /^\/\/\s*bconf-ignore(-file)?(?![^\s:])(.*)$/.exec(literal)) ||
            [];
        if (text === undefined) {
            continue;
        }
        // What follows the names says why.
        const words = rest.split(/[\s,:]+/).filter((word) => word !== "");
        const end = words.findIndex((word) => !/^[a-z][\w-]*(\.[\w-]+)+$/i.test(word));

        if (isForFile === undefined && line.from <= offset) {
            let first = index;
            while (first > 0 && tokens[first - 1]?.type !== "Newline") {
                first -= 1;
            }
            if (first === index) {
                while (["Newline", "Comment"].includes(tokens[first]?.type ?? "")) {
                    first += 1;
                }
            }
            // A string over several lines is one line of tokens.
            let last = first;
            while (last < tokens.length && tokens[last]?.type !== "Newline") {
                last += 1;
            }
            line = {
                from: tokens[first]?.offset ?? source.length,
                to: tokens[last]?.offset ?? source.length,
            };
        }
        comments.push({
            range: { from: offset, to: offset + literal.length },
            rules: end === -1 ? words : words.slice(0, end),
            target: isForFile === undefined ? line : { from: 0, to: source.length },
            isForFile: isForFile !== undefined,
        });
    }
    return comments;
}

/** Whether a comment can be on a line of its own above the line of an offset. */
export function canCommentAbove(analysis: Analysis, offset: number): boolean {
    const start = startOfLine(analysis.source, offset);
    // Only a string can be over several lines and have no place for one.
    return !analysis.nodesAt(start).some((node) => node.type === "string" && node.start < start);
}

/** @returns A fix that turns a rule off for the line that a problem starts in */
export function ignoreFix(source: string, offset: number, code: string): Fix {
    const from = startOfLine(source, offset);
    const [indent = ""] = /^[ \t]*/.exec(source.slice(from)) ?? [];
    const text = `${indent}// bconf-ignore ${code}${lineBreakOf(source)}`;
    return { title: `Ignore this ${code} problem`, edits: [{ range: { from, to: from }, text }] };
}
