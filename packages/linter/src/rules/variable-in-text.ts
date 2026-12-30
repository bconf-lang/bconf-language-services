import type { Analysis, Fix, SyntaxNode } from "@bconf/language-service";
import { quoteForMessage, rangeOf } from "@bconf/language-service/utils";
import { isContainer, kindsOf } from "../helpers.ts";
import type { LintRule } from "../types.ts";

export const variableInText: LintRule = {
    severity: "warning",
    description:
        'A string that has the name of a variable, but not its value, such as `"Hello $name"` instead of `"Hello ${$name}"`, or `${$name}` in single quotes.',
    check(analysis) {
        if (analysis.hasSyntaxErrors) {
            return [];
        }
        const { source, tokens } = analysis;
        const found: { from: number; start: string; name: string }[] = [];
        // Most of the document is tokens, and this is much faster than `filter()`.
        for (const { type, literal, offset } of tokens) {
            if (type !== "Text" || !literal.includes("$")) {
                continue;
            }
            for (const match of literal.matchAll(/(\$\{\s*)?(\$[\p{L}\p{N}_-]+)/gu)) {
                const from = offset + match.index;
                const isEscaped = /[$\\]$|\\\$\{\s*$/.test(source.slice(from - 10, from));
                if (!isEscaped) {
                    found.push({ from, start: match[1] ?? "", name: match[2] as string });
                }
            }
        }
        if (found.length === 0) {
            return [];
        }
        const customCalls = new Set<SyntaxNode>(
            analysis.calls.filter(({ isBuiltin }) => !isBuiltin).map(({ node }) => node),
        );
        return found.flatMap(({ from, start, name }) => {
            const nameStart = from + start.length;
            if (analysis.variableAt(name, from) === undefined) {
                return [];
            }
            const nodes = analysis.nodesAt(nameStart);
            const string = nodes.findLast(({ type }) => type === "string");
            const isRaw = string?.type === "string" && string.isRaw;
            const isOnlyText = nodes.some(
                (node) =>
                    // `"$name" = 1` is a key like any other.
                    node.type === "keyPath" ||
                    customCalls.has(node) ||
                    (node.type === "modifier" && ["ref", "defined"].includes(node.name)) ||
                    (node.type === "directive" &&
                        ["@type", "@schema", "@declare"].includes(node.name)),
            );
            // `'$name'` says itself that it is text.
            if (isOnlyText || isRaw !== start.length > 0) {
                return [];
            }
            const range = { from, to: nameStart + name.length };
            return {
                reason: `${quoteForMessage(name)} is text here, not the variable`,
                range,
                related: [],
                fixes: (): Fix[] => {
                    if (string?.type !== "string") {
                        return [];
                    }
                    if (isRaw) {
                        return useDoubleQuotes(analysis, string);
                    }
                    if (!canEmbed(analysis, name, from)) {
                        return [];
                    }
                    const text = `\${${name}}`;
                    return [{ title: `Change to ${text}`, edits: [{ range, text }] }];
                },
            };
        });
    },
};

/** Whether a variable can be a part of a string, which a block or an array cannot. */
function canEmbed(analysis: Analysis, name: string, offset: number): boolean {
    const found = analysis.variableAt(name, offset);
    return found?.exists === "yes" && !isContainer(kindsOf(found.value));
}

/** @returns The fix that lets a string in single quotes insert the variables that it names */
function useDoubleQuotes(analysis: Analysis, string: { start: number; end?: number }): Fix[] {
    const { from, to } = rangeOf(string);
    const { source } = analysis;
    const width = source.startsWith("'''", from) ? 3 : 1;
    const content = source.slice(from + width, to - width);
    const isClosed = source.slice(to - width, to) === "'".repeat(width);
    // Double quotes read more than single ones.
    const isUnchanged =
        isClosed &&
        !/["\\]/.test(content) &&
        content
            .split("${")
            .slice(1)
            .every((part) => {
                const [, name] = /^\s*(\$[\p{L}\p{N}_-]+)\s*\}/u.exec(part) ?? [];
                return name !== undefined && canEmbed(analysis, name, from);
            });
    if (!isUnchanged) {
        return [];
    }
    const edits = [from, to - width].map((at) => ({
        range: { from: at, to: at + width },
        text: '"'.repeat(width),
    }));
    return [{ title: "Use double quotes", edits }];
}
