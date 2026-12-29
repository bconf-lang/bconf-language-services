/**
 * @import {
 *   Diagnostic,
 *   DocumentNode,
 *   KeyComponent,
 *   Token
 * } from "bconfjs/tooling"
 * @import {
 *   Problem,
 *   Range,
 *   Segment
 * } from "./types.d.ts"
 */

import { Lexer, parseTokens } from "bconfjs/tooling";

/** A name of a key or variable, wherever it is. */
const NAME = /\$?[^\s"#$'(),./:;<=>?@[\\\]`{|}]+/g;

/** The syntax of one version of a file. */
export class Syntax {
    /** @type {string} */ source;
    /** @type {readonly Token[]} */ tokens;
    /** @type {DocumentNode} */ document;
    /** @type {readonly Problem[]} */ problems;
    /** @type {Set<number>} Offsets just after text that something unexpected follows */
    #interruptions = new Set();
    /** @type {Map<string, number> | undefined} */ #mentions;

    /** @param {string} source */
    constructor(source) {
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

    /** @returns {boolean} */
    get hasErrors() {
        return this.problems.length > 0;
    }

    /**
     * Whether something that could not be parsed follows directly. The parser leaves it out, so
     * what comes before it may not mean what it seems to.
     *
     * @param {{ end?: number }} node
     * @returns {boolean}
     */
    isInterrupted({ end = 0 }) {
        return this.#interruptions.has(end);
    }

    /**
     * @param {string} name
     * @returns {number} How often a name is written in the file, also in text that is not valid,
     *   such as a string that is never closed
     */
    countMentions(name) {
        if (this.#mentions === undefined) {
            this.#mentions = new Map();
            for (const [mention] of this.source.matchAll(NAME)) {
                this.#mentions.set(mention, (this.#mentions.get(mention) ?? 0) + 1);
            }
        }
        return this.#mentions.get(name) ?? 0;
    }
}

/**
 * @param {string} source
 * @returns {Problem[]}
 */
export function findSyntaxProblems(source) {
    return [...new Syntax(source).problems];
}

/**
 * @param {readonly Diagnostic[]} diagnostics
 * @param {readonly Token[]} tokens
 * @returns {Problem[]}
 */
function toProblems(diagnostics, tokens) {
    if (diagnostics.length === 0) {
        return [];
    }
    const byOffset = new Map(tokens.map((token) => [token.offset, token]));

    /**
     * Bconfjs only says where a problem starts, so this ends it with the token there.
     *
     * @param {number} from
     * @returns {Range}
     */
    const rangeAt = (from) => {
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
 * @param {string} text
 * @param {number} offset Where the path starts in the document
 * @returns {KeyComponent[] | undefined} `undefined` if it is not a valid key path
 */
export function parseKeyPath(text, offset) {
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
    segments.forEach((segment) => move(segment, offset));
    return segments;
}

/**
 * Moves a node and everything in it.
 *
 * @param {object} node
 * @param {number} offset
 * @returns {void}
 */
function move(node, offset) {
    /** @type {[string, unknown][]} */
    const entries = Object.entries(node);
    for (const [name, value] of entries) {
        if (typeof value === "object" && value !== null) {
            move(value, offset);
        } else if (name === "start" || name === "end") {
            Object.assign(node, { [name]: Number(value) + offset });
        }
    }
}

/**
 * @param {{ start: number; end?: number }} node
 * @returns {Range}
 */
export function rangeOf({ start, end = start }) {
    return { from: start, to: end };
}

/**
 * Writes a path the way it is written in a document.
 *
 * @param {readonly Segment[]} path
 * @returns {string}
 */
export function formatPath(path) {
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

/** @type {Record<string, string>} */
const ESCAPES = { "\\": "\\\\", "`": "\\`", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

/**
 * Quotes text for a message, in the same way as `bconfjs`.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function quote(text) {
    const escaped = String(text).replaceAll(
        // oxlint-disable-next-line no-control-regex -- these are what it escapes
        /[\\`\u0000-\u001f\u007f-\u009f]/g,
        (char) => ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    return `\`${escaped}\``;
}
