import {
    Lexer,
    parseTokens,
    type Diagnostic,
    type DocumentNode,
    type KeyComponent,
    type Token,
} from "bconfjs/tooling";
import { QUOTES } from "./brackets.ts";
import type { Problem, Range, Segment, TextEdit } from "./types.ts";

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
        const { tokens, document, problems, unclosed } = parse(source);
        this.source = source;
        this.tokens = tokens;
        this.document = document;
        this.problems = withoutRest(problems, tokens, source);
        for (const end of unclosed) {
            this.#interruptions.add(end);
        }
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

const PARSER = { recover: true, endPositions: true };

type Parsed = {
    tokens: readonly Token[];
    document: DocumentNode;
    problems: Problem[];
    /** Where strings end that are not closed in their line. */
    unclosed: readonly number[];
};

/** A string in one line whose closing quote is missing. */
type OpenString = {
    from: number;
    /** Where the quote should be. */
    to: number;
    quote: string;
    /** The line breaks that are in it. */
    breaks: number[];
    /** Where its closing quote is, if it has one in a later line. */
    closedAt?: number;
};

/** How many quotes that are missing are added. */
const MAX_QUOTES = 20;

function parse(source: string): Parsed {
    const lexed = new Lexer(source, { recover: true }).tokenize();
    const [first] = findOpenStrings(lexed, source);
    const asWritten = (): Parsed => {
        const { document, diagnostics } = parseTokens(lexed.tokens, source, PARSER);
        const problems = toProblems([...lexed.diagnostics, ...diagnostics], lexed.tokens);
        return { tokens: lexed.tokens, document, problems, unclosed: [] };
    };
    if (first === undefined) {
        return asWritten();
    }

    // The parser reads on until the next quote, so that every string after it is inside out. Either
    // its closing quote is missing, or somebody wanted a string with several lines. The one that
    // leaves fewer problems is right.
    const closed = parseClosed(lexed, source);
    const written = withoutLineBreaks(asWritten(), findOpenStrings(lexed, source));
    return closed !== undefined && closed.problems.length <= written.problems.length
        ? closed
        : written;
}

/** Parses a document as if every string were closed in its line. */
function parseClosed(lexed: Lexed, source: string): Parsed | undefined {
    const strings: OpenString[] = [];
    let text = source;
    let current = lexed;
    for (
        let [next] = findOpenStrings(current, text);
        next !== undefined;
        [next] = findOpenStrings(current, text)
    ) {
        if (strings.length === MAX_QUOTES) {
            return undefined;
        }
        strings.push(next);
        text = text.slice(0, next.to) + next.quote + text.slice(next.to);
        current = new Lexer(text, { recover: true }).tokenize();
    }

    // Everything has the offsets of the source, where the quotes that were added have no length.
    const toSource = (offset: number): number =>
        offset - strings.filter(({ to }) => to < offset).length;
    const added = new Set(strings.map(({ to }) => to));
    const tokens = current.tokens.map(({ type, literal, offset }): Token => ({
        type,
        literal: added.has(offset) ? "" : literal,
        offset: toSource(offset),
    }));
    const { document, diagnostics } = parseTokens(tokens, source, PARSER);
    const lexerProblems = toProblems(current.diagnostics, current.tokens).map(
        ({ severity, code, reason, range, related }): Problem => ({
            severity,
            code,
            reason,
            range: { from: toSource(range.from), to: toSource(range.to) },
            related,
        }),
    );
    const places = strings.map(({ from, to }) => ({ from: toSource(from), to: toSource(to) }));
    const problems = [
        ...lexerProblems,
        ...toProblems(diagnostics, tokens),
        ...places.map((range): Problem => ({
            severity: "error",
            code: "syntax.unexpected",
            reason: "Expected a closing quote before the end of the line",
            range,
            related: [],
        })),
    ];
    return {
        tokens,
        document,
        problems: problems.toSorted((left, right) => left.range.from - right.range.from),
        unclosed: places.map(({ to }) => to),
    };
}

/** Reports a string with several lines once, and not for each of its line breaks. */
function withoutLineBreaks(parsed: Parsed, strings: readonly OpenString[]): Parsed {
    const breaks = new Set(strings.flatMap(({ breaks: offsets }) => offsets));
    const problems = [
        ...parsed.problems.filter(({ range }) => !breaks.has(range.from)),
        ...strings.map((string): Problem => ({
            severity: "error",
            code: "syntax.unexpected",
            reason: "This string has several lines, but only one quote on each side",
            range: { from: string.from, to: string.to },
            related: [],
            ...threeQuotes(string),
        })),
    ];
    return {
        ...parsed,
        problems: problems.toSorted((left, right) => left.range.from - right.range.from),
    };
}

function threeQuotes({ from, quote: mark, closedAt }: OpenString): Pick<Problem, "fixes"> {
    if (closedAt === undefined) {
        return {};
    }
    const edits = [from, closedAt].map((at) => ({
        range: { from: at, to: at + 1 },
        text: mark.repeat(3),
    }));
    return { fixes: [{ title: "Use three quotes", edits }] };
}

/**
 * Leaves out what is wrong after a character that means nothing, up to the end of its line. Nobody
 * knows what the rest of such a line is meant to be, so more problems would not say more.
 */
