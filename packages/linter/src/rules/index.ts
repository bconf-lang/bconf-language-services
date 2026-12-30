import type { LintRule } from "../types.ts";
import { alreadySet } from "./already-set.ts";
import { changedExport } from "./changed-export.ts";
import { deprecated } from "./deprecated.ts";
import { impossibleCondition } from "./impossible-condition.ts";
import { noFallback } from "./no-fallback.ts";
import { possiblyMissing } from "./possibly-missing.ts";
import { unknownFunction } from "./unknown-function.ts";
import { unreachableBranch } from "./unreachable-branch.ts";
import { unusedVariable } from "./unused-variable.ts";
import { variableInText } from "./variable-in-text.ts";

/** Every rule by its code. Adding one here is enough for the options and the documentation. */
export const LINT_RULES = {
    "lint.already-set": alreadySet,
    "lint.changed-export": changedExport,
    "lint.deprecated": deprecated,
    "lint.impossible-condition": impossibleCondition,
    "lint.no-fallback": noFallback,
    "lint.possibly-missing": possiblyMissing,
    "lint.unknown-function": unknownFunction,
    "lint.unreachable-branch": unreachableBranch,
    "lint.unused-variable": unusedVariable,
    "lint.variable-in-text": variableInText,
} satisfies Readonly<Record<`lint.${string}`, LintRule>>;

export type LintCode = keyof typeof LINT_RULES;
