import type { Token, TokenType } from "bconfjs/tooling";
import type { TextDocument } from "vscode-languageserver-textdocument";
import {
    CompletionItemKind,
    CompletionItemTag,
    InsertTextFormat,
    MarkupKind,
    type CompletionItem,
    type Range,
} from "vscode-languageserver/node";
import {
    BUILTIN_DIRECTIVES,
    BUILTIN_MODIFIERS,
    BUILTIN_TYPES,
    alternatives,
    formatPath,
    parseKeyPath,
    type Analysis,
    type BlockInfo,
    type FunctionDeclaration,
    type OpenDirective,
    type Segment,
    type Signature,
    type TypeInfo,
    type Value,
} from "@bconf/language-service";
import { summarize, summarizeType } from "./format.ts";
import { isString, scan, type Open } from "./scan.ts";
import { describeFunction, writeSignature } from "./signature.ts";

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
        const values = completeString(request, inner);
        return values.length > 0 ? values : completeReference(request, inner);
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

    const directive = analysis.directiveAt(offset);
    if (directive !== undefined) {
        return completeArgument(request, start, directive);
    }
    const previous = tokens.findLast(
        ({ type, offset: from, literal }) =>
            type !== "Comment" && type !== "EOF" && from + literal.length <= start,
    );
    if (isBeforeValue(previous, inner)) {
        return completeValue(request, start);
    }
    if (isBeforeStatement(previous)) {
        const keys = completeNewKeys(request, start);
        // Nearly anything can be a new key.
        return word === ""
            ? [...keys, ...completeVariables(request, start), ...completeDirectives(request, start)]
            : keys;
    }
    return [];
}

function completeValue(request: Request, start: number): CompletionItem[] {
    return [
        ...completeAllowed(request, start),
        ...completeVariables(request, start),
        ...completeModifiers(request, start),
    ];
}

