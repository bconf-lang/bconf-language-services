/**
 * @import {
 *   SourceLocation,
 *   Token
 * } from "bconfjs/tooling"
 * @import {
 *   Problem,
 *   Range
 * } from "./types.d.ts"
 */

import { Lexer, parseTokens } from "bconfjs/tooling";

/**
 * @param {string} source
 * @returns {Problem[]}
 */
export function findSyntaxProblems(source) {
    const lexed = new Lexer(source, { recover: true }).tokenize();
    const parsed = parseTokens(lexed.tokens, source, { recover: true });
    const tokens = new Map(lexed.tokens.map((token) => [token.offset, token]));

    return [...lexed.diagnostics, ...parsed.diagnostics]
        .map(({ severity, code, reason, loc, related = [] }) => ({
            severity,
            code,
            reason,
            range: rangeAt(loc, tokens),
            related: related.map((place) => ({
                reason: place.reason,
                range: rangeAt(place.loc, tokens),
            })),
        }))
        .toSorted((left, right) => left.range.from - right.range.from);
}

/**
 * Bconfjs only says where a problem starts, so this ends it with the token there.
 *
 * @param {SourceLocation | undefined} loc
 * @param {ReadonlyMap<number, Token>} tokens By offset
 * @returns {Range}
 */
function rangeAt(loc, tokens) {
    const from = loc?.offset ?? 0;
    const token = tokens.get(from);
    // A range over a line break would also mark the next line.
    const length = token === undefined || token.type === "Newline" ? 0 : token.literal.length;
    return { from, to: from + length };
}
