import type { KeyValueNode } from "bconfjs/tooling";
import type { Analysis, Fix, Range, Variable } from "@bconf/language-service";
import { createRemovalFix, quoteForMessage, rangeOf } from "@bconf/language-service/utils";
import { hasEffects } from "../helpers.ts";
import type { LintRule } from "../types.ts";

export const unusedVariable: LintRule = {
    severity: "warning",
    description:
        "A variable that is never read or exported. One in a block does not change the one with the same name outside of it, as in `$debug = false` and `server = { $debug = true }`.",
    check: (analysis) =>
        findUnused(analysis).map((variable) => {
            const outer = findOuter(analysis, variable);
            const reason = `${quoteForMessage(variable.name)} is never used`;
            return {
                reason: outer ? `${reason}, and does not change the outer one` : reason,
                range: variable.range,
                related: outer
                    ? [
                          {
                              reason: "The one outside of the block",
                              range: outer.range,
                              ...(outer.file !== analysis.file && { file: outer.file }),
                          },
                      ]
                    : [],
                isUnnecessary: true,
                fixes: () => removeVariable(analysis, variable),
            };
        }),
};

function findUnused(analysis: Analysis): Variable[] {
    const { file, variables, hasUnknownReads } = analysis;
    /** The ones that something wanted to use, where it could not. */
    const wanted = new Set(
        analysis.problems.flatMap(({ code, related }) =>
            code === "eval.undefined-variable" ? related.map(({ range }) => range.from) : [],
        ),
    );
    const found = variables.filter(
        (variable) =>
            !variable.isRead &&
            !wanted.has(variable.range.from) &&
            !variable.isExported &&
            !variable.isExposed &&
            // A `ref()` starts at the root.
            !(hasUnknownReads && variable.path?.length === 1) &&
            !analysis.isInInvalidText(variable.name),
    );
    const { imports } = analysis;
    if (found.length === 0 || imports.length === 0) {
        return found;
    }
    // A file can also be imported for what it declares.
    const hasDeclarations = analysis.declarations.some((declared) => declared.file !== file);
    return found.filter(({ range: { from } }) => {
        const statement = analysis.nodesAt(from).findLast(({ type }) => type === "keyValue");
        const value = statement?.type === "keyValue" ? statement.value : undefined;
        const used = value && imports.find(({ range }) => range.from === value.start);
        return !used || (used.status === "loaded" && !hasDeclarations);
    });
}

/** Finds the variable with the same name that a block has around it, which somebody may have meant. */
function findOuter(analysis: Analysis, { name, range }: Variable): Variable | undefined {
    // It does not exist yet where it is declared.
    const outer = analysis.hasSyntaxErrors ? undefined : analysis.variableAt(name, range.from);
    return outer?.exists === "yes" ? outer.variable : undefined;
}

/** @returns The fix that removes every statement that writes to a variable */
function removeVariable(analysis: Analysis, variable: Variable): Fix[] {
    const statements = new Map<KeyValueNode, Range>();
    for (const { role, range } of analysis.occurrencesOf(variable)) {
        const statement = analysis.nodesAt(range.from).findLast(({ type }) => type === "keyValue");
        if (role === "read" || statement?.type !== "keyValue") {
            return [];
        }
        statements.set(statement, rangeOf(statement));
    }
    const ranges = [...statements.values()];
    return ranges.length === 0 || ranges.some((range) => hasEffects(analysis, range))
        ? []
        : [createRemovalFix(`Remove ${variable.name}`, analysis.source, ranges)];
}
