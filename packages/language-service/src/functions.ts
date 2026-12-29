// Which function is at a position, and which argument of a call a position is in.

import { scan } from "./brackets.ts";
import { BUILTIN_MODIFIERS } from "./builtins.ts";
import { BUILTIN_DIRECTIVES } from "./directives.ts";
import type { Analysis, FunctionDeclaration, FunctionName, OpenCall } from "./types.ts";

type FunctionType = FunctionDeclaration["type"];

export function isBuiltin(type: FunctionType, name: string): boolean {
    return type === "modifier" ? BUILTIN_MODIFIERS.has(name) : BUILTIN_DIRECTIVES.includes(name);
}

/** Finds the function whose name is at an offset. */
export function findFunction(analysis: Analysis, offset: number): FunctionName | undefined {
    const node = analysis
        .nodesAt(offset)
        .findLast(({ type }) => type === "modifier" || type === "directive");
    if (node?.type !== "modifier" && node?.type !== "directive") {
        return undefined;
    }
    const found = toFunctionName(analysis, node.type, node.name, node.start);
    return offset <= found.range.to ? found : undefined;
}

/** Finds the innermost call that an argument at an offset is for. */
export function findCall(analysis: Analysis, offset: number): OpenCall | undefined {
    const directive = analysis.directiveAt(offset);
    if (directive !== undefined) {
        const { name, start, args } = directive;
        return toCall(toFunctionName(analysis, "directive", name, start), args.length);
    }
    const { tokens } = analysis;
    const paren = scan(tokens, offset).findLast(({ token }) => token.type === "LeftParen");
    const name = paren && tokens[paren.index - 1];
    return paren !== undefined && name?.type === "Identifier"
        ? toCall(toFunctionName(analysis, "modifier", name.literal, name.offset), paren.commas)
        : undefined;
}

function toCall(name: FunctionName, argument: number): OpenCall {
    const parameters = name.signature?.parameters ?? [];
    const last = parameters.length - 1;
    const index = parameters[last]?.isVariadic === true ? Math.min(argument, last) : argument;
    return { ...name, argument, parameter: index <= last ? index : undefined };
}

function toFunctionName(
    analysis: Analysis,
    type: FunctionType,
    name: string,
    start: number,
): FunctionName {
    const bare = name.replace(/^@/, "");
    return {
        type,
        name,
        range: { from: start, to: start + name.length },
        signature: analysis.signatureOf(type, bare),
        isBuiltin: isBuiltin(type, bare),
    };
}
