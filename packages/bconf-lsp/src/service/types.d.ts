import type { ErrorCode, Severity } from "bconfjs/tooling";

/** UTF-16 code unit offsets into the source. `to` is just past the last character. */
export type Range = { from: number; to: number };

/** Something wrong in a document. */
export type Problem = {
    severity: Severity;
    code: ErrorCode;
    /** Describes the problem, without saying where it is. */
    reason: string;
    /** Empty if there is no text to point at, such as at the end of the source. */
    range: Range;
    related: RelatedPlace[];
};

/** Another place that helps to understand a problem, such as the bracket that is never closed. */
export type RelatedPlace = { reason: string; range: Range };
