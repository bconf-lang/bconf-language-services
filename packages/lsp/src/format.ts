// Writes what the service finds as Markdown. Text from a document only ever ends up in code
// or escaped, because a viewer of Markdown would load the images that it names.

import type { Signature, TypeInfo } from "@bconf/language-service";

/** @returns A type in Markdown, with what it says for people */
export function describeType(type: TypeInfo): string {
    return [codeBlock(`@type ${type.toString()}`), ...describeForPeople(type)].join("\n\n");
}

export function describeForPeople({ description, isDeprecated }: TypeInfo): string[] {
    return [
        ...(isDeprecated ? ["**Deprecated**"] : []),
        ...(description === undefined ? [] : [escapeMarkdown(description)]),
    ];
}

/** @returns What a function does. The description of one that is declared is text from a document. */
export function describeFunction(
    { description, isDeprecated }: Signature,
    isBuiltin: boolean,
): string {
    const text = isBuiltin ? description : escapeMarkdown(description);
    return [isDeprecated ? "**Deprecated**" : "", text].filter((part) => part !== "").join("\n\n");
}

export function codeBlock(code: string): string {
    const fence = "`".repeat(Math.max(3, longestBackticks(code) + 1));
    return `${fence}bconf\n${code}\n${fence}`;
}

/** @returns Text that means nothing in Markdown */
export function escapeMarkdown(text: string): string {
    return text.replaceAll(/[\\`*_{}[\]<>()#+\-.!|~&=]/g, "\\$&");
}

export function link(label: string, url: string): string {
    const text = escapeMarkdown(label);
    const target = url.replaceAll(
        /[\s()<>\\]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    );
    return `[${text}](${target})`;
}

function longestBackticks(text: string): number {
    return Math.max(0, ...(text.match(/`+/g) ?? []).map(({ length }) => length));
}
