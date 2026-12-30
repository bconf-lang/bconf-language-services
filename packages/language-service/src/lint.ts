// The rules for what is valid, but probably not what somebody meant. They only use `Analysis`, so
// that anyone can write one like them.

import type { KeyValueNode, Node, ResolverBranchNode, ResolverNode } from "bconfjs/tooling";
import { ignoreFix, removeFix } from "./fixes.ts";
import { writeKinds } from "./problems.ts";
import { MAX_SUGGESTIONS } from "./suggest.ts";
import { quote, rangeOf } from "./syntax.ts";
import type {
    Analysis,
    Assignment,
    Finding,
    Fix,
    IgnoreComment,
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
    UncertainRead,
    Value,
    Variable,
} from "./types.ts";

/** Checks a file with every rule that is not off, except where a comment says to ignore it. */
export function lint(analysis: Analysis, options: LintOptions = {}): Problem[] {
    const comments = analysis.ignoreComments;
    const ignored = comments.filter(({ isForFile }) => isForFile);
    const active = (Object.keys(LINT_RULES) as LintCode[]).flatMap((code) => {
        const rule = LINT_RULES[code];
        const severity = options[code] ?? options.all ?? rule.severity;
        return severity === "off" || ignored.some((comment) => isFor(comment, code))
            ? []
            : { code, severity, replaces: rule.replaces ?? [], findings: rule.check(analysis) };
    });

    let fixable = MAX_SUGGESTIONS;
    return active.flatMap(({ code, severity, findings }) => {
        if (findings.length === 0) {
            return [];
        }
        const replaced = new Set(
            active
                .filter(({ replaces }) => replaces.includes(code))
                .flatMap((other) => other.findings.map(({ range }) => `${range.from} ${range.to}`)),
        );
        return findings
            .filter(
                ({ range: { from, to } }) =>
                    !replaced.has(`${from} ${to}`) &&
                    !comments.some(
                        (comment) =>
                            comment.target.from <= from &&
                            from <= comment.target.to &&
                            isFor(comment, code),
                    ),
            )
            .map(({ fixes, ...finding }): Problem => {
                const problem: Problem = Object.assign(finding, { severity, code });
                if (fixable === 0) {
                    return problem;
                }
                fixable -= 1;
                const found = typeof fixes === "function" ? fixes() : (fixes ?? []);
                const { from } = problem.range;
                const all = canCommentAbove(analysis, from)
                    ? [...found, ignoreFix(analysis.source, from, code)]
                    : found;
                if (all.length > 0) {
                    problem.fixes = all;
                }
                return problem;
            });
    });
}

/** Whether a comment can be on a line of its own above the line of an offset. */
function canCommentAbove(analysis: Analysis, offset: number): boolean {
    const start = offset === 0 ? 0 : analysis.source.lastIndexOf("\n", offset - 1) + 1;
    // Only a string can be over several lines and have no place for one.
    return !analysis.nodesAt(start).some((node) => node.type === "string" && node.start < start);
}

const NEVER_USED = "This branch is never used";

