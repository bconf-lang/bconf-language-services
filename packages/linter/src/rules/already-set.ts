import type { KeyValueNode, Node } from "bconfjs/tooling";
import type {
    Analysis,
    Assignment,
    Fix,
    Location,
    Occurrence,
    RelatedPlace,
    SyntaxNode,
    Value,
} from "@bconf/language-service";
import { createRemovalFix, quoteForMessage, rangeOf } from "@bconf/language-service/utils";
import { hasEffects, isContainer, isDisjoint, kindsOf } from "../helpers.ts";
import type { Finding, LintRule } from "../types.ts";

export const alreadySet: LintRule = {
    severity: "warning",
    description:
        "A key or variable that is set again for nothing or for another type: a `?=` after `port = 80`, a `port = 81` before anything uses the first value, a `port = { http = 80 }`, or a `$port = $port`.",
    check(analysis) {
        if (analysis.hasSyntaxErrors) {
            return [];
        }
        const replacements = findReplacements(analysis);
        return [
            ...findUnusedDefaults(analysis),
            ...findOverwritten(analysis, replacements),
            ...findSelfAssignments(analysis, replacements),
        ];
    },
};

/** Finds the `?=` that never do anything, because their key is always set before them. */
function findUnusedDefaults(analysis: Analysis): Finding[] {
    return analysis.assignments
        .filter(
            ({ isReached, isSkipped, target }) =>
                isSkipped === "yes" &&
                isReached === "yes" &&
                target !== undefined &&
                target.segment.type !== "index" &&
                isSetInPlace(analysis, target),
        )
        .map(({ node, target }) => ({
            reason: `${quotePath(analysis, node)} is already set`,
            range: rangeOf(node),
            related: firstSet(analysis, target?.definition),
            isUnnecessary: true,
            fixes: () => [
                createRemovalFix("Remove this default", analysis.source, [rangeOf(node)]),
            ],
        }));
}

type Replacement = Assignment & { target: Occurrence };

/** Finds the assignments that certainly replace a value, unless a schema says what is wrong. */
function findReplacements(analysis: Analysis): readonly Replacement[] {
    const found = analysis.assignments.filter((assignment): assignment is Replacement => {
        const { node, isReached, target } = assignment;
        return (
            node.op === "=" &&
            // A key without a value is often one that is still being written.
            node.value !== null &&
            isReached === "yes" &&
            target?.role === "write" &&
            // An array can have items of any type.
            target.segment.type !== "index"
        );
    });
    const mismatches =
        found.length === 0
            ? []
            : analysis.problems.filter(({ code }) => code === "eval.schema-mismatch");
    return mismatches.length === 0
        ? found
        : found.filter(({ node }) => {
              const { from, to } = rangeOf(node);
              return !mismatches.some(({ range }) => range.from >= from && range.from < to);
          });
}

/**
 * Finds the `=` for a key that the block has set already, if nothing uses the value that it had, or
 * the new one is of another type.
 */
function findOverwritten(analysis: Analysis, found: readonly Replacement[]): Finding[] {
    if (found.length === 0) {
        return [];
    }
    const replacements = new Map(found.map((replacement) => [replacement.node, replacement]));
    const { occurrences, assignments, hasUnknownReads } = analysis;
    const customCalls = analysis.calls.filter(({ isBuiltin }) => !isBuiltin);
    const findings: Finding[] = [];
    /** The statements that set each key last, and where each one is used last. */
    const lastSet = new Map<string, KeyValueNode>();
    const lastUsed = new Map<string, number>();

    let next = 0;
    for (const { node, target, isSkipped } of assignments) {
        const { to } = rangeOf(node);
        for (; next < occurrences.length; next += 1) {
            const occurrence = occurrences[next] as Occurrence;
            if (occurrence.range.from >= to) {
                break;
            }
            if (occurrence.role === "read" || occurrence.role === "export") {
                lastUsed.set(idOf(occurrence), occurrence.range.from);
            }
        }
        if (target?.definition === undefined || isSkipped === "yes") {
            continue;
        }
        const id = idOf(target);
        const previous = lastSet.get(id);
        lastSet.set(id, node);
        const replacement = replacements.get(node);
        if (replacement === undefined) {
            continue;
        }

        const first =
            previous !== undefined && isSameTarget(analysis, previous, node) ? previous : undefined;
        // Unknown reads can read any value before it is replaced.
        let isUnused = first !== undefined && !hasUnknownReads;
        if (isUnused) {
            const { to: start } = rangeOf(first as KeyValueNode);
            isUnused = !(
                customCalls.some((call) => call.node.start >= start && call.node.start < to) ||
                analysis
                    .occurrencesIn(rangeOf(node.path))
                    .some((part) => (lastUsed.get(idOf(part)) ?? -1) >= start)
            );
        }
        const isOther =
            isTypeChange(analysis, replacement) &&
            (first !== undefined || isSetInPlace(analysis, target));
        if (!isUnused && !isOther) {
            continue;
        }
        findings.push({
            reason: `${quotePath(analysis, node)} is already set`,
            range: rangeOf(node.path),
            related:
                isUnused && first !== undefined
                    ? [{ reason: "It is set here first", range: rangeOf(first.path) }]
                    : firstSet(analysis, target.definition),
            ...(isUnused && {
                fixes: (): Fix[] => removeFirst(analysis, first as KeyValueNode, replacement),
            }),
        });
    }
    return findings;
}

