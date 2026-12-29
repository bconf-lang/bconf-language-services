import type { Problem } from "./types.d.ts";

export type * from "./types.d.ts";

/** Finds every syntax error in a document, in source order. */
export declare function findSyntaxProblems(source: string): Problem[];