export const LINT_RULES: Readonly<Record<LintCode, LintRule>> = {
    "lint.deprecated": {
        severity: "warning",
        description:
            "A key, value or function that its type or declaration says should no longer be used.",
        check: (analysis) => analysis.deprecations,
    },

    "lint.already-set": {
        severity: "warning",
        description:
            "A key or variable that is set again for nothing or for another type: a `?=` after `port = 80`, a `port = 81` before anything uses the first value, or a `port = { http = 80 }`.",
        replaces: ["lint.changed-export"],
        check: (analysis) =>
            analysis.hasSyntaxErrors
                ? []
                : [...findUnusedDefaults(analysis), ...findOverwritten(analysis)],
    },

    "lint.shadowed-variable": {
        severity: "warning",
        description:
            "A variable that is set in a block but never used there, while there is one with the same name outside of the block. That one does not change, as in `$debug = false` and `server = { $debug = true }`.",
        replaces: ["lint.unused-variable"],
        check: (analysis) =>
            findShadowing(analysis).map(({ variable: { name, range }, outer }) => ({
                reason: `This ${quote(name)} is a new variable, and the outer one does not change`,
                range,
                related: [
                    {
                        reason: "The one outside of the block",
                        range: outer.range,
                        ...(outer.file === analysis.file ? {} : { file: outer.file }),
                    },
                ],
            })),
    },

    "lint.changed-export": {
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
                          reason: `${quote(first?.variable?.name)} is already exported without this change`,
                          range: rangeOf(node.path),
                          related: [{ reason: "It is exported here", range }],
                      };
            });
        },
    },

    "lint.unused-variable": {
        severity: "warning",
        description: "A variable that is never read or exported.",
        check: (analysis) =>
            findUnused(analysis).map((variable) => ({
                reason: `${quote(variable.name)} is never used`,
                range: variable.range,
                related: [],
                isUnnecessary: true,
                fixes: () => removeVariable(analysis, variable),
            })),
    },

    "lint.no-fallback": {
        severity: "warning",
        description:
            "A resolver in which every branch has a condition, so that it fails if none of them is met.",
        check(analysis) {
            if (analysis.hasSyntaxErrors) {
                return [];
            }
            const seen = new Set<ResolverNode>();
            return analysis.resolvers.flatMap(({ node, isReached }) => {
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
                const values = branches.map(({ condition }) => analysis.valueOf(condition as Node));
                const isAlwaysMet = values.some(
                    (value) => value?.kind === "boolean" && value.value,
                );
                // One that certainly fails is an error already.
                const isNeverMet =
                    values.every((value) => value?.kind === "boolean" && !value.value) ||
                    analysis.documentProblems.some(
                        ({ code, range }) =>
                            code === "eval.resolver-no-match" && range.from === node.start,
                    );
                return isAlwaysMet || isNeverMet
                    ? []
                    : {
                          reason: "No branch is used if every condition is false",
                          range: firstLine(analysis, node),
                          related: [],
                          fixes: () => addFallback(analysis, node, last),
                      };
            });
        },
    },

    "lint.variables-only": {
        severity: "warning",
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
            // Those were probably meant to change something outside of the block.
            const shadowing = new Set(
                findShadowing(analysis).map(({ variable }) => variable.range.from),
            );
            return found.flatMap(({ node }) => {
                const { from, to } = rangeOf(node);
                const isExplained = node.body.some(({ start }) => {
                    const read = reads.get(start);
                    return (
                        shadowing.has(start) ||
                        (read !== undefined && (read.from < from || read.to > to))
                    );
                });
                return isExplained
                    ? []
                    : {
                          reason: "This block has no keys",
                          range: firstLine(analysis, node),
                          related: [],
                      };
            });
        },
    },

    "lint.variable-in-text": {
        severity: "warning",
        description:
            'A string that has the name of a variable, but not its value, such as `"Hello $name"` instead of `"Hello ${$name}"`, or `${$name}` in single quotes.',
        check(analysis) {
            if (analysis.hasSyntaxErrors) {
                return [];
            }
            const { source, tokens } = analysis;
            const found: { from: number; start: string; name: string }[] = [];
            // Most of the document is tokens, and this is much faster than `filter()`.
            for (const { type, literal, offset } of tokens) {
                if (type !== "Text" || !literal.includes("$")) {
                    continue;
                }
                for (const match of literal.matchAll(/(\$\{\s*)?(\$[\p{L}\p{N}_-]+)/gu)) {
                    const from = offset + match.index;
                    const isEscaped = /[$\\]$|\\\$\{\s*$/.test(source.slice(from - 10, from));
                    if (!isEscaped) {
                        found.push({ from, start: match[1] ?? "", name: match[2] as string });
                    }
                }
            }
            if (found.length === 0) {
                return [];
            }
            const customCalls = new Set<SyntaxNode>(
                analysis.calls.filter(({ isBuiltin }) => !isBuiltin).map(({ node }) => node),
            );
            return found.flatMap(({ from, start, name }) => {
                const nameStart = from + start.length;
                if (analysis.variableAt(name, from) === undefined) {
                    return [];
                }
                const nodes = analysis.nodesAt(nameStart);
                const string = nodes.findLast(({ type }) => type === "string");
                const isRaw = string?.type === "string" && string.isRaw;
                const isOnlyText = nodes.some(
                    (node) =>
                        // `"$name" = 1` is a key like any other.
                        node.type === "keyPath" ||
                        customCalls.has(node) ||
                        (node.type === "modifier" && ["ref", "defined"].includes(node.name)) ||
                        (node.type === "directive" &&
                            ["@type", "@schema", "@declare"].includes(node.name)),
                );
                // `'$name'` says itself that it is text.
                if (isOnlyText || isRaw !== start.length > 0) {
                    return [];
                }
                const range = { from, to: nameStart + name.length };
                return {
                    reason: `${quote(name)} is text here, not the variable`,
                    range,
                    related: [],
                    fixes: (): Fix[] => {
                        if (string?.type !== "string") {
                            return [];
                        }
                        if (isRaw) {
                            return useDoubleQuotes(analysis, string);
                        }
                        if (!canEmbed(analysis, name, from)) {
                            return [];
                        }
                        const text = `\${${name}}`;
                        return [{ title: `Change to ${text}`, edits: [{ range, text }] }];
                    },
                };
            });
        },
    },

    "lint.impossible-condition": {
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
                if (
                    left.kind === right.kind &&
                    !["unknown", "block", "array"].includes(left.kind)
                ) {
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
                      ? kinds.map((some) => quote(writeKinds(some))).join(" never equals ")
                      : undefined;
                return reason === undefined
                    ? []
                    : {
                          reason: `This is always ${quote("false")}: ${reason}`,
                          range: firstLine(analysis, node),
                          related: [],
                      };
            }),
    },

    "lint.possibly-missing": {
        severity: "warning",
        description:
            "A key, variable or item that is read, but does not exist in every case, such as `$config.tls` if only one branch of `$config` has `tls`. The document fails if it does not exist.",
        check: (analysis) =>
            analysis.uncertainReads.map((read) => ({
                reason: describeUncertain(read),
                range: read.range,
                related: read.branches.map(({ file, range }): RelatedPlace => ({
                    reason:
                        read.kinds.length === 0 ? "It does not exist here" : "It has no keys here",
                    range,
                    ...(file !== analysis.file && { file }),
                })),
            })),
    },

    "lint.unreachable-branch": {
        severity: "warning",
        description:
            "A branch that is never used, because one before it has no condition, or has the same one.",
        check: (analysis) =>
            analysis.resolvers.flatMap(({ node: { branches, start }, isReached }) => {
                const { documentProblems } = analysis;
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
                const isBroken = documentProblems.some(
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
                        related: [
                            { reason: "This branch has no condition", range: rangeOf(before) },
                        ],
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
    },

    "lint.no-effect": {
        severity: "warning",
        description:
            "A statement that does nothing, such as `$port = $port` in the block that has `$port`, or `...{}`.",
        check(analysis) {
            const { source, hasSyntaxErrors } = analysis;
            if (hasSyntaxErrors) {
                return [];
            }
            const textOf = (node: Node | KeyValueNode["path"]): string => {
                const { from, to } = rangeOf(node);
                return source.slice(from, to);
            };
            const same = findReplacements(analysis).filter(({ node }) => {
                const { path, value } = node;
                if (value === null || textOf(path).includes("${")) {
                    return false;
                }
                if (value.type === "variable") {
                    const [written, read] = [path, value].map(
                        (part) => analysis.occurrencesIn(rangeOf(part))[0]?.variable,
                    );
                    return (
                        textOf(value) === textOf(path) && written !== undefined && written === read
                    );
                }
                const [arg] = value.type === "modifier" && value.name === "ref" ? value.args : [];
                return (
                    arg?.type === "string" &&
                    textOf(arg).slice(1, -1) === textOf(path) &&
                    // A `ref()` starts at the root.
                    analysis.nodesAt(node.start)[1] === node
                );
            });
            const spreads = analysis.blocks.filter(
                ({ node: { body, start }, path, isReached }) =>
                    body.length === 0 &&
                    path === undefined &&
                    isReached === "yes" &&
                    source.startsWith("...", start - 3) &&
                    // An array cannot have the keys of a block.
                    analysis.nodesAt(start).at(-3)?.type !== "array",
            );
            const remove = (range: Range): Fix[] => [
                removeFix("Remove this statement", source, [range]),
            ];
            return [
                ...same.map(({ node }) => ({
                    reason: `${quotePath(analysis, node)} already has this value`,
                    range: rangeOf(node),
                    related: [],
                    isUnnecessary: true as const,
                    fixes: () => remove(rangeOf(node)),
                })),
                ...spreads.map(({ node }) => {
                    const range = { from: node.start - 3, to: rangeOf(node).to };
                    return {
                        reason: "This spreads an empty block",
                        range,
                        related: [],
                        isUnnecessary: true as const,
                        fixes: (): Fix[] => {
                            // Only one that is a statement can be left out.
                            const parent = analysis.nodesAt(node.start).at(-3)?.type;
                            return parent === "doc" || parent === "block" ? remove(range) : [];
                        },
                    };
                }),
            ];
        },
    },
};

// --- Comments

/**
 * Finds the comments that turn off rules. One that has its line for itself is for the next line
 * with something else on it.
 */
export function findIgnoreComments({
    source,
    tokens,
}: Pick<Analysis, "source" | "tokens">): IgnoreComment[] {
    if (!source.includes("bconf-ignore")) {
        return [];
    }
    const comments: IgnoreComment[] = [];
    /** The last line that a comment was for, which several comments before it can share. */
    let line = { from: 0, to: 0 };
    for (const [index, { type, literal, offset }] of tokens.entries()) {
        const [text, isForFile, rest = ""] =
            (type === "Comment" && /^\/\/\s*bconf-ignore(-file)?(?![^\s:])(.*)$/.exec(literal)) ||
            [];
        if (text === undefined) {
            continue;
        }
        // What follows the names says why.
        const words = rest.split(/[\s,:]+/).filter((word) => word !== "");
        const end = words.findIndex((word) => !/^[a-z][\w-]*(\.[\w-]+)+$/i.test(word));

        if (isForFile === undefined && line.from <= offset) {
            let first = index;
            while (first > 0 && tokens[first - 1]?.type !== "Newline") {
                first -= 1;
            }
            if (first === index) {
                while (["Newline", "Comment"].includes(tokens[first]?.type ?? "")) {
                    first += 1;
                }
            }
            // A string over several lines is one line of tokens.
            let last = first;
            while (last < tokens.length && tokens[last]?.type !== "Newline") {
                last += 1;
            }
            line = {
                from: tokens[first]?.offset ?? source.length,
                to: tokens[last]?.offset ?? source.length,
            };
        }
        comments.push({
            range: { from: offset, to: offset + literal.length },
            rules: end === -1 ? words : words.slice(0, end),
            target: isForFile === undefined ? line : { from: 0, to: source.length },
            isForFile: isForFile !== undefined,
        });
    }
    return comments;
}

function isFor({ rules }: IgnoreComment, code: LintCode): boolean {
    return rules.length === 0 || rules.includes(code);
}

// --- What several rules look for

function findUnused(analysis: Analysis): Variable[] {
    const { file, variables, hasUnknownReads } = analysis;
    /** The ones that something wanted to use, where it could not. */
    const wanted = new Set(
        analysis.documentProblems.flatMap(({ code, related }) =>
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

/** Finds the variables that are never used, and have the name of one outside of their block. */
function findShadowing(analysis: Analysis): { variable: Variable; outer: Variable }[] {
    if (analysis.hasSyntaxErrors) {
        return [];
    }
    return findUnused(analysis).flatMap((variable) => {
        // It does not exist yet where it is declared.
        const outer = analysis.variableAt(variable.name, variable.range.from);
        return outer?.exists === "yes" ? { variable, outer: outer.variable } : [];
    });
}

type Replacement = Assignment & { target: Occurrence };

/** Several rules need them, and finding them is most of the work for a file without problems. */
const replacementsIn = new WeakMap<Analysis, readonly Replacement[]>();

/** Finds the assignments that certainly replace a value, unless a schema says what is wrong. */
function findReplacements(analysis: Analysis): readonly Replacement[] {
    const known = replacementsIn.get(analysis);
    if (known !== undefined) {
        return known;
    }
    if (analysis.hasSyntaxErrors) {
        return [];
    }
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
            : analysis.documentProblems.filter(({ code }) => code === "eval.schema-mismatch");
    const replacements =
        mismatches.length === 0
            ? found
            : found.filter(({ node }) => {
                  const { from, to } = rangeOf(node);
                  return !mismatches.some(({ range }) => range.from >= from && range.from < to);
              });
    replacementsIn.set(analysis, replacements);
    return replacements;
}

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
            fixes: () => [removeFix("Remove this default", analysis.source, [rangeOf(node)])],
        }));
}

/**
 * Finds the `=` for a key that the block has set already, if nothing uses the value that it had, or
 * the new one is of another type.
 */
function findOverwritten(analysis: Analysis): Finding[] {
    const replacements = new Map(
        findReplacements(analysis).map((replacement) => [replacement.node, replacement]),
    );
    if (replacements.size === 0) {
        return [];
    }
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
        : [removeFix("Remove the first value", analysis.source, [range])];
}

/** Whether something in a range does more than make a value. */
function hasEffects({ calls }: Analysis, { from, to }: Range): boolean {
    return calls.some(
        ({ node, isBuiltin }) =>
            node.start >= from &&
            node.start < to &&
            (!isBuiltin || ["@import", "@export", "@declare"].includes(node.name)),
    );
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
        : [removeFix(`Remove ${variable.name}`, analysis.source, ranges)];
}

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

/** Whether a variable can be a part of a string, which a block or an array cannot. */
function canEmbed(analysis: Analysis, name: string, offset: number): boolean {
    const found = analysis.variableAt(name, offset);
    return found?.exists === "yes" && !isContainer(kindsOf(found.value));
}

/** @returns The fix that lets a string in single quotes insert the variables that it names */
function useDoubleQuotes(analysis: Analysis, string: { start: number; end?: number }): Fix[] {
    const { from, to } = rangeOf(string);
    const { source } = analysis;
    const width = source.startsWith("'''", from) ? 3 : 1;
    const content = source.slice(from + width, to - width);
    const isClosed = source.slice(to - width, to) === "'".repeat(width);
    // Double quotes read more than single ones.
    const isUnchanged =
        isClosed &&
        !/["\\]/.test(content) &&
        content
            .split("${")
            .slice(1)
            .every((part) => {
                const [, name] = /^\s*(\$[\p{L}\p{N}_-]+)\s*\}/u.exec(part) ?? [];
                return name !== undefined && canEmbed(analysis, name, from);
            });
    if (!isUnchanged) {
        return [];
    }
    const edits = [from, to - width].map((at) => ({
        range: { from: at, to: at + width },
        text: '"'.repeat(width),
    }));
    return [{ title: "Use double quotes", edits }];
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
    const hasContainer = values.some((value) => isContainer(kindsOf(value)));
    // Applications often read a number from a string such as the one of `env()`.
    const isUnclear = !hasContainer && values.some(({ kind }) => kind === "unknown");
    return !isPlaceholder && !isUnclear && isDisjoint(before, after);
}

function isContainer(kinds: readonly Kind[]): boolean {
    return kinds.every((kind) => kind === "block" || kind === "array");
}

/** Whether they cannot have the same type. Both kinds of numbers count as one. */
function isDisjoint(left: Value, right: Value): boolean {
    const [first, second] = [left, right].map((value) =>
        kindsOf(value).map((kind) => (kind === "float" ? "int" : kind)),
    ) as [Kind[], Kind[]];
    return !first.some((kind) => second.includes(kind));
}

function quotePath({ source }: Analysis, { path }: KeyValueNode): string {
    const { from, to } = rangeOf(path);
    return quote(source.slice(from, to));
}

/** The part of a node to mark, because one with many lines would hide everything else in it. */
function firstLine({ source }: Analysis, node: Node): Range {
    const { from, to } = rangeOf(node);
    const [line = ""] = source.slice(from, to).split(/\r?\n/, 1);
    return { from, to: from + line.length };
}

function describeUncertain({ segment, owner, kinds, condition }: UncertainRead): string {
    const name =
        segment.type === "index"
            ? `Item ${quote(segment.index)}`
            : `${segment.type === "key" ? "Key" : "Variable"} ${quote(segment.name)}`;
    const value = owner === undefined ? "The value" : quote(owner);
    const when =
        condition && `if ${quote(condition.text)} is ${condition.isMet ? "true" : "false"}`;
    if (kinds.length === 0) {
        return when === undefined ? `${name} may not exist` : `${name} does not exist ${when}`;
    }
    const found = quote(writeKinds(kinds));
    return when === undefined ? `${value} may be ${found}` : `${value} is ${found} ${when}`;
}
