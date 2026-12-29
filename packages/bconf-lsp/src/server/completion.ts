import type { Token, TokenType } from "bconfjs/tooling";
import type { TextDocument } from "vscode-languageserver-textdocument";
import {
    CompletionItemKind,
    InsertTextFormat,
    MarkupKind,
    type CompletionItem,
    type Range,
} from "vscode-languageserver/node";
import {
    BUILTIN_DIRECTIVES,
    BUILTIN_MODIFIERS,
    formatPath,
    parseKeyPath,
    type Analysis,
    type BlockInfo,
    type Segment,
    type Value,
} from "../service/index.ts";
import { summarize } from "./format.ts";
import { isString, scan, type Open } from "./scan.ts";
import { writeSignature } from "./signature.ts";

/** The name that is being written, with its `$` or `@`. */
const WORD = /[$@]?[\p{L}\p{N}_-]*$/u;

/** What a value can follow. */
const BEFORE_VALUE: ReadonlySet<TokenType> = new Set([
    "AssignOp",
    "ConditionalAssignmentOp",
    "LeftParen",
    "LeftSquareBracket",
    "DollarLeftCurlyBrace",
    "Arrow",
    "Pipe",
    "Spread",
]);

/** What a dot can follow so that it is a part of a path, and not of a number. */
const BEFORE_DOT: ReadonlySet<TokenType> = new Set([
    "Identifier",
    "Variable",
    "RightSquareBracket",
    "DoubleQuote",
    "SingleQuote",
]);

type Request = {
    analysis: Analysis;
    document: TextDocument;
    offset: number;
    /** Whether the editor can move the cursor to a place in what it inserts. */
    hasSnippets: boolean;
};

export function complete(request: Request): CompletionItem[] {
    const { analysis, offset } = request;
    const { tokens, source } = analysis;
    const isInComment = tokens.some(
        (token) =>
            token.type === "Comment" &&
            token.offset < offset &&
            offset <= token.offset + token.literal.length,
    );
    if (isInComment) {
        return [];
    }

    const open = scan(tokens, offset);
    const inner = open.at(-1);
    if (inner !== undefined && isString(inner)) {
        return completeReference(request, inner);
    }

    const [word = ""] = WORD.exec(source.slice(0, offset)) ?? [];
    const start = offset - word.length;
    if (source[start - 1] === "." && source[start - 2] !== ".") {
        return completeMembers(request, start);
    }
    if (word.startsWith("@")) {
        return completeDirectives(request, start);
    }
    if (word.startsWith("$")) {
        return completeVariables(request, start);
    }

    const previous = tokens.findLast(
        ({ type, offset: from, literal }) =>
            type !== "Comment" && type !== "EOF" && from + literal.length <= start,
    );
    if (isBeforeValue(previous, inner)) {
        return [...completeVariables(request, start), ...completeModifiers(request, start)];
    }
    // At the start of a statement, where nearly anything can be a new key.
    if (word === "" && isBeforeStatement(previous)) {
        return [...completeVariables(request, start), ...completeDirectives(request, start)];
    }
    return [];
}

function isBeforeValue(previous: Token | undefined, inner: Open | undefined): boolean {
    if (previous === undefined) {
        return false;
    }
    const isInList = inner?.token.type === "LeftParen" || inner?.token.type === "LeftSquareBracket";
    return (
        BEFORE_VALUE.has(previous.type) ||
        (isInList && (previous.type === "Comma" || previous.type === "Newline"))
    );
}

function isBeforeStatement(previous: Token | undefined): boolean {
    return (
        previous === undefined ||
        previous.type === "Newline" ||
        previous.type === "Semicolon" ||
        previous.type === "LeftCurlyBrace" ||
        previous.type === "Comma"
    );
}

/** @returns The range that an item replaces */
function replace({ document, offset }: Request, start: number): Range {
    return { start: document.positionAt(start), end: document.positionAt(offset) };
}

function completeVariables(request: Request, start: number): CompletionItem[] {
    const range = replace(request, start);
    return [...request.analysis.variablesAt(start)].map(([name, { exists, value }]) => ({
        label: name,
        kind: CompletionItemKind.Variable,
        detail: exists === "yes" ? summarize(value) : `${summarize(value)} (may not exist)`,
        textEdit: { range, newText: name },
    }));
}

