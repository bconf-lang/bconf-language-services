import type { Node, ResolverBranchNode } from "bconfjs/tooling";
import type { Analysis, Fix, Range } from "@bconf/language-service";
import { rangeOf } from "@bconf/language-service/utils";
import type { Finding, LintRule } from "../types.ts";

const NEVER_USED = "This branch is never used";

export const unreachableBranch: LintRule = {
    severity: "warning",
    description:
        "A branch that is never used, because one before it has no condition, or has the same one.",
    check: (analysis) =>
        analysis.resolvers.flatMap(({ node: { branches, start }, isReached }) => {
            const { problems } = analysis;
            const [first, second] = branches;
            const last = branches.at(-1);
            // Most have one condition and one other branch, where nothing can be wrong.
            if (
                isReached === "no" ||
                last === undefined ||
                branches.length < 2 ||
                (last === second && first?.condition && !second.condition)
            ) {
                return [];
            }
            const fallback = branches.findIndex(({ condition }) => condition === undefined);
            const findings: Finding[] = [];
            const after = fallback === -1 ? undefined : branches[fallback + 1];
            // The rest of a condition can be missing, such as in `$a == 1 => 2`.
            const isBroken = problems.some(
                ({ code, range }) =>
                    code === "syntax.unexpected" &&
                    range.from >= start &&
                    range.from <= (last.end ?? start),
            );
            if (after !== undefined && !isBroken) {
                const before = branches[fallback] as ResolverBranchNode;
                findings.push({
                    reason: NEVER_USED,
                    range: { from: after.start, to: rangeOf(last).to },
                    related: [{ reason: "This branch has no condition", range: rangeOf(before) }],
                    isUnnecessary: true,
                    fixes: () => removeBranches(analysis, before, after, last),
                });
            }
            const seen = new Map<string, Range>();
            const tried = fallback === -1 ? branches : branches.slice(0, fallback);
            for (const [index, branch] of tried.entries()) {
                const range = rangeOf(branch.condition as Node);
                const text = analysis.source.slice(range.from, range.to);
                const same = seen.get(text);
                // A custom function can have another result each time.
                const isRepeated =
                    same !== undefined &&
                    branch.condition?.type !== "boolean" &&
                    !analysis.calls.some(
                        ({ node, isBuiltin }) =>
                            !isBuiltin && node.start >= range.from && node.start < range.to,
                    );
                if (isRepeated) {
                    const before = branches[index - 1] as ResolverBranchNode;
                    findings.push({
                        reason: NEVER_USED,
                        range: rangeOf(branch),
                        related: [{ reason: "The same condition", range: same }],
                        isUnnecessary: true,
                        fixes: () => removeBranches(analysis, before, branch, branch),
                    });
                }
                seen.set(text, same ?? range);
            }
            return findings;
        }),
};

/**
 * @param before The branch before the ones to remove
 * @returns The fix that removes branches, with the `|` before them
 */
function removeBranches(
    { source, tokens }: Analysis,
    before: ResolverBranchNode,
    first: ResolverBranchNode,
    last: ResolverBranchNode,
): Fix[] {
    let { to: from } = rangeOf(before);
    const between = tokens.filter(({ offset }) => offset >= from && offset < first.start);
    const comment = between.findLast(({ type }) => type === "Comment");
    if (comment !== undefined) {
        // The comment stays.
        const pipe = between.findLast(({ type }) => type === "Pipe");
        if (pipe === undefined || pipe.offset < comment.offset) {
            return [];
        }
        const newline = source.lastIndexOf("\n", pipe.offset);
        const lineBreak = source[newline - 1] === "\r" ? newline - 1 : newline;
        from = newline > comment.offset ? lineBreak : pipe.offset;
    }
    const title = first === last ? "Remove this branch" : "Remove these branches";
    return [{ title, edits: [{ range: { from, to: rangeOf(last).to }, text: "" }] }];
}
