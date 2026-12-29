// The rules for what is valid, but probably not what somebody meant. They only use `Analysis`, so
// that anyone can write one like them.

import type { Node } from "bconfjs/tooling";
import { describeKinds } from "./problems.ts";
import { quote, rangeOf } from "./syntax.ts";
import type {
    Analysis,
    Kind,
    LintCode,
    LintOptions,
    LintRule,
    Location,
    Occurrence,
    Problem,
    Range,
    RelatedPlace,
    SyntaxNode,
    Value,
} from "./types.ts";

/** Checks a file with every rule that is not off. */
export function lint(analysis: Analysis, options: LintOptions = {}): Problem[] {
    return Object.entries(LINT_RULES).flatMap(([name, rule]) => {
        const code = name as LintCode;
        const severity = options[code] ?? rule.severity;
        return severity === "off"
            ? []
            : rule.check(analysis).map(({ reason, range, related }) => ({
                  severity,
                  code,
                  reason,
                  range,
                  related,
              }));
    });
}

export const LINT_RULES: Readonly<Record<LintCode, LintRule>> = {
    "lint.deprecated": {
        severity: "hint",
        description:
            "A key, value or function that its type or declaration says should no longer be used.",
        check: (analysis) => analysis.deprecations,
    },

    "lint.unused-variable": {
        severity: "hint",
        description: "A variable that is never read or exported.",
        check(analysis) {
            const { variables, hasUnknownReads } = analysis;
            return variables
                .filter(
                    (variable) =>
                        !variable.isRead &&
                        !variable.isExported &&
                        !variable.isExposed &&
                        // A `ref()` starts at the root.
                        !(hasUnknownReads && variable.path?.length === 1) &&
                        !analysis.isInInvalidText(variable.name),
                )
                .map(({ name, range }) => ({
                    reason: `${quote(name)} is never used`,
                    range,
                    related: [],
                }));
        },
    },

    "lint.type-change": {
        severity: "warning",
        description:
            "A key or variable that is assigned a value of a different type, such as `port = 80` and later `port = { http = 80 }`.",
        check(analysis) {
            if (analysis.hasSyntaxErrors) {
                return [];
            }
            const found = analysis.assignments.filter(
                ({ node: { op, value }, isReached, target }) =>
                    op === "=" &&
                    // A key without a value is often one that is still being written.
                    value !== null &&
                    isReached === "yes" &&
                    target?.role === "write" &&
                    // An array can have items of any type.
                    target.segment.type !== "index" &&
                    target.before.exists === "yes" &&
                    isOtherType(target.before.value, target.entry.value),
            );
            return found.flatMap(({ node, target }) => {
                const { before, entry, definition } = target as Occurrence;
                // What is made from the value before it is different on purpose.
                const isConverted = analysis
                    .occurrencesIn(rangeOf(node.value as Node))
                    .some((read) => read.role === "read" && isSame(read.definition, definition));
                if (isConverted) {
                    return [];
                }
                const range = rangeOf(node.path);
                const name = quote(analysis.source.slice(range.from, range.to));
                const [from, to] = [before.value, entry.value].map((value) =>
                    describeKinds(kindsOf(value)),
                );
                return {
                    reason: `${name} was ${from}, and this replaces it with ${to}. Use another name if both are needed`,
                    range,
                    related: firstSet(analysis, definition),
                };
            });
        },
    },

    "lint.variables-only": {
        severity: "info",
        description:
            "A block that has variables but no keys, so that its value is an empty block. Variables that are read from outside of it, as in `$ports.$http`, are fine.",
        check(analysis) {
            if (analysis.hasSyntaxErrors || analysis.hasUnknownReads) {
                return [];
            }
            const found = analysis.blocks.filter(
                ({ node: { body }, isReached, isExposed, value }) =>
                    isReached === "yes" &&
                    !isExposed &&
                    body.length > 0 &&
                    body.every(
                        (statement) =>
                            statement.type === "keyValue" &&
                            statement.path.segments[0]?.type === "variableKey",
                    ) &&
                    // Later statements can add keys to it.
                    value.isComplete &&
                    value.keys().length === 0,
            );
            if (found.length === 0) {
                return [];
            }

            /** By where a variable is declared, from the first place that reads it to the last. */
            const reads = new Map<number, Range>();
            for (const { role, range, variable } of analysis.occurrences) {
                if (variable?.file === analysis.file && (role === "read" || role === "export")) {
                    const known = reads.get(variable.range.from);
                    reads.set(variable.range.from, {
                        from: known?.from ?? range.from,
                        to: range.to,
                    });
                }
            }
            return found.flatMap(({ node }) => {
                const { from, to } = rangeOf(node);
                const isReadOutside = node.body.some(({ start }) => {
                    const read = reads.get(start);
                    return read !== undefined && (read.from < from || read.to > to);
                });
                if (isReadOutside) {
                    return [];
                }
                const [line = ""] = analysis.source.slice(from, to).split(/\r?\n/, 1);
                return {
                    reason: "This block only has variables, so its value is an empty block",
                    range: { from, to: from + line.length },
                    related: [],
                };
            });
        },
    },

    "lint.unused-default": {
        severity: "hint",
        description:
            "A `?=` that never does anything, because its key is always set before it, such as `port = 80` and later `port ?= 8080`. A default for a key that comes from an import or a spread is fine.",
        check(analysis) {
            if (analysis.hasSyntaxErrors) {
                return [];
            }
            return analysis.assignments
                .filter(
                    ({ isReached, isSkipped, target }) =>
                        isSkipped === "yes" &&
                        isReached === "yes" &&
                        target !== undefined &&
                        isSetInPlace(analysis, target),
                )
                .map(({ node, target }) => {
                    const { from, to } = rangeOf(node.path);
                    const name = quote(analysis.source.slice(from, to));
                    return {
                        reason: `${name} is always set already, so this default is never used`,
                        range: rangeOf(node),
                        related: firstSet(analysis, target?.definition),
                    };
                });
        },
    },
};