function completeModifiers(request: Request, start: number): CompletionItem[] {
    const { hasSnippets, analysis, offset } = request;
    const range = replace(request, start);
    // There may already be arguments, such as when the name is changed.
    const isCall = analysis.source[offset] === "(";
    return [...BUILTIN_MODIFIERS].map(([name, signature]) => {
        const item: CompletionItem = {
            label: name,
            kind: CompletionItemKind.Function,
            detail: writeSignature(name, signature).label,
            documentation: { kind: MarkupKind.Markdown, value: signature.description },
            textEdit: { range, newText: name },
        };
        if (hasSnippets && !isCall) {
            item.textEdit = { range, newText: `${name}($0)` };
            item.insertTextFormat = InsertTextFormat.Snippet;
            // The cursor is then between the parentheses.
            item.command = { title: "", command: "editor.action.triggerParameterHints" };
        }
        return item;
    });
}

function completeDirectives(request: Request, start: number): CompletionItem[] {
    const range = replace(request, start);
    return [...BUILTIN_DIRECTIVES].map((name) => ({
        label: `@${name}`,
        kind: CompletionItemKind.Keyword,
        textEdit: { range, newText: `@${name}` },
    }));
}

/** Completes the keys and variables of the block before a dot. */
function completeMembers(request: Request, start: number): CompletionItem[] {
    const { analysis } = request;
    const dot = start - 1;
    const before = analysis.tokens.findLast(({ offset }) => offset < dot);
    if (before === undefined || !BEFORE_DOT.has(before.type)) {
        return [];
    }
    const occurrence = analysis.occurrenceAt(dot);
    const value = occurrence?.range.to === dot ? occurrence.entry.value : undefined;
    return value?.kind === "block" ? completeKeys(value, replace(request, start)) : [];
}

/** @param escape Turns a name into what has to be written, which is more in a string */
function completeKeys(
    block: BlockInfo,
    range: Range,
    escape: (name: string) => string = (name) => name,
): CompletionItem[] {
    const segments: Segment[] = [
        ...block.keys().map((name): Segment => ({ type: "key", name })),
        ...block.variables().map((name): Segment => ({ type: "variable", name })),
    ];
    return segments.flatMap((segment) => {
        if (segment.type === "index") {
            return [];
        }
        const { exists, value } = block.get(segment);
        const written = escape(formatPath([segment]));
        return [
            {
                label: segment.name,
                kind:
                    segment.type === "variable"
                        ? CompletionItemKind.Variable
                        : CompletionItemKind.Property,
                detail: exists === "yes" ? summarize(value) : `${summarize(value)} (may not exist)`,
                filterText: written,
                textEdit: { range, newText: written },
            },
        ];
    });
}

/** Completes the key path in `ref()` and `defined()`, which starts at the root of the document. */
function completeReference(request: Request, quote: Open): CompletionItem[] {
    const { analysis, offset } = request;
    const { tokens, source } = analysis;
    const [paren, name] = [tokens[quote.index - 1], tokens[quote.index - 2]];
    if (paren?.type !== "LeftParen" || (name?.literal !== "ref" && name?.literal !== "defined")) {
        return [];
    }
    const text = source.slice(quote.token.offset + quote.token.literal.length, offset);
    const dot = text.lastIndexOf(".");
    const word = text.slice(dot + 1);
    // Anything else, such as `[` or `${`, is not a name that is being written.
    if (!/^\$?[\p{L}\p{N}_-]*$/u.test(word)) {
        return [];
    }
    const block =
        dot === -1 ? analysis.rootAt(offset) : blockAt(analysis, offset, text.slice(0, dot));
    if (block === undefined) {
        return [];
    }
    const isRaw = quote.token.type === "SingleQuote" || quote.token.type === "TripleSingleQuote";
    return completeKeys(block, replace(request, offset - word.length), (key) =>
        isRaw ? key : key.replaceAll(/[\\"]/g, "\\$&"),
    );
}

/** @returns The block at a key path, if there certainly is or may be one */
function blockAt(analysis: Analysis, offset: number, path: string): BlockInfo | undefined {
    let value: Value = analysis.rootAt(offset);
    for (const node of parseKeyPath(path, 0) ?? [undefined]) {
        if (node?.type === "indexKey" && value.kind === "array") {
            value = value.get(node.index).value;
            continue;
        }
        let segment: Segment | undefined;
        if (node?.type === "identifier") {
            segment = { type: "key", name: node.name };
        } else if (node?.type === "variableKey") {
            segment = { type: "variable", name: node.name };
        } else if (node?.type === "string" && node.chunks.length === 1) {
            const [chunk] = node.chunks;
            if (chunk?.type === "textChunk") {
                segment = { type: "key", name: chunk.text };
            }
        }
        if (segment === undefined || value.kind !== "block") {
            return undefined;
        }
        value = value.get(segment).value;
    }
    return value.kind === "block" ? value : undefined;
}
