import type { Problem } from "@bconf/language-service";
import type { LintProblem } from "@bconf/linter";
import {
    CodeActionKind,
    type CodeAction,
    type CodeActionContext,
    type Range,
} from "vscode-languageserver";
import type { TextDocument } from "vscode-languageserver-textdocument";
import { toRange } from "./navigation.ts";

/** @returns Whether an editor asks for quick fixes, and not only for something else */
export function wantsFixes({ only }: CodeActionContext): boolean {
    return only?.some((kind) => kind === "" || kind === CodeActionKind.QuickFix) ?? true;
}

/** What could be written instead, for each of the problems that an editor asks about. */
export function fixActions(
    problems: readonly (Problem | LintProblem)[],
    document: TextDocument,
    { diagnostics }: CodeActionContext,
): CodeAction[] {
    const asked = new Map(
        diagnostics
            .filter(({ source }) => source === "bconf")
            .map((diagnostic) => [keyOf(diagnostic.code, diagnostic.range), diagnostic]),
    );
    if (asked.size === 0) {
        return [];
    }
    return problems.flatMap(({ code, range, fixes = [] }) => {
        const diagnostic =
            fixes.length === 0 ? undefined : asked.get(keyOf(code, toRange(range, document)));
        return diagnostic === undefined
            ? []
            : fixes.map(({ title, edits }) => ({
                  title,
                  kind: CodeActionKind.QuickFix,
                  diagnostics: [diagnostic],
                  edit: {
                      changes: {
                          [document.uri]: edits.map(({ range: place, text }) => ({
                              range: toRange(place, document),
                              newText: text,
                          })),
                      },
                  },
              }));
    });
}

function keyOf(code: string | number | undefined, { start, end }: Range): string {
    return [code, start.line, start.character, end.line, end.character].join(" ");
}
