import type { Analysis, Problem } from "@bconf/language-service";

/** What a rule reports, without what the options decide. */
export type Finding = Pick<Problem, "reason" | "advice" | "range" | "related"> & {
    /** Set if the marked text does nothing, so that the document means the same without it. */
    isUnnecessary?: true;
    /** Set if the marked text is for something that should no longer be used. */
    isDeprecated?: true;
    /**
     * What would solve it, with the most likely one first. It is only called for the problems that
     * get fixes, which not all do in a document with very many.
     */
    fixes?: () => NonNullable<Problem["fixes"]>;
};

export type LintRule = {
    /** What its problems are reported as by default. */
    severity: Problem["severity"];
    /** What it reports, in a sentence or two of Markdown. The documentation shows it as well. */
    description: string;
    /**
     * It goes through all of a document each time that somebody types, so it looks at what is cheap
     * first.
     */
    check(analysis: Analysis): readonly Finding[];
};
