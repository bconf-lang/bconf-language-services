import type { Node } from "bconfjs/tooling";
import { quoteForMessage, writeKinds } from "@bconf/language-service/utils";
import { firstLine, isContainer, isDisjoint, kindsOf } from "../helpers.ts";
import type { LintRule } from "../types.ts";

export const impossibleCondition: LintRule = {
    severity: "warning",
    description:
        'An `eq()` that is always `false`, because its arguments have different types, as in `eq(env("PORT"), 80)`, or are blocks or arrays.',
    check: (analysis) =>
        analysis.calls.flatMap(({ node, isBuiltin, isReached }) => {
            const { name, args } = node;
            if (name !== "eq" || !isBuiltin || isReached === "no" || args.length !== 2) {
                return [];
            }
            const [left, right] = args.map((arg) => analysis.valueOf(arg as Node));
            if (left === undefined || right === undefined) {
                return [];
            }
            if (left.kind === right.kind && !["unknown", "block", "array"].includes(left.kind)) {
                return [];
            }
            const kinds = [left, right].map(kindsOf);
            // Something that is `null` for now can get another value later.
            if (kinds.some((some) => some.every((kind) => kind === "null"))) {
                return [];
            }
            const reason = kinds.some(isContainer)
                ? "blocks and arrays are never equal"
                : isDisjoint(left, right)
                  ? kinds.map((some) => quoteForMessage(writeKinds(some))).join(" never equals ")
                  : undefined;
            return reason === undefined
                ? []
                : {
                      reason: `This is always ${quoteForMessage("false")}: ${reason}`,
                      range: firstLine(analysis, node),
                      related: [],
                  };
        }),
};
