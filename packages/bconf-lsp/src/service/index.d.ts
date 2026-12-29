import type {
    Analysis,
    FileHost,
    Problem,
    Segment,
    Signature,
    TracedStatement,
    TraceStep,
} from "./types.d.ts";

export type * from "./types.d.ts";

/**
 * The files that belong together. It holds the ones that are open, and reads what they import from
 * its host. An analysis is kept until something that it depends on changes.
 *
 * The methods that change something return the files that have to be analyzed again, which are the
 * file itself and everything that imports it.
 */
export declare class Workspace {
    constructor(host: FileHost);

    /** Holds the text of a file, which is used instead of what the host has. */
    open(file: string, source: string): string[];

    /** Stops holding a file, so that the host has it again. */
    close(file: string): string[];

    /** Has to be called when what the host has for a file changed, or for all files without one. */
    refresh(file?: string): string[];

    /** Every file that imports it, directly or not. Only knows files that were analyzed. */
    importersOf(file: string): string[];

    /** Resolves to `undefined` if the file cannot be loaded. */
    analyze(file: string): Promise<Analysis | undefined>;
}

/**
 * The URL of a file that is imported with a path or URL. It is always written in the same way for
 * the same file, unlike what editors use, which `resolveImport(url, url)` turns into it. Returns
 * `undefined` if `from` has no location, such as a document that was never saved.
 */
export declare function resolveImport(specifier: string, from: string): string | undefined;

/** The parameters and results of the built-in modifiers, by name. */
export declare const BUILTIN_MODIFIERS: ReadonlyMap<string, Signature>;

/** The names of the built-in directives, without the `@`. */
export declare const BUILTIN_DIRECTIVES: readonly string[];

/** Finds every syntax error in a document, in source order. */
export declare function findSyntaxProblems(source: string): Problem[];

/** Writes a path the way it is written in a document, such as `servers[0].$port`. */
export declare function formatPath(path: readonly Segment[]): string;

/**
 * Lists the statements of a trace from where the value was written to where it ended up. Steps next
 * to each other that went through the same statement only have it once, after them.
 */
export declare function listStatements(steps: readonly TraceStep[]): TracedStatement[];

/** How many times a value was changed after it was first set. */
export declare function countChanges(steps: readonly TraceStep[]): number;
