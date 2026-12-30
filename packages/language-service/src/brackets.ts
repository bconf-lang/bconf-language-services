// What is around a position, according to the tokens. Unlike the syntax tree, this is also reliable
// for text that is still being written.

import type { Token, TokenType } from "bconfjs/tooling";

/** A bracket or quote that is open. */
export type Open = {
    token: Token;
    /** The position of `token` in the list of tokens. */
    index: number;
    /** How many commas it has directly in it. */
    commas: number;
};

export const QUOTES: ReadonlySet<TokenType> = new Set([
    "DoubleQuote",
    "TripleQuote",
    "SingleQuote",
    "TripleSingleQuote",
]);

const CLOSERS: Partial<Record<TokenType, readonly TokenType[]>> = {
    RightCurlyBrace: ["LeftCurlyBrace", "DollarLeftCurlyBrace"],
    RightSquareBracket: ["LeftSquareBracket"],
    RightParen: ["LeftParen"],
};

export function isString({ token }: Open): boolean {
    return QUOTES.has(token.type);
}

/**
 * Goes through the brackets and quotes before an offset.
 *
 * @param onClose Called with each pair that is closed, and the token that closes it
 * @returns The ones that are still open at the offset, from the outermost one
 */
export function findOpenBrackets(
    tokens: readonly Token[],
    offset: number,
    onClose?: (open: Open, close: Token) => void,
): Open[] {
    const stack: Open[] = [];
    const close = (index: number, token: Token): void => {
        const [open] = stack.splice(index);
        if (open !== undefined) {
            onClose?.(open, token);
        }
    };

    for (const [index, token] of tokens.entries()) {
        if (token.offset >= offset) {
            break;
        }
        const { type } = token;
        if (QUOTES.has(type)) {
            if (stack.at(-1)?.token.type === type) {
                close(stack.length - 1, token);
            } else {
                stack.push({ token, index, commas: 0 });
            }
        } else if (
            type === "LeftCurlyBrace" ||
            type === "DollarLeftCurlyBrace" ||
            type === "LeftSquareBracket" ||
            type === "LeftParen"
        ) {
            stack.push({ token, index, commas: 0 });
        } else if (type in CLOSERS) {
            const match = stack.findLastIndex((open) => CLOSERS[type]?.includes(open.token.type));
            if (match !== -1) {
                close(match, token);
            }
        } else if (type === "Comma") {
            const top = stack.at(-1);
            if (top !== undefined) {
                top.commas += 1;
            }
        } else if (type === "Newline") {
            // Only strings with three quotes can have line breaks.
            const string = stack.findIndex(
                (open) => open.token.type === "DoubleQuote" || open.token.type === "SingleQuote",
            );
            if (string !== -1) {
                stack.length = string;
            }
        }
    }
    return stack;
}

/** Every pair of brackets or quotes, in the order in which they are closed. */
export function findBracketPairs(tokens: readonly Token[]): { open: Token; close: Token }[] {
    const pairs: { open: Token; close: Token }[] = [];
    findOpenBrackets(tokens, Infinity, ({ token }, close) => {
        pairs.push({ open: token, close });
    });
    return pairs;
}
