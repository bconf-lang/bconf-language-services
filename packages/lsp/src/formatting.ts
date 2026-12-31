import { findFormatEdits, type FormatOptions } from "@bconf/language-service/formatter";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { FormattingOptions, Range, TextEdit } from "vscode-languageserver/node";
import { toRange } from "./navigation.ts";

/**
 * Formats a document, or only the lines of a selection.
 *
 * @returns `null` if the document has a syntax error, which leaves it as it is
 */
export function formatDocument(
    document: TextDocument,
    { tabSize, insertSpaces }: FormattingOptions,
    options: FormatOptions,
    selection?: Range,
): TextEdit[] | null {
    const edits = findFormatEdits(document.getText(), {
        ...options,
        // The editor also indents what somebody writes, and both have to do the same.
        indent: insertSpaces ? tabSize : "tab",
    });
    if (edits === undefined) {
        return null;
    }
    const from = selection === undefined ? 0 : document.offsetAt(selection.start);
    // A selection that ends at the start of a line does not have that line in it.
    const to =
        selection === undefined
            ? Infinity
            : document.offsetAt(selection.end) - (selection.end.character === 0 ? 1 : 0);
    // The indentation of a line is in the edit that ends where its text starts.
    return edits
        .filter(({ range }) => from <= range.to && range.to <= to)
        .map(({ range, text }) => ({ range: toRange(range, document), newText: text }));
}
