import { quoteForMessage } from "@bconf/language-service/utils";
import type { LintRule } from "../types.ts";

export const deprecated: LintRule = {
    severity: "warning",
    description:
        "A key, value or function that its type or declaration says should no longer be used.",
    check: (analysis) =>
        analysis.deprecations.map(({ name, description = "", range }) => {
            const why = description.replace(/\.\s*$/, "");
            return {
                reason: `${quoteForMessage(name)} is deprecated${why === "" ? "" : `: ${why}`}`,
                range,
                related: [],
                isDeprecated: true,
            };
        }),
};
