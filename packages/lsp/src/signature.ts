import type { TextDocument } from "vscode-languageserver-textdocument";
import {
    MarkupKind,
    type Hover,
    type ParameterInformation,
    type SignatureHelp,
    type SignatureInformation,
} from "vscode-languageserver/node";
import {
    BUILTIN_MODIFIERS,
    type Analysis,
    type FunctionDeclaration,
    type Kind,
    type Parameter,
    type Signature,
    type TypeInfo,
} from "@bconf/language-service";
import { codeBlock, escapeMarkdown, summarizeType } from "./format.ts";
import { scan } from "./scan.ts";

/** How many kinds there are, which together are written as `any`. */
const KIND_COUNT = 7;

type Functions = FunctionDeclaration["type"];

/** Writes a signature the way the spec does, such as `env(name: string, fallback?: string): string`. */
export function writeSignature(name: string, signature: Signature): SignatureInformation {
    const parameters = signature.parameters.map(writeParameter);
    let label = `${name}(`;
    const offsets = parameters.map((parameter, index) => {
        label += index === 0 ? "" : ", ";
        const start = label.length;
        label += parameter;
        const info: ParameterInformation = { label: [start, label.length] };
        const description = signature.parameters[index]?.type?.description;
        if (description !== undefined) {
            info.documentation = description;
        }
        return info;
    });
    const returns = writeTypeOrKinds(signature.returnType, signature.returns);
    return { label: `${label}): ${returns}`, parameters: offsets };
}

function writeParameter({ name, kinds, type, isOptional, isVariadic }: Parameter): string {
    const optional = isOptional ? "?" : "";
    return `${isVariadic ? "..." : ""}${name}${optional}: ${writeTypeOrKinds(type, kinds)}`;
}

function writeTypeOrKinds(type: TypeInfo | undefined, kinds: readonly Kind[]): string {
    if (type !== undefined) {
        return summarizeType(type);
    }
    return kinds.length === KIND_COUNT ? "any" : kinds.join(" | ");
}

/** @returns What a function does, in Markdown */
export function describeFunction(
    type: Functions,
    name: string,
    { description, isDeprecated }: Signature,
): string {
    // The description in a declaration is text from a document.
    const isBuiltin = type === "modifier" && BUILTIN_MODIFIERS.has(name);
    const text = isBuiltin ? description : escapeMarkdown(description);
    return [isDeprecated ? "**Deprecated**" : "", text].filter((part) => part !== "").join("\n\n");
}

/** Shows the signature of a function on its name. */
export function hoverFunction(
    analysis: Analysis,
    document: TextDocument,
    offset: number,
): Hover | null {
    const node = analysis
        .nodesAt(offset)
        .findLast(({ type }) => type === "modifier" || type === "directive");
    if (
        (node?.type !== "modifier" && node?.type !== "directive") ||
        offset >= node.start + node.name.length
    ) {
        return null;
    }
    const signature = analysis.signatureOf(node.type, node.name.replace(/^@/, ""));
    if (signature === undefined) {
        return null;
    }
    const code = codeBlock(writeSignature(node.name, signature).label);
    const text = describeFunction(node.type, node.name, signature);
    return {
        contents: { kind: MarkupKind.Markdown, value: `${code}\n\n${text}`.trimEnd() },
        range: {
            start: document.positionAt(node.start),
            end: document.positionAt(node.start + node.name.length),
        },
    };
}

/** Helps with the arguments of the function that the position is in. */
export function signatureHelp(
    analysis: Analysis,
    document: TextDocument,
    offset: number,
): SignatureHelp | null {
    const call = callAt(analysis, offset);
    const signature = call && analysis.signatureOf(call.type, call.name.replace(/^@/, ""));
    if (call === undefined || signature === undefined) {
        return null;
    }
    const { type, name, index } = call;

    const { parameters } = signature;
    const last = parameters.length - 1;
    const activeParameter = parameters[last]?.isVariadic ? Math.min(index, last) : index;
    return {
        signatures: [
            {
                ...writeSignature(name, signature),
                documentation: {
                    kind: MarkupKind.Markdown,
                    value: describeFunction(type, name, signature),
                },
            },
        ],
        activeSignature: 0,
        activeParameter,
    };
}

/** @returns The function that an argument at an offset is for, and which argument it is */
function callAt(
    analysis: Analysis,
    offset: number,
): { type: Functions; name: string; index: number } | undefined {
    const directive = analysis.directiveAt(offset);
    if (directive !== undefined) {
        return { type: "directive", name: directive.name, index: directive.args.length };
    }
    const { tokens } = analysis;
    const paren = scan(tokens, offset).findLast(({ token }) => token.type === "LeftParen");
    const name = paren && tokens[paren.index - 1];
    return paren !== undefined && name?.type === "Identifier"
        ? { type: "modifier", name: name.literal, index: paren.commas }
        : undefined;
}
