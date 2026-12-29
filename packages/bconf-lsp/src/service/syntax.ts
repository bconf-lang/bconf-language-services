import {
    Lexer,
    parseTokens,
    type Diagnostic,
    type DocumentNode,
    type KeyComponent,
    type Token,
} from "bconfjs/tooling";
import type { Problem, Range, Segment } from "./types.ts";

/** A name of a key or variable, wherever it is. */
const NAME = /\$?[^\s"#$'(),./:;<=>?@[\\\]`{|}]+/g;

/** The syntax of one version of a file. */
export class Syntax {
    source: string;
    tokens: readonly Token[];
    document: DocumentNode;
    problems: readonly Problem[];
    /** Offsets just after text that something unexpected follows. */
    #interruptions = new Set<number>();
    #mentions: Map<string, number> | undefined;

    constructor(source: string) {
        const { tokens, diagnostics } = new Lexer(source, { recover: true }).tokenize();
        const parsed = parseTokens(tokens, source, { recover: true, endPositions: true });
        this.source = source;
        this.tokens = tokens;
        this.document = parsed.document;
        this.problems = toProblems([...diagnostics, ...parsed.diagnostics], tokens);
        for (const { code, range } of this.problems) {
            // A bracket that is missing at the end says nothing about the statement before it.
            if (code === "syntax.unclosed") {
                continue;
            }
            let end = range.from;
            while (source[end - 1] === " " || source[end - 1] === "\t") {
                end -= 1;
            }
            this.#interruptions.add(end);
        }
    }

    get hasErrors(): boolean {
        return this.problems.length > 0;
    }

    /** Whether a bracket or string is not closed, so that what follows may belong somewhere else. */
    get isUnclosed(): boolean {
        return this.problems.some(({ code }) => code === "syntax.unclosed");
    }

    /**
     * Whether something that could not be parsed follows directly. The parser leaves it out, so
     * what comes before it may not mean what it seems to.
     */
    isInterrupted({ end = 0 }: { end?: number }): boolean {
        return this.#interruptions.has(end);
    }

    /**
     * @returns How often a name is written in the file, also in text that is not valid, such as a
     *   string that is never closed
     */
    countMentions(name: string): number {
        if (this.#mentions === undefined) {
            this.#mentions = new Map();
            for (const [mention] of this.source.matchAll(NAME)) {
                this.#mentions.set(mention, (this.#mentions.get(mention) ?? 0) + 1);
            }
        }
        return this.#mentions.get(name) ?? 0;
    }
}

/** Finds every syntax error in a document, in source order. */
export function findSyntaxProblems(source: string): Problem[] {
    return [...new Syntax(source).problems];
}

function toProblems(diagnostics: readonly Diagnostic[], tokens: readonly Token[]): Problem[] {
    if (diagnostics.length === 0) {
        return [];
    }
    const byOffset = new Map(tokens.map((token) => [token.offset, token]));

    /** The parser only says where a problem starts, so this ends it with the token there. */
    const rangeAt = (from: number): Range => {
        const token = byOffset.get(from);
        // A range over a line break would also mark the next line.
        const length = token === undefined || token.type === "Newline" ? 0 : token.literal.length;
        return { from, to: from + length };
    };

    return diagnostics
        .map(({ severity, code, reason, loc, related = [] }) => ({
            severity,
            code,
            reason,
            range: rangeAt(loc?.offset ?? 0),
            related: related.map((place) => ({
                reason: place.reason,
                range: rangeAt(place.loc?.offset ?? 0),
            })),
        }))
        .toSorted((left, right) => left.range.from - right.range.from);
}

/**
 * Parses a key path in a string, such as the argument of `ref()`.
 *
 * @param offset Where the path starts in the document
 * @returns `undefined` if it is not a valid key path
 */
export function parseKeyPath(text: string, offset: number): KeyComponent[] | undefined {
    // The parser only reads whole documents, so this makes it a key, and checks that all of it is.
    const { document, problems } = new Syntax(`${text}=0`);
    const [statement] = document.body;
    if (
        problems.length > 0 ||
        document.body.length !== 1 ||
        statement?.type !== "keyValue" ||
        statement.op !== "=" ||
        statement.start !== 0 ||
        statement.path.end !== text.length ||
        statement.value?.start !== text.length + 1
    ) {
        return undefined;
    }
    const { segments } = statement.path;
    if (offset > 0) {
        segments.forEach((segment) => move(segment, offset));
    }
    return segments;
}

/** Moves a node and everything in it. */
function move(node: { start: number; end?: number }, offset: number): void {
    node.start += offset;
    if (node.end !== undefined) {
        node.end += offset;
    }
    // Of the parts of a path, only a string has other nodes in it.
    if (!("type" in node && (node.type === "identifier" || node.type === "variableKey"))) {
        for (const value of Object.values(node).flat()) {
            if (typeof value === "object" && value !== null) {
                move(value, offset);
            }
        }
    }
}

export function rangeOf({ start, end = start }: { start: number; end?: number }): Range {
    return { from: start, to: end };
}

/** The part of a node to mark, because one that has many lines hides everything else in it. */
export function shorten(node: { start: number; end?: number }, source: string): Range {
    const { from, to } = rangeOf(node);
    const { type, name = "" } = node as { type?: string; name?: string };
    if (type === "modifier" || type === "directive") {
        return { from, to: from + name.length };
    }
    const [line = ""] = source.slice(from, to).split(/\r?\n/, 1);
    return { from, to: from + line.length };
}

/** Writes a path the way it is written in a document, such as `servers[0].$port`. */
export function formatPath(path: readonly Segment[]): string {
    return path
        .map((segment, position) => {
            if (segment.type === "index") {
                return `[${segment.index}]`;
            }
            const isPlain = segment.type === "variable" || /^[\p{L}\p{N}_-]+$/u.test(segment.name);
            return (
                (position === 0 ? "" : ".") +
                (isPlain ? segment.name : JSON.stringify(segment.name).replaceAll("${", "\\${"))
            );
        })
        .join("");
}

const ESCAPES: Record<string, string> = {
    "\\": "\\\\",
    "`": "\\`",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
};

/** Quotes text for a message, in the same way as `bconfjs`. */
export function quote(text: unknown): string {
    const escaped = String(text).replaceAll(
        // oxlint-disable-next-line no-control-regex -- these are what it escapes
        /[\\`\u0000-\u001f\u007f-\u009f]/g,
        (char) => ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    return `\`${escaped}\``;
}
