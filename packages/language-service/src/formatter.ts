// Formats documents. It only needs their syntax, and nothing that says what they mean.

import type { Token } from "bconfjs/tooling";
import { withDefaults, type FormatOptions, type Split } from "./format-options.ts";
import { applyEdits, Syntax } from "./syntax.ts";
import type { Problem, Range, TextEdit } from "./types.ts";

export {
    FORMAT_OPTIONS,
    readFormatOptions,
    type FormatOption,
    type FormatOptions,
} from "./format-options.ts";

/** A document with syntax errors, which are its `problems`. It cannot be formatted. */
type FormatFailure = { status: "error"; problems: readonly Problem[] };

export type FormatResult = { status: "success"; text: string } | FormatFailure;

/** Formats a whole document. A `Formatter` also says what changes, and can format some lines. */
export function format(source: string, options?: FormatOptions): FormatResult {
    const formatter = new Formatter(options);
    const result = formatter.findEdits(source);
    return result.status === "success"
        ? { status: "success", text: formatter.applyEdits(source, result.edits) }
        : result;
}

/**
 * What an edit changes. One that changes several things has the first of these.
 *
 * - `punctuation`: adds or removes a comma, a semicolon or a pipe.
 * - `line-breaks`: adds or removes line breaks.
 * - `indentation`: changes what is before the first thing on a line.
 * - `spacing`: changes other spaces, also those at the end of a line.
 */
export type FormatEditKind = "punctuation" | "line-breaks" | "indentation" | "spacing";

export type FormatEdit = TextEdit & { kind: FormatEditKind };

export type FormatEditsResult =
    | {
          status: "success";
          /**
           * What changes, in source order, which is nothing if the document is formatted already.
           * The document stays valid and means the same if only some of them are applied.
           */
          edits: readonly FormatEdit[];
      }
    | FormatFailure;

/** Formats any number of documents with the same options. It keeps nothing of a document. */
export class Formatter {
    #settings: Settings;

    constructor(options: FormatOptions = {}) {
        this.#settings = withDefaults(options);
    }

