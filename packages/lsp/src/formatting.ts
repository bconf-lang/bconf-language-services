import { format, type FormatOptions } from "@bconf/language-service/formatter";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { FormattingOptions, Range, TextEdit } from "vscode-languageserver/node";
import { toRange } from "./navigation.ts";

/**
 * Formats a document, or only the lines of a selection.
 *
 * @returns `null` if the document has a syntax error, which is reported as a problem already
 */
export function formatDocument(
    document: TextDocument,
    { tabSize, insertSpaces }: FormattingOptions,
    options: FormatOptions,
    selection?: Range,
): TextEdit[] | null {
    const result = format(
        document.getText(),
        // The editor also indents what somebody writes, and both have to do the same.
        { ...options, useTabs: !insertSpaces, indentWidth: tabSize },
        selection && {
            from: document.offsetAt(selection.start),
            to: document.offsetAt(selection.end),
        },
    );
    return result.status === "invalid"
        ? null
        : result.edits.map(({ range, text }) => ({
              range: toRange(range, document),
              newText: text,
          }));
}
