import type { Range, Variable } from "@bconf/language-service";
import { quoteForMessage, rangeOf } from "@bconf/language-service/utils";
import type { LintRule } from "../types.ts";

export const changedExport: LintRule = {
    severity: "warning",
    description:
        "A variable that changes after `@export`, which exports the value that it had until then.",
    check(analysis) {
        if (analysis.hasSyntaxErrors) {
            return [];
        }
        /** Where each variable is exported last. */
        const exports = new Map<Variable, Range>();
        for (const { node, isReached } of analysis.calls) {
            if (node.name === "@export" && isReached === "yes") {
                for (const { role, variable, range } of analysis.occurrencesIn(rangeOf(node))) {
                    if (role === "export" && variable !== undefined) {
                        exports.set(variable, range);
                    }
                }
            }
        }
        if (exports.size === 0) {
            return [];
        }
        return analysis.assignments.flatMap(({ node, isReached, isSkipped }) => {
            if (
                isReached !== "yes" ||
                isSkipped !== "no" ||
                node.path.segments[0]?.type !== "variableKey"
            ) {
                return [];
            }
            const [first] = analysis.occurrencesIn(rangeOf(node.path));
            const range = first?.variable && exports.get(first.variable);
            return range === undefined || range.from > node.start
                ? []
                : {
                      reason: `${quoteForMessage(first?.variable?.name)} is already exported without this change`,
                      range: rangeOf(node.path),
                      related: [{ reason: "It is exported here", range }],
                  };
        });
    },
};
