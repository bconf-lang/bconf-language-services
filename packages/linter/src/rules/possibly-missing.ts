import type { RelatedPlace, UncertainRead } from "@bconf/language-service";
import { quoteForMessage, writeKinds } from "@bconf/language-service/utils";
import type { LintRule } from "../types.ts";

export const possiblyMissing: LintRule = {
    severity: "warning",
    description:
        "A key, variable or item that is read, but does not exist in every case, such as `$config.tls` if only one branch of `$config` has `tls`. The document fails if it does not exist.",
    check: (analysis) =>
        analysis.uncertainReads.map((read) => ({
            reason: describeUncertain(read),
            range: read.range,
            related: read.branches.map(({ file, range }): RelatedPlace => ({
                reason: read.kinds.length === 0 ? "It does not exist here" : "It has no keys here",
                range,
                ...(file !== analysis.file && { file }),
            })),
        })),
};

function describeUncertain({ segment, owner, kinds, condition }: UncertainRead): string {
    const name =
        segment.type === "index"
            ? `Item ${quoteForMessage(segment.index)}`
            : `${segment.type === "key" ? "Key" : "Variable"} ${quoteForMessage(segment.name)}`;
    const value = owner === undefined ? "The value" : quoteForMessage(owner);
    const when =
        condition &&
        `if ${quoteForMessage(condition.text)} is ${condition.isMet ? "true" : "false"}`;
    if (kinds.length === 0) {
        return when === undefined ? `${name} may not exist` : `${name} does not exist ${when}`;
    }
    const found = quoteForMessage(writeKinds(kinds));
    return when === undefined ? `${value} may be ${found}` : `${value} is ${found} ${when}`;
}