/**
 * Whether the key was first set by a statement with the same path. Otherwise it was copied from
 * somewhere else, or a condition decided that it is there, and a default for it can be useful.
 */
function isSetInPlace(analysis: Analysis, { range, definition }: Occurrence): boolean {
    if (definition?.file !== analysis.file) {
        return false;
    }
    const before = analysis.nodesAt(definition.range.from);
    const now = analysis.nodesAt(range.from);
    const shared = before.findIndex((node, index) => node !== now[index]);
    const path = writtenPath(analysis, before.slice(shared), definition.range.from);
    return path !== undefined && path === writtenPath(analysis, now.slice(shared), range.from);
}

/**
 * @param nodes The ones around a name, from the outside in
 * @param offset Where the name starts
 * @returns The path that they give it, or `undefined` if that is not only up to names
 */
function writtenPath(
    { source }: Analysis,
    nodes: readonly SyntaxNode[],
    offset: number,
): string | undefined {
    const names: string[] = [];
    for (const node of nodes) {
        if (node.type === "keyValue") {
            const { segments } = node.path;
            const { end } = segments.findLast(({ start }) => start <= offset) ?? node.path;
            names.push(source.slice(node.path.start, end));
        } else if (["resolver", "array", "modifier", "directive"].includes(node.type)) {
            return undefined;
        }
    }
    const path = names.join(".");
    return path.includes("${") ? undefined : path;
}

function isSame(left: Location | undefined, right: Location | undefined): boolean {
    return left !== undefined && left.file === right?.file && left.range.from === right.range.from;
}

/** @returns Where a key is set first, if that is in the same file */
function firstSet({ file }: Analysis, definition: Location | undefined): RelatedPlace[] {
    return definition?.file === file
        ? [{ reason: "It is set here first", range: definition.range }]
        : [];
}

function kindsOf(value: Value): readonly Kind[] {
    return value.kind === "unknown" ? value.kinds : [value.kind];
}

/** Whether both are certainly of a different type, and neither of them only stands for no value. */
function isOtherType(before: Value, after: Value): boolean {
    const values = [before, after];
    const isPlaceholder = values.some((value) =>
        value.kind === "boolean"
            ? !value.value
            : kindsOf(value).some(
                  (kind) => kind === "null" || (kind === "boolean" && value.kind === "unknown"),
              ),
    );
    const hasContainer = values.some((value) =>
        kindsOf(value).every((kind) => kind === "block" || kind === "array"),
    );
    // Applications often read a number from a string such as the one of `env()`.
    const isUnclear = !hasContainer && values.some(({ kind }) => kind === "unknown");
    if (isPlaceholder || isUnclear) {
        return false;
    }
    const [left, right] = values.map((value) =>
        kindsOf(value).map((kind) => (kind === "float" ? "int" : kind)),
    ) as [Kind[], Kind[]];
    return !left.some((kind) => right.includes(kind));
}
