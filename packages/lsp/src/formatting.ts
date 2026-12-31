import { Formatter, type FormatOptions } from "@bconf/language-service/formatter";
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
    const formatter = new Formatter({
        ...options,
        // The editor also indents what somebody writes, and both have to do the same.
        useTabs: !insertSpaces,
        indentWidth: tabSize,
    });
    const result = formatter.findEdits(
        document.getText(),
        selection && {
            from: document.offsetAt(selection.start),
            to: document.offsetAt(selection.end),
        },
    );
    return result.status === "error"
        ? null
        : result.edits.map(({ range, text }) => ({
              range: toRange(range, document),
              newText: text,
          }));
}
