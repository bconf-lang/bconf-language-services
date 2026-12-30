import { Lexer, Parser } from "bconfjs/tooling";
import { expect } from "vitest";
import { findFormatEdits, format, type FormatOptions } from "@bconf/formatter";

/** What a document is, without where it is. Fails if it is not valid. */
function parse(source: string): string {
    const { document } = new Parser(source).parse();
    return JSON.stringify(document.body, (key, value: unknown) =>
        key === "start" ? undefined : typeof value === "bigint" ? `${value}n` : value,
    );
}

function comments(source: string): string[] {
    return new Lexer(source)
        .tokenize()
        .tokens.filter(({ type }) => type === "Comment")
        .map(({ literal }) => literal.trimEnd());
}

export function isValid(source: string): boolean {
    try {
        parse(source);
        return true;
    } catch {
        return false;
    }
}

/** Checks everything that is true for each valid document, whatever the options are. */
export function checkFormat(source: string, options: FormatOptions): void {
    const about = `${JSON.stringify(source)} with ${JSON.stringify(options)}`;
    const edits = findFormatEdits(source, options)!;
    const result = format(source, options)!;
    const expected = parse(source);
    const read = (text: string): string => {
        try {
            return parse(text);
        } catch (error) {
            return `${String(error)} in ${JSON.stringify(text)}`;
        }
    };
    expect(read(result), about).toBe(expected);
    expect(comments(result), about).toEqual(comments(source));
    expect(format(result, options), about).toBe(result);

    let end = 0;
    for (const { range, text } of edits) {
        expect(range.from, about).toBeGreaterThanOrEqual(end);
        end = range.to;
        // Each of them leaves the document as it is by itself, which formatting some lines needs. Doing
        // this for all of a long document would take too long.
        if (source.length < 2000) {
            const single = source.slice(0, range.from) + text + source.slice(range.to);
            expect(read(single), about).toBe(expected);
        }
    }
}

export const EVERY_OPTION: readonly FormatOptions[] = [
    {},
    { splitStatements: "multiline", splitArrayItems: "multiline", leadingPipes: "multiline" },
    { splitArguments: "multiline", splitBranches: "multiline", alignComments: true },
    {
        indent: "tab",
        splitStatements: "always",
        splitArrayItems: "always",
        splitArguments: "always",
        splitBranches: "always",
        semicolons: "always",
        leadingPipes: "multiline",
    },
    {
        indent: 2,
        maxConsecutiveBlankLines: 0,
        splitStatements: "always",
        splitArrayItems: "always",
        splitArguments: "always",
        splitBranches: "always",
        semicolons: "preserve",
        trailingCommas: "preserve",
        commentSpacing: 2,
        alignComments: true,
    },
    {
        semicolons: "always",
        trailingCommas: "never",
        leadingPipes: "never",
        blockSpacing: false,
        arraySpacing: true,
        commentSpacing: 1,
    },
    { semicolons: "preserve", trailingCommas: "preserve", maxConsecutiveBlankLines: 3 },
];
