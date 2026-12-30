import {
    MarkupKind,
    type ParameterInformation,
    type SignatureHelp,
} from "vscode-languageserver/node";
import type { Analysis } from "@bconf/language-service";
import { findCallAt, writeSignature } from "@bconf/language-service/editor";
import { describeFunction } from "./format.ts";

/** Helps with the arguments of the function that the position is in. */
export function signatureHelp(analysis: Analysis, offset: number): SignatureHelp | null {
    const call = findCallAt(analysis, offset);
    if (call?.signature === undefined) {
        return null;
    }
    const { name, signature, isBuiltin, argument, parameter } = call;
    const { text, parameters } = writeSignature(name, signature);
    const marked = parameters.map(({ from, to }, index) => {
        const info: ParameterInformation = { label: [from, to] };
        const description = signature.parameters[index]?.type?.description;
        if (description !== undefined) {
            info.documentation = description;
        }
        return info;
    });
    return {
        signatures: [
            {
                label: text,
                parameters: marked,
                documentation: {
                    kind: MarkupKind.Markdown,
                    value: describeFunction(signature, isBuiltin),
                },
            },
        ],
        activeSignature: 0,
        // One that no parameter has marks none of them.
        activeParameter: parameter ?? argument,
    };
}
