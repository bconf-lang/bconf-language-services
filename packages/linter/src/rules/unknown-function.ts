import type { Analysis, Call, Fix } from "@bconf/language-service";
import {
    BUILTIN_DIRECTIVES,
    BUILTIN_MODIFIERS,
    findIntendedName,
    quoteForMessage,
} from "@bconf/language-service/utils";
import { lineBreakOf } from "../helpers.ts";
import type { LintRule } from "../types.ts";

/** How many different names are compared with the ones that exist. */
const MAX_SUGGESTIONS = 100;

export const unknownFunction: LintRule = {
    severity: "warning",
    description:
        "A modifier or directive that is neither built in nor declared with `@declare`, such as `lowr()` instead of `lower()`. The application may still provide it.",
    check(analysis) {
        const unknown = analysis.calls.filter(
            ({ node, isBuiltin, isReached }) =>
                !isBuiltin &&
                isReached !== "no" &&
                analysis.signatureOf(node.type, bareName(node)) === undefined,
        );
        // A file that is not known can declare it.
        if (unknown.length === 0 || analysis.hasUnknownImports) {
            return [];
        }
        const functions = {
            modifier: [...BUILTIN_MODIFIERS.keys()],
            directive: BUILTIN_DIRECTIVES.map((name) => `@${name}`),
        };
        for (const { type, name } of analysis.declarations) {
            functions[type].push(type === "directive" ? `@${name}` : name);
        }
        /** What was probably meant with each name. */
        const intended = new Map<string, string | undefined>();
        return unknown.map(({ node }) => {
            const { type, name, start } = node;
            if (!intended.has(name) && intended.size < MAX_SUGGESTIONS) {
                intended.set(name, findIntendedName(name, functions[type]));
            }
            const similar = intended.get(name);
            const range = { from: start, to: start + name.length };
            const advice = similar && { advice: `Did you mean ${quoteForMessage(similar)}?` };
            return Object.assign({}, advice, {
                reason: `Unknown ${type} ${quoteForMessage(name)}`,
                range,
                related: [],
                fixes: (): Fix[] => [
                    ...(similar === undefined
                        ? []
                        : [{ title: `Change to ${similar}`, edits: [{ range, text: similar }] }]),
                    ...(/^[\p{L}\p{N}_-]+$/u.test(bareName(node))
                        ? [declareFunction(analysis, node)]
                        : []),
                ],
            });
        });
    },
};

function bareName({ type, name }: Call["node"]): string {
    return type === "directive" ? name.slice(1) : name;
}

/** @returns A fix that declares a function in the way that the document calls it */
function declareFunction(analysis: Analysis, node: Call["node"]): Fix {
    const { source, document } = analysis;
    const line = `@declare ${node.type} ${bareName(node)}${writeUsage(analysis, node)}`;
    const title = `Declare ${node.name}`;
    const [first] = document.body;
    // The version of the file is said first.
    if (first?.type !== "directive" || first.name !== "@bconf") {
        const text = `${line}${lineBreakOf(source)}`;
        return { title, edits: [{ range: { from: 0, to: 0 }, text }] };
    }
    const found = source.indexOf("\n", first.end ?? first.start);
    const end = found === -1 ? source.length : found;
    const text = `\n${line}${source[end - 1] === "\r" ? "\r" : ""}`;
    return { title, edits: [{ range: { from: end, to: end }, text }] };
}

/** @returns The details and contents of a declaration, which are none if it takes nothing */
function writeUsage(analysis: Analysis, { type, name }: Call["node"]): string {
    const calls = analysis.calls.filter(({ node }) => node.name === name);
    const args = calls.flatMap<{ type: string; value?: unknown }>(({ node }) => node.args);
    const isStatement = ({ node }: Call): boolean => {
        const outer = analysis.nodesAt(node.start).at(-2)?.type;
        return outer === "doc" || outer === "block";
    };

    let detail = "";
    // Only the result of a directive can be left unused.
    if (type === "directive" && calls.some(isStatement)) {
        detail = calls.every(isStatement) ? "returns = @type void" : "discardable = true";
    }
    const details = detail === "" ? "{}" : `{ ${detail} }`;
    if (args.length > 0) {
        const hasWords = args.some((arg) => arg.type === "word" && arg.value === null);
        return ` : ${details} : ${hasWords ? "(@type word | @type any)" : "any"}`;
    }
    return detail === "" ? "" : ` : ${details}`;
}
