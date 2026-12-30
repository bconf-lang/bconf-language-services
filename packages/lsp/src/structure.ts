// The outline and the folding ranges, which only need the syntax.

import type { Expression, SpreadNode, Statement } from "bconfjs/tooling";
import type { TextDocument } from "vscode-languageserver-textdocument";
import {
    FoldingRangeKind,
    SymbolKind,
    type DocumentSymbol,
    type FoldingRange,
} from "vscode-languageserver/node";
import type { Analysis } from "@bconf/language-service";
import { findBracketPairs } from "@bconf/language-service/editor";
import { toRange } from "./navigation.ts";

const MAX_DETAIL = 60;

export function documentSymbols(analysis: Analysis, document: TextDocument): DocumentSymbol[] {
    return statementSymbols(analysis.document.body, document);
}

function statementSymbols(
    statements: readonly Statement[],
    document: TextDocument,
): DocumentSymbol[] {
    return statements.flatMap((statement) => {
        const { start, end = start } = statement;
        const range = toRange({ from: start, to: end }, document);

        if (statement.type === "directive") {
            const children = statement.args.flatMap((arg) =>
                arg.type === "block" ? statementSymbols(arg.body, document) : [],
            );
            if (children.length === 0) {
                return [];
            }
            const nameEnd = start + statement.name.length;
            return [
                {
                    name: statement.name,
                    kind: SymbolKind.Namespace,
                    range,
                    selectionRange: toRange({ from: start, to: nameEnd }, document),
                    children,
                },
            ];
        }
        if (statement.type !== "keyValue") {
            return [];
        }

        const { path, value } = statement;
        const selectionRange = toRange({ from: path.start, to: path.end ?? path.start }, document);
        const name = document.getText(selectionRange).trim();
        // Editors reject a symbol without a name.
        if (name === "") {
            return [];
        }
        const detail = value === null ? undefined : describe(value, document);
        return [
            {
                name,
                kind: name.startsWith("$") ? SymbolKind.Variable : symbolKind(value),
                range,
                selectionRange,
                ...(detail !== undefined && { detail }),
                children: value === null ? [] : valueSymbols(value, document),
            },
        ];
    });
}

function valueSymbols(value: Expression | SpreadNode, document: TextDocument): DocumentSymbol[] {
    if (value.type === "block") {
        return statementSymbols(value.body, document);
    }
    if (value.type !== "array") {
        return [];
    }
    // The blocks in an array have keys of their own.
    return value.values.flatMap((item, index) => {
        if (item.type !== "block") {
            return [];
        }
        const range = toRange({ from: item.start, to: item.end ?? item.start }, document);
        return [
            {
                name: `[${index}]`,
                kind: SymbolKind.Object,
                range,
                selectionRange: range,
                children: statementSymbols(item.body, document),
            },
        ];
    });
}

function symbolKind(value: Expression | null): SymbolKind {
    switch (value?.type) {
        case undefined:
        case "boolean":
            return SymbolKind.Boolean;
        case "block":
            return SymbolKind.Object;
        case "array":
            return SymbolKind.Array;
        case "string":
            return SymbolKind.String;
        case "int":
        case "float":
            return SymbolKind.Number;
        case "null":
            return SymbolKind.Null;
        default:
            return SymbolKind.Key;
    }
}

/** @returns The start of the value as it is written, unless it has symbols of its own */
function describe(value: Expression, document: TextDocument): string | undefined {
    if (value.type === "block" || value.type === "array") {
        return undefined;
    }
    const { start, end = start } = value;
    const [line = ""] = document.getText(toRange({ from: start, to: end }, document)).split("\n");
    return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL)}…` : line.trim();
}

/** Folds brackets, strings with several lines, and comments that follow each other. */
export function foldingRanges(analysis: Analysis, document: TextDocument): FoldingRange[] {
    const { tokens } = analysis;
    const lineAt = (offset: number): number => document.positionAt(offset).line;
    /** By the line where it starts, because editors only fold one range from a line. */
    const ranges = new Map<number, FoldingRange>();
    const add = (startLine: number, endLine: number, kind?: FoldingRangeKind): void => {
        if (endLine > startLine && endLine > (ranges.get(startLine)?.endLine ?? 0)) {
            ranges.set(startLine, { startLine, endLine, ...(kind !== undefined && { kind }) });
        }
    };

    // The line with the closing bracket stays visible.
    for (const { open, close } of findBracketPairs(tokens)) {
        add(lineAt(open.offset), lineAt(close.offset) - 1);
    }

    let first: number | undefined;
    let last = -1;
    for (const [index, { type, offset }] of tokens.entries()) {
        const before = tokens[index - 1]?.type;
        // A comment after something else on its line does not start or continue a group.
        if (type !== "Comment" || (before !== undefined && before !== "Newline")) {
            continue;
        }
        const line = lineAt(offset);
        if (first === undefined || line !== last + 1) {
            if (first !== undefined) {
                add(first, last, FoldingRangeKind.Comment);
            }
            first = line;
        }
        last = line;
    }
    if (first !== undefined) {
        add(first, last, FoldingRangeKind.Comment);
    }

    return [...ranges.values()].toSorted((left, right) => left.startLine - right.startLine);
}
