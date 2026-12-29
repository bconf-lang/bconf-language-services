// Explains syntax errors that come from habits of other languages, such as `port: 80` or
// `# comment`, and says what to write instead.

import type { Token, TokenType } from "bconfjs/tooling";
import { changeTo, closest, isPlain } from "./suggest.ts";
import { quote } from "./syntax.ts";
import type { Fix, Problem, RelatedPlace } from "./types.ts";

/** What somebody may mean with a word that has no quotes. */
const WORDS: Record<string, string> = {
    true: "true",
    yes: "true",
    on: "true",
    false: "false",
    no: "false",
    off: "false",
    null: "null",
    nil: "null",
    none: "null",
    undefined: "null",
};

/** What does the same as an operator. */
const OPERATORS: Record<string, string> = {
    "==": "eq(a, b)",
    "===": "eq(a, b)",
    "!=": "not(eq(a, b))",
    "!==": "not(eq(a, b))",
    "<": "lt(a, b)",
    ">": "gt(a, b)",
    "!": "not(a)",
    "&&": "all(a, b)",
    "||": "some(a, b)",
    "??": "coalesce(a, b)",
};

/** Characters that only operators have. `-` can be a part of a name. */
const OPERATOR = /[!=<>&|?+]+/y;

/** How many problems get an explanation. */
const MAX_EXPLAINED = 100;

type Explanation = { hint?: string; fixes?: Fix[]; related?: RelatedPlace[] };

/** Adds what to write instead to the problems of a document, and leaves out what follows from them. */
export function explainHabits(
    problems: readonly Problem[],
    tokens: readonly Token[],
    source: string,
): Problem[] {
    if (problems.length === 0) {
        return [];
    }
    const indexes = new Map(tokens.map(({ offset }, index) => [offset, index]));
    const explained: Problem[] = [];
    let commentEnd = 0;
    for (const problem of problems) {
        const { from } = problem.range;
        if (from < commentEnd) {
            // The text of a comment that the parser does not know is one.
            continue;
        }
        const index = indexes.get(from);
        if (
            problem.code !== "syntax.unexpected" ||
            index === undefined ||
            explained.length >= MAX_EXPLAINED
        ) {
            explained.push(problem);
            continue;
        }
        commentEnd = tokens[index]?.type === "Illegal" ? findCommentEnd(source, from) : 0;
        const {
            hint,
            fixes = [],
            related: places = [],
        } = commentEnd > 0 ? explainComment(source, from) : explainToken(tokens, index, source);
        const { severity, code, reason, range, related } = problem;
        explained.push({
            severity,
            code,
            reason: hint === undefined ? reason : `${reason}. ${hint}`,
            range,
            related: [...related, ...places],
            ...(fixes.length > 0 && { fixes }),
        });
    }
    return explained;
}

function replace(from: number, to: number, text: string, title = `Change to ${text}`): Fix {
    return { title, edits: [{ range: { from, to }, text }] };
}

// --- Comments

/** @returns Where a comment of another language ends, or `0` if there is none at the offset */
function findCommentEnd(source: string, from: number): number {
    const isBlock = source.startsWith("/*", from);
    if (!isBlock && source[from] !== "#") {
        return 0;
    }
    const end = isBlock ? source.indexOf("*/", from) + 2 : source.indexOf("\n", from);
    return end < from ? source.length : end;
}

function explainComment(source: string, from: number): Explanation {
    const hint = "A comment starts with `//`";
    let to = from;
    while (source[to] === "#") {
        to += 1;
    }
    return to === from ? { hint } : { hint, fixes: [replace(from, to, "//")] };
}

// --- Punctuation and operators

function explainToken(tokens: readonly Token[], index: number, source: string): Explanation {
    const { type, literal, offset } = tokens[index] as Token;
    const end = offset + literal.length;

    if (type === "Illegal" && literal === ":" && isAfterKey(tokens, index)) {
        const isAssigned = source[end] === "=";
        const start = isSpace(source[offset - 1]) ? "" : " ";
        const space = isAssigned || isSpace(source[end]) ? "" : " ";
        const text = `${start}${isAssigned ? "" : "="}${space}`;
        return {
            hint: "The value of a key comes after `=`",
            fixes: [replace(offset, end, text, "Change to =")],
        };
    }
    if (type === "Comma" && isIn(tokens, index, [undefined, "LeftCurlyBrace"])) {
        const next = tokens[index + 1]?.type ?? "EOF";
        const isLast = ["Newline", "EOF", "RightCurlyBrace", "Comment"].includes(next);
        return {
            hint: "There are no commas between statements",
            fixes: [
                isLast ? replace(offset, end, "", "Remove the comma") : replace(offset, end, ";"),
            ],
        };
    }
    if (type === "Semicolon" && isIn(tokens, index, ["LeftSquareBracket"])) {
        return { fixes: [replace(offset, end, ",")] };
    }
    if (type === "LeftCurlyBrace" && isAfterKey(tokens, index)) {
        const text = isSpace(source[offset - 1]) ? "= " : " = ";
        return {
            hint: "A block is the value of a key, so it comes after `=`",
            fixes: [replace(offset, offset, text, "Insert =")],
        };
    }
    const explanation = explainOperator(tokens, index, source);
    return explanation ?? (type === "Identifier" ? explainWord(tokens, index, source) : {});
}

