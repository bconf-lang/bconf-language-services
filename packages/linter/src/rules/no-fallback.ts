import type { ResolverBranchNode, ResolverNode } from "bconfjs/tooling";
import type { Analysis, Fix } from "@bconf/language-service";
import { rangeOf } from "@bconf/language-service/utils";
import { firstLine } from "../helpers.ts";
import type { LintRule } from "../types.ts";

export const noFallback: LintRule = {
    severity: "warning",
    description:
        "A resolver in which every branch has a condition, so that it fails if none of them is met.",
    check(analysis) {
        if (analysis.hasSyntaxErrors) {
            return [];
        }
        const seen = new Set<ResolverNode>();
        return analysis.resolvers.flatMap(({ node, isReached, isUnmatched }) => {
            const { branches } = node;
            const last = branches.at(-1);
            if (
                isReached === "no" ||
                seen.has(node) ||
                last === undefined ||
                branches.some(({ condition }) => condition === undefined)
            ) {
                return [];
            }
            seen.add(node);
            // One that certainly fails is an error already.
            return isUnmatched !== "maybe"
                ? []
                : {
                      reason: "No branch is used if every condition is false",
                      range: firstLine(analysis, node),
                      related: [],
                      fixes: () => addFallback(analysis, node, last),
                  };
        });
    },
};

/** @returns The fix that adds `null` to a resolver, if it can be its value there */
function addFallback(analysis: Analysis, node: ResolverNode, last: ResolverBranchNode): Fix[] {
    const nodes = analysis.nodesAt(node.start);
    const around = nodes.slice(0, nodes.indexOf(node) + 1);
    // Such as a function, a spread or a condition, which cannot take `null`.
    const isValue = around.slice(0, -1).every((outer, index) => {
        if (outer.type === "resolverBranch") {
            return outer.condition !== around[index + 1];
        }
        return ["doc", "block", "keyValue", "array", "resolver"].includes(outer.type);
    });
    const isAllowed = analysis
        .valueTypesAt(node.start)
        .every((type) => type.kinds.includes("null"));
    if (!isValue || !isAllowed) {
        return [];
    }
    const { to } = rangeOf(last);
    return [{ title: "Add a fallback", edits: [{ range: { from: to, to }, text: " | null" }] }];
}