function completeArgument(
    request: Request,
    start: number,
    { name, args, role }: OpenDirective,
): CompletionItem[] {
    const range = replace(request, start);
    switch (role) {
        case "kind":
            return ["modifier", "directive"].map((label) => ({
                label,
                kind: CompletionItemKind.Keyword,
                textEdit: { range, newText: label },
            }));
        case "type": {
            const types = [...BUILTIN_TYPES].map(([label, { description }]) => ({
                label,
                kind: CompletionItemKind.TypeParameter,
                documentation: { kind: MarkupKind.Markdown, value: description },
                textEdit: { range, newText: label },
                sortText: FIRST,
            }));
            return [...types, ...completeVariables(request, start)];
        }
        case "details":
            return completeVariables(request, start);
        case "name":
        case "separator":
            return [];
        default: {
            const signature = request.analysis.signatureOf("directive", name.slice(1));
            const hasMore =
                signature !== undefined &&
                (args.length < signature.parameters.length ||
                    signature.parameters.at(-1)?.isVariadic === true);
            return hasMore ? completeValue(request, start) : [];
        }
    }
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

/** Sorts an item before the ones without a `sortText`, which are sorted by their name. */
const FIRST = " ";

function tagsOf({ isDeprecated }: TypeInfo | Signature): CompletionItemTag[] {
    return isDeprecated === true ? [CompletionItemTag.Deprecated] : [];
}

/** Adds what a type says for people. */
function describeItem(type: TypeInfo): Partial<CompletionItem> {
    const { description } = type;
    return {
        tags: tagsOf(type),
        ...(description !== undefined && { documentation: description }),
    };
}

/** Completes the keys that a schema or type describes and that the block does not have yet. */
function completeNewKeys(request: Request, start: number): CompletionItem[] {
    const { analysis, document, offset } = request;
    const node = analysis.nodesAt(offset).findLast(({ type }) => type === "block");
    const value =
        (node?.type === "block" ? analysis.valueOf(node) : undefined) ?? analysis.get([]).value;
    const written = document.getText(replace(request, start));
    return completeDescribed(analysis.blockTypesAt(offset), replace(request, start), (name) => {
        // The word at the offset is a key as well.
        if (value.kind !== "block" || name === written) {
            return true;
        }
        const entry = value.get({ type: "key", name });
        // A block that is there can still get more keys, as in `a.b = 1`.
        return entry.exists !== "yes" || entry.value.kind === "block";
    });
}

/** Completes the keys that types describe, with the ones that are required first. */
function completeDescribed(
    types: readonly TypeInfo[],
    range: Range,
    isOffered: (name: string) => boolean,
): CompletionItem[] {
    const items = new Map<string, CompletionItem>();
    for (const { name, isOptional, type } of types
        .flatMap(alternatives)
        .flatMap(({ keys }) => keys)) {
        if (items.has(name) || !isOffered(name)) {
            continue;
        }
        const newText = formatPath([{ type: "key", name }]);
        items.set(name, {
            label: name,
            kind: CompletionItemKind.Property,
            detail: `${summarizeType(type)}${isOptional ? " (optional)" : ""}`,
            ...describeItem(type),
            filterText: newText,
            sortText: `${FIRST}${isOptional ? 1 : 0}${name}`,
            textEdit: { range, newText },
        });
    }
    return [...items.values()];
}

/** Completes the values that the types at the offset list. */
function completeAllowed(request: Request, start: number): CompletionItem[] {
    const range = replace(request, start);
    const items = new Map<string, CompletionItem>();
    for (const type of request.analysis.valueTypesAt(request.offset).flatMap(alternatives)) {
        for (const value of type.values ?? []) {
            const label =
                typeof value === "string" && type.kind !== "word" ? quoted(value) : String(value);
            items.set(label, {
                label,
                kind: CompletionItemKind.EnumMember,
                ...describeItem(type),
                sortText: FIRST + label,
                textEdit: { range, newText: label },
            });
        }
    }
    return [...items.values()];
}

/** Completes a string in quotes with the strings that its types list. */
function completeString(request: Request, quote: Open): CompletionItem[] {
    const { analysis, offset } = request;
    const start = quote.token.offset + quote.token.literal.length;
    const range = replace(request, start);
    const isRaw = isRawString(quote);
    // An edit cannot be in more than one line.
    if (range.start.line !== range.end.line) {
        return [];
    }
    return analysis
        .valueTypesAt(offset)
        .flatMap(alternatives)
        .flatMap((type) =>
            (type.values ?? []).flatMap((value) => {
                if (typeof value !== "string" || (isRaw && /['\n\r]/.test(value))) {
                    return [];
                }
                const newText = isRaw ? value : quoted(value).slice(1, -1);
                return [
                    {
                        label: value,
                        kind: CompletionItemKind.EnumMember,
                        ...describeItem(type),
                        filterText: newText,
                        textEdit: { range, newText },
                    },
                ];
            }),
        );
}

function isRawString({ token: { type } }: Open): boolean {
    return type === "SingleQuote" || type === "TripleSingleQuote";
}

/** @returns A string the way it is written in a document */
function quoted(text: string): string {
    return JSON.stringify(text).replaceAll("${", "\\${");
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
    return [...BUILTIN_MODIFIERS, ...declaredFunctions(analysis, "modifier")].map(
        ([name, signature]) => {
            const item: CompletionItem = {
                label: name,
                kind: CompletionItemKind.Function,
                detail: writeSignature(name, signature).label,
                documentation: {
                    kind: MarkupKind.Markdown,
                    value: describeFunction("modifier", name, signature),
                },
                tags: tagsOf(signature),
                textEdit: { range, newText: name },
            };
            if (hasSnippets && !isCall) {
                item.textEdit = { range, newText: `${name}($0)` };
                item.insertTextFormat = InsertTextFormat.Snippet;
                // The cursor is then between the parentheses.
                item.command = { title: "", command: "editor.action.triggerParameterHints" };
            }
            return item;
        },
    );
}

function completeDirectives(request: Request, start: number): CompletionItem[] {
    const range = replace(request, start);
    const builtin = BUILTIN_DIRECTIVES.map((name) => ({
        label: `@${name}`,
        kind: CompletionItemKind.Keyword,
        textEdit: { range, newText: `@${name}` },
    }));
    const declared = declaredFunctions(request.analysis, "directive").map(([name, signature]) => ({
        label: `@${name}`,
        kind: CompletionItemKind.Function,
        detail: writeSignature(`@${name}`, signature).label,
        documentation: {
            kind: MarkupKind.Markdown,
            value: describeFunction("directive", name, signature),
        },
        tags: tagsOf(signature),
        textEdit: { range, newText: `@${name}` },
    }));
    return [...builtin, ...declared];
}

/** @returns The names and signatures of the functions that are declared and not built in */
function declaredFunctions(
    { declarations }: Analysis,
    kind: FunctionDeclaration["type"],
): [string, Signature][] {
    const isBuiltin = (name: string): boolean =>
        kind === "modifier" ? BUILTIN_MODIFIERS.has(name) : BUILTIN_DIRECTIVES.includes(name);
    // The same function can be declared in more than one file.
    return [
        ...new Map(
            declarations
                .filter(({ type, name }) => type === kind && !isBuiltin(name))
                .map(({ name, signature }) => [name, signature]),
        ),
    ];
}

/** Completes the keys and variables of the block before a dot, and the keys that it can have. */
function completeMembers(request: Request, start: number): CompletionItem[] {
    const { analysis } = request;
    const dot = start - 1;
    const before = analysis.tokens.findLast(({ offset }) => offset < dot);
    if (before === undefined || !BEFORE_DOT.has(before.type)) {
        return [];
    }
    const occurrence = analysis.occurrenceAt(dot);
    if (occurrence?.range.to !== dot) {
        return [];
    }
    const { value } = occurrence.entry;
    const range = replace(request, start);
    const keys = value.kind === "block" ? completeKeys(value, range) : [];
    const known = new Set(keys.map(({ label }) => label));
    const types = analysis.typesOf(occurrence);
    return [...keys, ...completeDescribed(types, range, (name) => !known.has(name))];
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
    const isRaw = isRawString(quote);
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