function withoutRest(
    problems: readonly Problem[],
    tokens: readonly Token[],
    source: string,
): readonly Problem[] {
    if (problems.length < 2) {
        return problems;
    }
    const illegal = new Set(
        tokens.flatMap(({ type, offset }) => (type === "Illegal" ? offset : [])),
    );
    let lineEnd = -1;
    return problems.filter(({ code, range: { from } }) => {
        if (from < lineEnd) {
            // What a bracket is missing also matters to the other lines.
            return code === "syntax.unclosed";
        }
        if (illegal.has(from)) {
            const end = source.indexOf("\n", from);
            lineEnd = end === -1 ? source.length : end;
        }
        return true;
    });
}

type Lexed = { tokens: readonly Token[]; diagnostics: readonly Diagnostic[] };

/** Finds the strings that have a line break but only one quote on each side. */
function findOpenStrings({ tokens, diagnostics }: Lexed, source: string): OpenString[] {
    const strings: OpenString[] = [];
    // The lexer reports each of the line breaks, and most documents have nothing to report.
    if (diagnostics.length === 0) {
        return strings;
    }
    /** The brackets and quotes that are open. */
    const stack: Token[] = [];
    for (const token of tokens) {
        const { type, literal, offset } = token;
        const top = stack.at(-1);
        if (type === "Illegal" && top !== undefined && /^\r?\n$/.test(literal)) {
            const known = strings.at(-1);
            if (known?.from === top.offset) {
                known.breaks.push(offset);
            } else {
                const to = findEnd(stack, offset, source);
                strings.push({ from: top.offset, to, quote: top.literal, breaks: [offset] });
            }
        } else if (QUOTES.has(type) && top?.type === type) {
            stack.pop();
            const known = strings.at(-1);
            if (known?.from === top.offset) {
                known.closedAt = offset;
            }
        } else if (QUOTES.has(type) || type in CLOSING) {
            stack.push(token);
        } else if (literal === CLOSING[top?.type as Token["type"]]) {
            stack.pop();
        }
    }
    return strings;
}

/** @returns Where the last string should end, such as before the bracket in `env("HOST)` */
function findEnd(open: readonly Token[], lineEnd: number, source: string): number {
    const start = (open.at(-1) as Token).offset + 1;
    let end = lineEnd;
    for (const { type } of open.slice(0, -1)) {
        const text = source.slice(start, end).trimEnd();
        if (text === "" || text.at(-1) !== CLOSING[type]) {
            break;
        }
        end = start + text.length - 1;
    }
    return end === lineEnd ? end : start + source.slice(start, end).trimEnd().length;
}

const CLOSING: Partial<Record<Token["type"], string>> = {
    LeftCurlyBrace: "}",
    DollarLeftCurlyBrace: "}",
    LeftSquareBracket: "]",
    LeftParen: ")",
};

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

/** @returns What a part of a path stands for, or `undefined` if that depends on a value */
export function toSegment(node: KeyComponent | undefined): Segment | undefined {
    switch (node?.type) {
        case "identifier":
            return { type: "key", name: node.name };
        case "variableKey":
            return { type: "variable", name: node.name };
        case "indexKey":
            return { type: "index", index: node.index };
        case "string": {
            const texts = node.chunks.map((chunk) =>
                chunk.type === "textChunk"
                    ? chunk.text
                    : chunk.type === "escapeSequenceChunk"
                      ? chunk.value
                      : undefined,
            );
            return texts.includes(undefined) ? undefined : { type: "key", name: texts.join("") };
        }
        default:
            return undefined;
    }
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
export function rangeOfFirstLine(node: { start: number; end?: number }, source: string): Range {
    const { from, to } = rangeOf(node);
    const { type, name = "" } = node as { type?: string; name?: string };
    if (type === "modifier" || type === "directive") {
        return { from, to: from + name.length };
    }
    const [line = ""] = source.slice(from, to).split(/\r?\n/, 1);
    return { from, to: from + line.length };
}

/** @param edits In source order */
export function applyEdits(source: string, edits: readonly TextEdit[]): string {
    const parts: string[] = [];
    let end = 0;
    for (const { range, text } of edits) {
        parts.push(source.slice(end, range.from), text);
        end = range.to;
    }
    return parts.join("") + source.slice(end);
}

/** What `JSON.stringify()` leaves as it is, but a string cannot have or would hide. */
const HIDDEN = /[\u007f-\u009f\u2028\u2029]/g;

/** Writes a string the way it is written in a document, with double quotes. */
export function writeString(text: string): string {
    return JSON.stringify(text)
        .replaceAll("${", "\\${")
        .replaceAll(HIDDEN, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Writes a path the way it is written in a document, such as `servers[0].$port`. */
export function writeKeyPath(path: readonly Segment[]): string {
    return path
        .map((segment, position) => {
            if (segment.type === "index") {
                return `[${segment.index}]`;
            }
            const isPlain = segment.type === "variable" || /^[\p{L}\p{N}_-]+$/u.test(segment.name);
            return (
                (position === 0 ? "" : ".") + (isPlain ? segment.name : writeString(segment.name))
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
export function quoteForMessage(text: unknown): string {
    const escaped = String(text).replaceAll(
        // oxlint-disable-next-line no-control-regex -- these are what it escapes
        /[\\`\u0000-\u001f\u007f-\u009f]/g,
        (char) => ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    return `\`${escaped}\``;
}
