import type { TextDocument } from "vscode-languageserver-textdocument";
import {
    CompletionItemKind,
    CompletionItemTag,
    InsertTextFormat,
    MarkupKind,
    type CompletionItem,
} from "vscode-languageserver/node";
import type { Analysis } from "@bconf/language-service";
import {
    findCompletionsAt,
    summarizeType,
    summarizeValue,
    writeSignature,
    type Completion,
} from "@bconf/language-service/editor";
import { describeFunction } from "./format.ts";
import { toRange } from "./navigation.ts";

type Request = {
    analysis: Analysis;
    document: TextDocument;
    offset: number;
    /** Whether the editor can move the cursor to a place in what it inserts. */
    hasSnippets: boolean;
};

const KINDS: Record<Completion["kind"], CompletionItemKind> = {
    key: CompletionItemKind.Property,
    variable: CompletionItemKind.Variable,
    value: CompletionItemKind.EnumMember,
    modifier: CompletionItemKind.Function,
    directive: CompletionItemKind.Function,
    type: CompletionItemKind.TypeParameter,
    word: CompletionItemKind.Keyword,
};

export function complete({ analysis, document, offset, hasSnippets }: Request): CompletionItem[] {
    return findCompletionsAt(analysis, offset).flatMap((completion) => {
        const { kind, name, insert, isExpected, isRequired, isBuiltin, isDeprecated } = completion;
        const range = toRange(completion.range, document);
        // An edit cannot be in more than one line.
        if (range.start.line !== range.end.line) {
            return [];
        }
        const detail = writeDetail(completion);
        const item: CompletionItem = {
            label: name,
            kind: kind === "directive" && isBuiltin ? CompletionItemKind.Keyword : KINDS[kind],
            tags: isDeprecated ? [CompletionItemTag.Deprecated] : [],
            textEdit: { range, newText: insert },
            ...(detail !== undefined && { detail }),
            ...writeDocumentation(completion),
            ...(insert !== name && { filterText: insert }),
            // The items without one are sorted by their name, which never starts with a space.
            ...(isExpected && { sortText: ` ${isRequired === false ? 1 : 0}${name}` }),
        };
        // There may already be arguments, such as when the name is changed.
        if (kind === "modifier" && hasSnippets && analysis.source[offset] !== "(") {
            item.textEdit = { range, newText: `${insert}($0)` };
            item.insertTextFormat = InsertTextFormat.Snippet;
            // The cursor is then between the parentheses.
            item.command = { title: "", command: "editor.action.triggerParameterHints" };
        }
        return [item];
    });
}

/** @returns What a key or variable has, or how a function is called */
function writeDetail(completion: Completion): string | undefined {
    const { kind, name, entry, type, isRequired, signature } = completion;
    if (entry !== undefined) {
        const value = summarizeValue(entry.value);
        return entry.exists === "yes" ? value : `${value} (may not exist)`;
    }
    if (signature !== undefined) {
        return writeSignature(name, signature).text;
    }
    return kind === "key" && type !== undefined
        ? `${summarizeType(type)}${isRequired === false ? " (optional)" : ""}`
        : undefined;
}

function writeDocumentation({
    description,
    signature,
    isBuiltin,
}: Completion): Pick<CompletionItem, "documentation"> {
    if (signature !== undefined) {
        const value = describeFunction(signature, isBuiltin);
        return { documentation: { kind: MarkupKind.Markdown, value } };
    }
    if (description === undefined) {
        return {};
    }
    return {
        // A string is plain text.
        documentation: isBuiltin ? { kind: MarkupKind.Markdown, value: description } : description,
    };
}