/** Whether a replacement has another type, and not one that is made from the value before it. */
function isTypeChange(analysis: Analysis, { node, target }: Replacement): boolean {
    const { before, entry, definition } = target;
    return (
        before.exists === "yes" &&
        isOtherType(before.value, entry.value) &&
        !analysis
            .occurrencesIn(rangeOf(node.value as Node))
            .some((read) => read.role === "read" && isSame(read.definition, definition))
    );
}

/** @returns The fix that removes a statement whose value is replaced before anything uses it */
function removeFirst(
    analysis: Analysis,
    first: KeyValueNode,
    { node, target }: Replacement,
): Fix[] {
    const range = rangeOf(first);
    // Such as `a.b = 1` between two values of `a`, which needs the first one.
    const isWrittenTo = analysis
        .occurrencesIn({ from: range.to, to: node.start })
        .some((part) => idOf(part) === idOf(target));
    return isWrittenTo || hasEffects(analysis, range)
        ? []
        : [createRemovalFix("Remove the first value", analysis.source, [range])];
}

/** Finds the `=` that give a key the value that it has already, such as `$port = $port`. */
function findSelfAssignments(analysis: Analysis, found: readonly Replacement[]): Finding[] {
    const textOf = (node: Node | KeyValueNode["path"]): string => {
        const { from, to } = rangeOf(node);
        return analysis.source.slice(from, to);
    };
    return found
        .filter(({ node }) => {
            const { path, value } = node;
            if (value === null || textOf(path).includes("${")) {
                return false;
            }
            if (value.type === "variable") {
                const [written, read] = [path, value].map(
                    (part) => analysis.occurrencesIn(rangeOf(part))[0]?.variable,
                );
                return textOf(value) === textOf(path) && written !== undefined && written === read;
            }
            const [arg] = value.type === "modifier" && value.name === "ref" ? value.args : [];
            return (
                arg?.type === "string" &&
                textOf(arg).slice(1, -1) === textOf(path) &&
                // A `ref()` starts at the root.
                analysis.nodesAt(node.start)[1] === node
            );
        })
        .map(({ node }) => ({
            reason: `${quotePath(analysis, node)} already has this value`,
            range: rangeOf(node),
            related: [],
            isUnnecessary: true,
            fixes: () => [
                createRemovalFix("Remove this statement", analysis.source, [rangeOf(node)]),
            ],
        }));
}

/** The same for every occurrence of a key or variable. */
function idOf({ definition }: Occurrence): string {
    return definition === undefined ? "" : `${definition.range.from} ${definition.file}`;
}

/** Whether two statements are in the same block and write the same path. */
function isSameTarget(analysis: Analysis, first: KeyValueNode, second: KeyValueNode): boolean {
    const [before, now] = [first, second].map((node) => {
        const nodes = analysis.nodesAt(node.start);
        const { from, to } = rangeOf(node.path);
        return { parent: nodes[nodes.indexOf(node) - 1], path: analysis.source.slice(from, to) };
    });
    return before?.parent === now?.parent && before?.path === now?.path;
}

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
    const hasContainer = values.some((value) => isContainer(kindsOf(value)));
    // Applications often read a number from a string such as the one of `env()`.
    const isUnclear = !hasContainer && values.some(({ kind }) => kind === "unknown");
    return !isPlaceholder && !isUnclear && isDisjoint(before, after);
}

function quotePath({ source }: Analysis, { path }: KeyValueNode): string {
    const { from, to } = rangeOf(path);
    return quoteForMessage(source.slice(from, to));
}