function explainOperator(
    tokens: readonly Token[],
    index: number,
    source: string,
): Explanation | undefined {
    // The problem can be at the second character, such as in `a == 1`.
    let start = (tokens[index] as Token).offset;
    while (/[!=<>&|?+]/.test(source[start - 1] ?? "")) {
        start -= 1;
    }
    OPERATOR.lastIndex = start;
    const [operator = ""] = OPERATOR.exec(source) ?? [];
    if (operator === "+") {
        return { hint: 'There are no operators. To join text, write `"${a}${b}"`' };
    }
    if (!Object.hasOwn(OPERATORS, operator)) {
        return undefined;
    }
    const first = tokens.findIndex(({ offset }) => offset === start);
    if (/^={2,3}$/.test(operator) && isAfterKey(tokens, first)) {
        return { fixes: [replace(start, start + operator.length, "=")] };
    }
    return { hint: `There are no operators. Write \`${OPERATORS[operator]}\` instead` };
}

// --- Words

/** What a value can follow directly. After another value, a word can be anything. */
const BEFORE_VALUE: ReadonlySet<TokenType | undefined> = new Set<TokenType>([
    "AssignOp",
    "ConditionalAssignmentOp",
    "LeftParen",
    "LeftSquareBracket",
    "Comma",
    "Pipe",
    "Arrow",
    "Newline",
]);

/** Explains a word that is not a value, such as `yes`. */
function explainWord(tokens: readonly Token[], index: number, source: string): Explanation {
    const { literal, offset } = tokens[index] as Token;
    const range = { from: offset, to: offset + literal.length };
    if (
        !BEFORE_VALUE.has(tokens[index - 1]?.type) ||
        !isPlain(literal) ||
        // The rest of the text would be left behind.
        !/^[ \t]*(?:$|[\r\n;,)\]}|]|\/\/|=>)/.test(source.slice(range.to, range.to + 100))
    ) {
        return {};
    }

    const text = changeTo(`"${literal}"`, range);
    const guess = (value: string): Explanation => ({
        hint: `Did you mean ${quote(value)}?`,
        fixes: [changeTo(value, range), text],
    });

    const name = `$${literal}`;
    const variable = tokens.find((token) => token.type === "Variable" && token.literal === name);
    if (variable !== undefined) {
        const place = { from: variable.offset, to: variable.offset + name.length };
        return {
            ...guess(name),
            related: [{ reason: `${quote(name)} is used here`, range: place }],
        };
    }
    if (isRootKey(tokens, index)) {
        return guess(`ref("${literal}")`);
    }
    const word = literal.toLowerCase();
    const value = Object.hasOwn(WORDS, word)
        ? WORDS[word]
        : closest(literal, ["true", "false", "null"]);
    if (value !== undefined) {
        return guess(value);
    }
    const isNumeric = /^\d/.test(literal);
    return {
        hint: isNumeric ? "Text needs quotes" : "Text needs quotes, and variables start with `$`",
        fixes: [text],
    };
}

/** @returns Whether a statement before a word gives a value to a key with that name */
function isRootKey(tokens: readonly Token[], index: number): boolean {
    const { literal } = tokens[index] as Token;
    let depth = 0;
    for (let current = 0; current < index; current += 1) {
        const token = tokens[current] as Token;
        if (isOpening(token)) {
            depth += 1;
        } else if (isClosing(token)) {
            depth -= 1;
        } else if (
            depth === 0 &&
            token.type === "Identifier" &&
            token.literal === literal &&
            tokens[current + 1]?.type === "AssignOp" &&
            [undefined, "Newline", "Semicolon"].includes(tokens[current - 1]?.type)
        ) {
            return true;
        }
    }
    return false;
}

// --- What is around a token

function isSpace(char: string | undefined): boolean {
    return char !== undefined && /\s/.test(char);
}

function isOpening({ type }: Token): boolean {
    return (
        type === "LeftCurlyBrace" ||
        type === "DollarLeftCurlyBrace" ||
        type === "LeftSquareBracket" ||
        type === "LeftParen"
    );
}

function isClosing({ type }: Token): boolean {
    return type === "RightCurlyBrace" || type === "RightSquareBracket" || type === "RightParen";
}

const BEFORE_STATEMENT: ReadonlySet<TokenType | undefined> = new Set<TokenType | undefined>([
    undefined,
    "Newline",
    "Semicolon",
    "LeftCurlyBrace",
    "Comma",
]);

const IN_KEY: ReadonlySet<TokenType> = new Set<TokenType>([
    "Identifier",
    "Variable",
    "Dot",
    "Integer",
]);

/** @returns Whether there is only the path of a key between the start of a statement and a token */
function isAfterKey(tokens: readonly Token[], index: number): boolean {
    let isInString = false;
    let start = index - 1;
    for (; isInString || !BEFORE_STATEMENT.has(tokens[start]?.type); start -= 1) {
        const type = tokens[start]?.type;
        if (type === undefined) {
            return false;
        }
        if (type === "DoubleQuote" || type === "SingleQuote") {
            isInString = !isInString;
        } else if (!isInString && !IN_KEY.has(type)) {
            return false;
        }
    }
    return start < index - 1;
}

/** @returns Whether the bracket that a token is directly in is one of these */
function isIn(
    tokens: readonly Token[],
    index: number,
    types: readonly (TokenType | undefined)[],
): boolean {
    let depth = 0;
    for (let current = index - 1; current >= 0; current -= 1) {
        const token = tokens[current] as Token;
        if (isClosing(token)) {
            depth += 1;
        } else if (isOpening(token)) {
            if (depth === 0) {
                return types.includes(token.type);
            }
            depth -= 1;
        }
    }
    return types.includes(undefined);
}
