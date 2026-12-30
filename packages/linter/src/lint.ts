import type { Analysis, Problem } from "@bconf/language-service";
import { canCommentAbove, findIgnoreComments, ignoreFix, type IgnoreComment } from "./ignore.ts";
import { LINT_RULES, type LintCode } from "./rules/index.ts";
import type { Finding, LintRule } from "./types.ts";

/** What the problems of a rule can be reported as. A rule that is `off` does not run. */
export const LINT_LEVELS = ["off", "hint", "info", "warning", "error"] as const;

export type LintLevel = (typeof LINT_LEVELS)[number];

/**
 * What the problems of a rule are reported as, for each rule that should not have its default.
 * `all` is for the rules that are not listed.
 */
export type LintOptions = Partial<Record<LintCode | "all", LintLevel>>;

export type LintProblem = Omit<Finding, "fixes"> &
    Pick<Problem, "severity" | "fixes"> & { code: LintCode };

/** How many problems of a file get fixes. */
const MAX_WITH_FIXES = 100;

/**
 * Checks a file with every rule that is not off, except where a comment says to ignore it. The
 * problems are in source order, and are not in `analysis.problems`.
 */
export function lint(analysis: Analysis, options: LintOptions = {}): LintProblem[] {
    const comments = findIgnoreComments(analysis);
    const isIgnored = (code: LintCode, matches: (comment: IgnoreComment) => boolean): boolean =>
        comments.some(
            (comment) =>
                (comment.rules.length === 0 || comment.rules.includes(code)) && matches(comment),
        );

    const found = (Object.entries(LINT_RULES) as [LintCode, LintRule][]).flatMap(([code, rule]) => {
        const severity = options[code] ?? options.all ?? rule.severity;
        return severity === "off" || isIgnored(code, ({ isForFile }) => isForFile)
            ? []
            : rule
                  .check(analysis)
                  .filter(
                      ({ range: { from } }) =>
                          !isIgnored(
                              code,
                              ({ target }) => target.from <= from && from <= target.to,
                          ),
                  )
                  .map((finding) => ({ code, severity, finding }));
    });

    return found
        .toSorted((left, right) => left.finding.range.from - right.finding.range.from)
        .map(({ code, severity, finding: { fixes, ...finding } }, index): LintProblem => {
            const problem: LintProblem = Object.assign(finding, { severity, code });
            if (index < MAX_WITH_FIXES) {
                const { from } = problem.range;
                const all = fixes?.() ?? [];
                if (canCommentAbove(analysis, from)) {
                    all.push(ignoreFix(analysis.source, from, code));
                }
                if (all.length > 0) {
                    problem.fixes = all;
                }
            }
            return problem;
        });
}

/** Reads options from settings, and leaves out what is neither a rule nor `all`, or not a level. */
export function readLintOptions(value: unknown): LintOptions {
    return Object.fromEntries(
        Object.entries(value ?? {}).filter(
            ([code, level]) =>
                (code === "all" || Object.hasOwn(LINT_RULES, code)) &&
                (LINT_LEVELS as readonly unknown[]).includes(level),
        ),
    );
}