    /** @param range Only the lines that are in it are formatted, also if only a part of them is */
    findEdits(source: string, range?: Range): FormatEditsResult {
        const syntax = new Syntax(source);
        // The parser only has errors now. Anything less would be no reason not to format.
        const problems = syntax.problems.filter(({ severity }) => severity === "error");
        if (problems.length > 0) {
            return { status: "error", problems };
        }
        const edits = findEdits(source, syntax.tokens, this.#settings);
        return {
            status: "success",
            edits: range === undefined ? edits : editsIn(edits, toLines(range, source)),
        };
    }

    /**
     * Makes the text of a document with all or some of its edits.
     *
     * @param source The document that the edits were found in
     * @param edits In source order
     */
    applyEdits(source: string, edits: readonly FormatEdit[]): string {
        return applyEdits(source, edits);
    }
}

/** The indentation of a line is in the edit that ends where its text starts. */
function editsIn(edits: readonly FormatEdit[], lines: Range): FormatEdit[] {
    return edits.filter(({ range: { to } }) => lines.from <= to && to <= lines.to);
}

/** All of the lines that are in a range, at least in part. */
function toLines({ from, to }: Range, source: string): Range {
    // A range that ends at the start of a line does not have that line in it.
    const last = to > from && source[to - 1] === "\n" ? to - 1 : to;
    const end = source.indexOf("\n", last);
    return {
        from: from === 0 ? 0 : source.lastIndexOf("\n", from - 1) + 1,
        to: end === -1 ? source.length : end,
    };
}

function findEdits(source: string, tokens: readonly Token[], settings: Settings): FormatEdit[] {
    const { pieces, brackets } = readPieces(tokens);
    for (const bracket of brackets) {
        plan(bracket, settings);
    }
    const gaps = planGaps(pieces, source, settings);
    if (settings.alignComments === "always") {
        alignComments(gaps, source, settings);
    }

    const newline = tokens.find(({ type }) => type === "Newline")?.literal ?? "\n";
    const unit = settings.useTabs ? "\t" : " ".repeat(settings.indentWidth);
    return gaps.flatMap(({ from, next, before, breaks, level, space, pipe }) => {
        const between = breaks > 0 ? newline.repeat(breaks) + unit.repeat(level) : space;
        const text = before + between + pipe;
        const range = { from, to: next.from };
        const written = source.slice(range.from, range.to);
        return text === written ? [] : { kind: kindOfEdit(written, text), range, text };
    });
}

/** @param before What is between two parts of a document, which can also have punctuation */
function kindOfEdit(before: string, after: string): FormatEditKind {
    // Most edits are like this, and what follows is slower.
    if (/^ *$/.test(before) && /^ *$/.test(after)) {
        return "spacing";
    }
    if (before.replaceAll(/\s/g, "") !== after.replaceAll(/\s/g, "")) {
        return "punctuation";
    }
    const linesBefore = before.split("\n");
    const linesAfter = after.split("\n");
    if (linesBefore.length !== linesAfter.length) {
        return "line-breaks";
    }
    return linesAfter.length > 1 && linesBefore.at(-1) !== linesAfter.at(-1)
        ? "indentation"
        : "spacing";
}

type BracketKind = "root" | "block" | "array" | "index" | "arguments" | "resolver";

type Bracket = {
    kind: BracketKind;
    open?: Piece;
    close?: Piece;
    /** What is directly in it, with the brackets of the ones in it, but not what is in those. */
    parts: Piece[];
    /** The level of the line that it was opened on. */
    level: number;
};

/** A token, or a whole string. Line breaks are not pieces. */
type Piece = {
    type: Token["type"];
    from: number;
    to: number;
    /** How many line breaks are directly before it. */
    newlines: number;
    /** The bracket that the text before it is in, which is its own for a closing one. */
    within: Bracket;
    /** The bracket that it opens. */
    opens?: Bracket;
    /** Whether it is left out, because it means nothing where it is. */
    isDropped?: true;
    /** Whether it has to be on a new line. */
    isSplit?: true;
    /** A comma to write after it. */
    hasComma?: true;
    /** A pipe to write before it. */
    hasPipe?: true;
};

const QUOTES = new Set<Token["type"]>([
    "DoubleQuote",
    "TripleQuote",
    "SingleQuote",
    "TripleSingleQuote",
]);
const OPENING = new Set<Token["type"]>(["LeftCurlyBrace", "LeftSquareBracket", "LeftParen"]);
const CLOSING = new Set<Token["type"]>([
    "RightCurlyBrace",
    "RightSquareBracket",
    "RightParen",
    "EOF",
]);
/** What has a space on both sides. */
const OPERATORS = new Set<Token["type"]>(["AssignOp", "ConditionalAssignmentOp", "Arrow", "Pipe"]);
/** What a `[` directly after it reads an item of. Names in a path can look like other literals. */
const INDEXED = new Set<Token["type"]>([
    "Identifier",
    "Variable",
    "Boolean",
    "Null",
    "Integer",
    "Float",
    "RightSquareBracket",
    ...QUOTES,
]);

/** Puts the tokens of strings together, and finds out what each bracket is for. */
function readPieces(tokens: readonly Token[]): { pieces: Piece[]; brackets: Bracket[] } {
    const root: Bracket = { kind: "root", parts: [], level: 0 };
    const pieces: Piece[] = [];
    const brackets = [root];
    const open = [root];
    let newlines = 0;

    for (let index = 0; index < tokens.length; index += 1) {
        const { type, literal, offset } = tokens[index] as Token;
        if (type === "Newline") {
            newlines += 1;
            continue;
        }
        let to = offset + literal.length;
        if (type === "Comment") {
            to = offset + literal.trimEnd().length;
        } else if (QUOTES.has(type)) {
            index = findStringEnd(tokens, index);
            const last = tokens[index] as Token;
            to = last.offset + last.literal.length;
        }

        const within = open.at(-1) as Bracket;
        const piece: Piece = { type, from: offset, to, newlines, within };
        newlines = 0;
        if (OPENING.has(type)) {
            const bracket: Bracket = {
                kind: kindOf(type, pieces.at(-1), offset),
                open: piece,
                parts: [],
                level: 0,
            };
            piece.opens = bracket;
            within.parts.push(piece);
            brackets.push(bracket);
            open.push(bracket);
        } else if (CLOSING.has(type)) {
            within.close = piece;
            open.pop();
            open.at(-1)?.parts.push(piece);
        } else {
            within.parts.push(piece);
        }
        pieces.push(piece);
    }
    return { pieces, brackets };
}

/** @returns The index of the closing quote, which is not one of a string in an embedded value */
function findStringEnd(tokens: readonly Token[], start: number): number {
    const open: Token["type"][] = [];
    let index = start;
    do {
        const { type } = tokens[index] as Token;
        if (QUOTES.has(type) && open.at(-1) !== type) {
            open.push(type);
        } else if (type === "DollarLeftCurlyBrace" || type === "LeftCurlyBrace") {
            open.push(type);
        } else if (type === "RightCurlyBrace" || QUOTES.has(type)) {
            open.pop();
        }
        index += 1;
    } while (open.length > 0);
    return index - 1;
}

function kindOf(type: Token["type"], previous: Piece | undefined, offset: number): BracketKind {
    const before = previous?.to === offset ? previous.type : undefined;
    if (type === "LeftCurlyBrace") {
        return "block";
    }
    if (type === "LeftParen") {
        return before === "Identifier" ? "arguments" : "resolver";
    }
    return before !== undefined && INDEXED.has(before) ? "index" : "array";
}

type Settings = Required<FormatOptions>;

/** Decides which separators a bracket has, and what in it goes on a new line. */
function plan(bracket: Bracket, settings: Settings): void {
    switch (bracket.kind) {
        case "root":
        case "block":
            planStatements(bracket, settings);
            break;
        case "array":
            planItems(bracket, settings.splitArrayItems, settings);
            break;
        case "arguments":
            planItems(bracket, settings.splitArguments, settings);
            break;
        case "resolver":
            planBranches(bracket, settings);
            break;
        case "index":
            break;
    }
}

function planStatements(bracket: Bracket, { splitStatements, semicolons }: Settings): void {
    const starts: Piece[] = [];
    let count = 0;
    let isEnded = true;
    /** Whether the semicolons before a statement start its line, so that it stays after them. */
    let isAfterStart = true;
    for (const part of bracket.parts) {
        const isOnNewLine = isBroken(part, bracket);
        if (part.type === "Semicolon") {
            isAfterStart = isOnNewLine || (isEnded && isAfterStart);
            isEnded = true;
            if (semicolons !== "preserve") {
                part.isDropped = true;
            }
        } else if (part.type !== "Comment") {
            if (isEnded || isOnNewLine) {
                count += 1;
                if (!isAfterStart) {
                    starts.push(part);
                }
            }
            isEnded = false;
            isAfterStart = false;
        }
    }
    if (needsSplit(splitStatements, bracket, count)) {
        split(bracket, starts);
    }
}

function planItems(bracket: Bracket, mode: Split, { trailingCommas }: Settings): void {
    const { parts } = bracket;
    const lastAt = parts.findLastIndex(({ type }) => type !== "Comma" && type !== "Comment");
    const last = parts[lastAt];
    if (last === undefined) {
        return;
    }
    // One that starts a line is written before the next item instead of after the last one.
    const starts = parts.filter((_, index) => {
        const comma = parts[index - 1];
        return comma?.type === "Comma" && index <= lastAt && comma.newlines === 0;
    });
    const count = 1 + parts.filter(({ type }, index) => type === "Comma" && index < lastAt).length;
    const isSplit = needsSplit(mode, bracket, count);
    if (isSplit) {
        split(bracket, starts);
    }

    const after = parts.slice(lastAt + 1);
    const comma = after.find(({ type }) => type === "Comma");
    // One after a comment stays there. Moving it would take two edits that need each other.
    const isDirect = comma !== undefined && comma === after[0];
    if (
        comma !== undefined &&
        (trailingCommas === "never" || (trailingCommas === "multiline" && isDirect))
    ) {
        comma.isDropped = true;
    }
    if (trailingCommas === "multiline" && (comma === undefined || isDirect)) {
        const isOnOtherLine =
            isSplit || [...after, bracket.close].some((part) => (part?.newlines ?? 0) > 0);
        if (isOnOtherLine) {
            last.hasComma = true;
        }
    }
}

function planBranches(bracket: Bracket, { splitBranches, leadingPipes }: Settings): void {
    const { parts } = bracket;
    const firstAt = parts.findIndex(({ type }) => type !== "Pipe" && type !== "Comment");
    const first = parts[firstAt] as Piece;
    const pipes = parts.flatMap(({ type }, index) =>
        type === "Pipe" && index > firstAt ? index : [],
    );
    /** Whether the lines end with the pipes, and don't start with them. */
    const hasPipesAtEnd = pipes.some((index) => {
        const next = parts[index + 1] as Piece;
        return parts[index]?.newlines === 0 && (next.type === "Comment" || next.newlines > 0);
    });
    const isSplit = needsSplit(splitBranches, bracket, pipes.length + 1);

    const before = parts.slice(0, firstAt);
    const pipe = before.find(({ type }) => type === "Pipe");
    // As with commas, one before a comment stays there.
    const isDirect = pipe !== undefined && pipe === before.at(-1);
    if (
        pipe !== undefined &&
        (leadingPipes === "never" || (leadingPipes === "multiline" && isDirect))
    ) {
        pipe.isDropped = true;
    }
    if (leadingPipes === "multiline" && (pipe === undefined || isDirect)) {
        const isOnOwnLine = isSplit || [...before, first].some(({ newlines }) => newlines > 0);
        // One that is there stays if there is only one branch, which does not need it.
        if (isOnOwnLine && (pipes.length > 0 ? !hasPipesAtEnd : pipe !== undefined)) {
            first.hasPipe = true;
        }
    }
    if (isSplit) {
        split(
            bracket,
            pipes.flatMap((index) => parts[hasPipesAtEnd ? index + 1 : index] ?? []),
        );
    }
}

/** Whether something directly in a bracket is on a new line. The end of a bracket in it is not. */
function isBroken({ newlines, within }: Piece, bracket: Bracket): boolean {
    return newlines > 0 && within === bracket;
}

function needsSplit(mode: Split, bracket: Bracket, count: number): boolean {
    const { kind, parts, close } = bracket;
    return (
        mode !== "never" &&
        parts.length > 0 &&
        ((mode === "always" && count > 1) ||
            kind === "root" ||
            (close?.newlines ?? 0) > 0 ||
            parts.some((part) => isBroken(part, bracket)))
    );
}

/** Puts what a bracket has in it on lines of their own. */
function split({ parts, close }: Bracket, starts: readonly Piece[]): void {
    const first = parts.find(({ isDropped }) => !isDropped);
    for (const piece of [first, ...starts, close]) {
        // A comment belongs to what is before it, and always has a line break after it.
        if (piece !== undefined && piece.type !== "Comment") {
            piece.isSplit = true;
        }
    }
}

/** What is written between two pieces. */
type Gap = {
    from: number;
    next: Piece;
    /** What is directly after the piece before it. */
    before: string;
    breaks: number;
    /** The level of the line that the next piece is on. */
    level: number;
    /** What is before the next piece if there are no breaks. */
    space: string;
    /** A pipe that is written before the next piece. */
    pipe: string;
};

function planGaps(pieces: readonly Piece[], source: string, settings: Settings): Gap[] {
    const gaps: Gap[] = [];
    let previous: Piece | undefined;
    /** The last piece that is not a comment. */
    let code: Piece | undefined;
    let level = 0;
    let newlines = 0;
    let blankLines = 0;
    let hasSemicolon = false;

    for (const next of pieces) {
        newlines += next.newlines;
        blankLines += Math.max(0, next.newlines - 1);
        if (next.isDropped) {
            hasSemicolon ||= next.type === "Semicolon";
            continue;
        }

        const { within } = next;
        const isStart = previous === undefined || previous === within.open;
        const isEnd = next === within.close;
        const isEmpty = isStart && isEnd;
        let breaks = 0;
        if (!isEmpty && (newlines > 0 || next.isSplit) && previous !== undefined) {
            const kept = Math.min(blankLines, settings.maxConsecutiveBlankLines);
            breaks = isStart || isEnd ? 1 : 1 + kept;
        } else if (next.type === "EOF" && previous !== undefined) {
            breaks = 1;
        }

        let before = previous?.hasComma ? "," : "";
        if (!isStart && needsSemicolon({ previous, next, breaks, hasSemicolon, settings })) {
            before = ";";
        }

        let space = "";
        if (breaks > 0) {
            level = within.kind === "root" ? 0 : within.level + (isEnd ? 0 : 1);
            // The value of a branch, or its arrow, is deeper than the branch.
            if (within.kind === "resolver" && (code?.type === "Arrow" || next.type === "Arrow")) {
                level += 1;
            }
        } else if (previous !== undefined && !isEmpty) {
            space =
                next.type === "Comment"
                    ? writeCommentSpace(next, source, settings)
                    : needsSpace(previous, next, before !== "", settings)
                      ? " "
                      : "";
        }
        gaps.push({
            // The lexer skips a byte order mark, which stays where it is.
            from: previous?.to ?? (source.startsWith("\ufeff") ? 1 : 0),
            next,
            before,
            breaks,
            level,
            space,
            pipe: next.hasPipe ? "| " : "",
        });

        if (next.opens !== undefined) {
            next.opens.level = level;
        }
        previous = next;
        code = next.type === "Comment" ? code : next;
        newlines = 0;
        blankLines = 0;
        hasSemicolon = false;
    }
    return gaps;
}

type Place = {
    previous: Piece | undefined;
    next: Piece;
    breaks: number;
    /** Whether there was one that was left out. */
    hasSemicolon: boolean;
    settings: Settings;
};

function needsSemicolon({ previous, next, breaks, hasSemicolon, settings }: Place): boolean {
    const { kind, close } = next.within;
    if (
        settings.semicolons === "preserve" ||
        (kind !== "block" && kind !== "root") ||
        previous?.type === "Comment"
    ) {
        return false;
    }
    const isLastOfLine = breaks > 0 || next.type === "Comment";
    return isLastOfLine
        ? settings.semicolons === "always"
        : // Two statements on one line need one.
          hasSemicolon && next !== close;
}

/** Whether there is a space between two pieces on one line. */
function needsSpace(
    previous: Piece,
    next: Piece,
    isSeparated: boolean,
    { blockSpacing, arraySpacing }: Settings,
): boolean {
    const { within } = next;
    if (next.type === "Comma" || next.type === "Semicolon") {
        return false;
    }
    if (previous === within.open || next === within.close) {
        return (
            (within.kind === "block" && blockSpacing) || (within.kind === "array" && arraySpacing)
        );
    }
    return (
        isSeparated ||
        previous.type === "Comma" ||
        previous.type === "Semicolon" ||
        OPERATORS.has(previous.type) ||
        OPERATORS.has(next.type) ||
        // A space can mean something, such as between a name and `[` or two arguments of a directive.
        previous.to !== next.from
    );
}

function writeCommentSpace({ from }: Piece, source: string, settings: Settings): string {
    if (settings.alignComments !== "preserve") {
        return " ".repeat(settings.commentSpacing);
    }
    let start = from;
    while (source[start - 1] === " " || source[start - 1] === "\t") {
        start -= 1;
    }
    return source.slice(start, from) || " ";
}

/** Moves the comments at the end of lines that follow each other to the same column. */
function alignComments(gaps: readonly Gap[], source: string, { commentSpacing }: Settings): void {
    /** The comments that belong together, with the width of what is before them. */
    let group: { gap: Gap; level: number; width: number }[] = [];
    const finish = (): void => {
        const widest = group.reduce((most, { width }) => Math.max(most, width), 0);
        for (const { gap, width } of group) {
            gap.space = " ".repeat(widest - width + commentSpacing);
        }
        group = [];
    };

    /** The width of the line until here, without its indentation. */
    let width = 0;
    let level: number | undefined = 0;
    /** How many line breaks there are since the last of these comments. */
    let breaks = 0;
    for (const gap of gaps) {
        const { next, before, space, pipe } = gap;
        width += countCharacters(before);
        if (gap.breaks > 0) {
            breaks += gap.breaks;
            level = gap.level;
            width = 0;
        }
        if (next.type === "Comment" && gap.breaks === 0) {
            if (breaks !== 1 || level === undefined || level !== group.at(-1)?.level) {
                finish();
            }
            group.push({ gap, level: level ?? -1, width });
            breaks = 0;
            continue;
        }
        width += countCharacters(space) + countCharacters(pipe);
        const lines = source.slice(next.from, next.to).split("\n");
        if (lines.length > 1) {
            // The last line of a string has no indentation that others could have as well.
            breaks += lines.length - 1;
            level = undefined;
            width = 0;
        }
        width += countCharacters(lines.at(-1) ?? "");
    }
    finish();
}

const CHARACTERS = new Intl.Segmenter();

/** Counts what somebody sees as one character, which can be several in the text. */
function countCharacters(text: string): number {
    // Most text is simple, and going through the characters is slow.
    return /^[ -~]*$/.test(text) ? text.length : Array.from(CHARACTERS.segment(text)).length;
}
