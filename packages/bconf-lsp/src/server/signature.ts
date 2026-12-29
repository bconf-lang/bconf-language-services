import type { TextDocument } from "vscode-languageserver-textdocument";
import {
    MarkupKind,
    type SignatureHelp,
    type SignatureInformation,
} from "vscode-languageserver/node";
import {
    BUILTIN_MODIFIERS,
    type Analysis,
    type Kind,
    type Parameter,
    type Signature,
} from "../service/index.ts";
import { scan } from "./scan.ts";

/** How many kinds there are, which together are written as `any`. */
const KIND_COUNT = 7;

/** Writes a signature the way the spec does, such as `env(name: string, fallback?: string): string`. */
export function writeSignature(name: string, signature: Signature): SignatureInformation {
    const parameters = signature.parameters.map(writeParameter);
    let label = `${name}(`;
    const offsets = parameters.map((parameter, index) => {
        label += index === 0 ? "" : ", ";
        const start = label.length;
        label += parameter;
        return { label: [start, label.length] as [number, number] };
    });
    return { label: `${label}): ${writeKinds(signature.returns)}`, parameters: offsets };
}

function writeParameter({ name, kinds, isOptional, isVariadic }: Parameter): string {
    return `${isVariadic ? "..." : ""}${name}${isOptional ? "?" : ""}: ${writeKinds(kinds)}`;
}

function writeKinds(kinds: readonly Kind[]): string {
    return kinds.length === KIND_COUNT ? "any" : kinds.join(" | ");
}

/** Helps with the arguments of the built-in modifier that the position is in. */
export function signatureHelp(
    analysis: Analysis,
    document: TextDocument,
    offset: number,
): SignatureHelp | null {
    const { tokens } = analysis;
    const call = scan(tokens, offset).findLast(({ token }) => token.type === "LeftParen");
    const name = call === undefined ? undefined : tokens[call.index - 1];
    if (call === undefined || name?.type !== "Identifier") {
        return null;
    }
    const signature = BUILTIN_MODIFIERS.get(name.literal);
    if (signature === undefined) {
        return null;
    }

    const { parameters } = signature;
    const last = parameters.length - 1;
    const activeParameter = parameters[last]?.isVariadic
        ? Math.min(call.commas, last)
        : call.commas;
    return {
        signatures: [
            {
                ...writeSignature(name.literal, signature),
                documentation: { kind: MarkupKind.Markdown, value: signature.description },
            },
        ],
        activeSignature: 0,
        activeParameter,
    };
}
