// Writes what the service finds as Markdown. Text from a document only ever ends up in code
// or escaped, because a viewer of Markdown would load the images that it names.

import {
    writeValue,
    type Entry,
    type Kind,
    type Signature,
    type TypeInfo,
} from "@bconf/language-service";

const ARTICLES: Record<Kind, string> = {
    string: "a string",
    int: "an int",
    float: "a float",
    boolean: "a boolean",
    null: "`null`",
    array: "an array",
    block: "a block",
};

/** @returns What a value can be, such as `a string or an int`, or `undefined` if it can be anything */
export function describeKinds(kinds: readonly Kind[]): string | undefined {
    if (kinds.length === 0 || kinds.length === Object.keys(ARTICLES).length) {
        return undefined;
    }
    const names = kinds.map((kind) => ARTICLES[kind]);
    const last = names.pop();
    return names.length === 0 ? last : `${names.join(", ")} or ${last}`;
}

/** @returns A code block with a name and its value, and what else there is to say about it */
export function describeEntry(name: string, { exists, value }: Entry): string {
    const notes: string[] = [];
    let code = name;
    if (value.kind === "unknown") {
        const kinds = describeKinds(value.kinds);
        notes.push(kinds === undefined ? "Unknown value." : `Unknown value: ${kinds}.`);
    } else {
        code = `${name} = ${writeValue(value)}`;
    }
    if (exists === "maybe") {
        notes.push("It may not exist.");
    }
    return [codeBlock(code), ...notes].join("\n\n");
}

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

/** @returns The first line of the text as code, cut off if it is long */
export function codeSpan(text: string): string {
    const [first = "", ...rest] = text.split(/\r\n|\r|\n/);
    const short = first.length > 80 ? `${first.slice(0, 80)}…` : first;
    const code = rest.length > 0 && short === first ? `${short} …` : short;
    const fence = "`".repeat(longestBackticks(code) + 1);
    const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
    return `${fence}${pad}${code}${pad}${fence}`;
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
