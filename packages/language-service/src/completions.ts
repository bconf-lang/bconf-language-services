// What can be written at a position. The tokens say what is around it, because text that is still
// being written often has no useful syntax tree.

import type { Token, TokenType } from "bconfjs/tooling";
import { isString, scan, type Open } from "./brackets.ts";
import { BUILTIN_MODIFIERS } from "./builtins.ts";
import { BUILTIN_DIRECTIVES } from "./directives.ts";
import { writeKeyPath, parseKeyPath, rangeOf } from "./syntax.ts";
import { BUILTIN_TYPES, alternatives } from "./type-info.ts";
import type {
    Analysis,
    ArrayInfo,
    BlockInfo,
    FunctionDeclaration,
    OpenDirective,
    Range,
    Segment,
    Signature,
    TypeInfo,
    Value,
    BuiltinType,
    Entry,
} from "./types.ts";

/** Something that can be written at a position. */
export type Completion = {
    /**
     * - `value`: one that a type lists, such as `"dev"` for `("dev" | "prod")`
     * - `type`: the name of a built-in type
     * - `word`: another word that a directive takes
     */
    kind: "key" | "variable" | "value" | "modifier" | "directive" | "type" | "word";
    /** What to show for it. The name of a key has no quotes, and a directive has its `@`. */
    name: string;
    /** What to write in place of `range`, with the quotes and escapes that the position needs. */
    insert: string;
    range: Range;
    /**
     * Whether a type says that it belongs here, or it is one of a few words that can be used. The
     * others can be used as well, but are only names that exist.
     */
    isExpected: boolean;
    /** Whether bconf has it. Its description is then Markdown, and otherwise plain text. */
    isBuiltin: boolean;
    isDeprecated: boolean;
    description?: string;
    /** For a variable or key that has a value, or that may have one. */
    entry?: Entry;
    /** What a key has to match, or the type that lists a value. */
    type?: TypeInfo;
    /** For a key that a type describes, whether the type needs it. */
    isRequired?: boolean;
    /** For a function. The built-in directives have none. */
    signature?: Signature;
};

/** The name that is being written, with its `$` or `@`. */
const WORD = /[$@]?[\p{L}\p{N}_-]*$/u;

/** What a value can follow. */
const BEFORE_VALUE: ReadonlySet<TokenType> = new Set([
    "AssignOp",
    "ConditionalAssignmentOp",
    "LeftParen",
    "LeftSquareBracket",
    "DollarLeftCurlyBrace",
    "Arrow",
    "Pipe",
    "Spread",
]);

/** What a statement can follow. */
const BEFORE_STATEMENT: ReadonlySet<TokenType> = new Set([
    "Newline",
    "Semicolon",
    "LeftCurlyBrace",
    "Comma",
]);

/** What a dot can follow so that it is a part of a path, and not of a number. */
const BEFORE_DOT: ReadonlySet<TokenType> = new Set([
    "Identifier",
    "Variable",
    "RightSquareBracket",
    "DoubleQuote",
    "SingleQuote",
]);

/** @returns What can be written at an offset, with what fits best first */
export function findCompletionsAt(analysis: Analysis, offset: number): Completion[] {
    return new Completer(analysis, offset).find().toSorted((a, b) => rankOf(a) - rankOf(b));
}

function rankOf({ isExpected, isRequired }: Completion): number {
    return isExpected ? (isRequired === false ? 1 : 0) : 2;
}

/** The parts of a completion that most of them have in common. */
const PLAIN = { isExpected: false, isBuiltin: false, isDeprecated: false };

class Completer {
    readonly #analysis: Analysis;
    readonly #offset: number;

    constructor(analysis: Analysis, offset: number) {
        this.#analysis = analysis;
        this.#offset = offset;
    }

    find(): Completion[] {
        const { tokens, source } = this.#analysis;
        const offset = this.#offset;
        const isInComment = tokens.some(
            (token) =>
                token.type === "Comment" &&
                token.offset < offset &&
                offset <= token.offset + token.literal.length,
        );
        if (isInComment) {
            return [];
        }

        const inner = scan(tokens, offset).at(-1);
        if (inner !== undefined && isString(inner)) {
            const values = this.#listStrings(inner);
            return values.length > 0 ? values : this.#listReferences(inner);
        }

        const [word = ""] = WORD.exec(source.slice(0, offset)) ?? [];
        const range = { from: offset - word.length, to: offset };
        if (source[range.from - 1] === "." && source[range.from - 2] !== ".") {
            return this.#listMembers(range);
        }
        if (word.startsWith("@")) {
            return this.#listDirectives(range);
        }
        if (word.startsWith("$")) {
            return this.#listVariables(range);
        }

        const directive = this.#analysis.directiveAt(offset);
        if (directive !== undefined) {
            return this.#listArguments(range, directive);
        }
        const previous = tokens.findLast(
            ({ type, offset: from, literal }) =>
                type !== "Comment" && type !== "EOF" && from + literal.length <= range.from,
        );
        if (isBeforeValue(previous, inner)) {
            return this.#listValues(range);
        }
        if (previous === undefined || BEFORE_STATEMENT.has(previous.type)) {
            const keys = this.#listNewKeys(range);
            // Nearly anything can be a new key.
            const allowed = word === "" ? this.#findStatements() : "keys";
            return [
                ...keys,
                ...(allowed === "keys" ? [] : this.#listVariables(range)),
                ...(allowed === "all" ? this.#listDirectives(range) : []),
            ];
        }
        return [];
    }

    #listValues(range: Range): Completion[] {
        return [
            ...this.#listAllowed(range),
            ...this.#listVariables(range),
            ...this.#listModifiers(range),
        ];
    }

    #listArguments(range: Range, { name, args, role }: OpenDirective): Completion[] {
        switch (role) {
            case "kind":
                return ["modifier", "directive"].map((word) => ({
                    kind: "word",
                    name: word,
                    insert: word,
                    range,
                    isExpected: true,
                    isBuiltin: true,
                    isDeprecated: false,
                }));
            case "type": {
                const types = Array.from(BUILTIN_TYPES, ([type, { description }]): Completion => ({
                    kind: "type",
                    name: type,
                    insert: type,
                    range,
                    isExpected: true,
                    isBuiltin: true,
                    isDeprecated: false,
                    description,
                }));
                return [...types, ...this.#listVariables(range)];
            }
            case "details":
                return this.#listVariables(range);
            case "name":
            case "separator":
                return [];
            default: {
                const signature = this.#analysis.signatureOf("directive", name.slice(1));
                const hasMore =
                    signature !== undefined &&
                    (args.length < signature.parameters.length ||
                        signature.parameters.at(-1)?.isVariadic === true);
                return hasMore ? this.#listValues(range) : [];
            }
        }
    }

    /** Finds out which statements make sense in the block, which can be an argument. */
    #findStatements(): "keys" | "variables" | "all" {
        const nodes = this.#analysis.nodesAt(this.#offset);
        const call = nodes.findLast(({ type }) => type === "directive" || type === "modifier");
        const block = nodes.findLast(({ type }) => type === "block");
        if (call?.type === "directive" && call.name === "@export") {
            // A value in it can be any block.
            return call.args.some((arg) => arg === block) ? "variables" : "all";
        }
        const isOptions =
            call?.type === "directive" && BUILTIN_DIRECTIVES.includes(call.name.slice(1));
        const isDescribed =
            call !== undefined && this.#analysis.blockTypesAt(this.#offset).length > 0;
        return isOptions || isDescribed ? "keys" : "all";
    }

    /** Lists the keys that a schema or type describes and that the block does not have yet. */
    #listNewKeys(range: Range): Completion[] {
        const analysis = this.#analysis;
        const node = analysis.nodesAt(this.#offset).findLast(({ type }) => type === "block");
        const value =
            (node?.type === "block" ? analysis.valueOf(node) : undefined) ?? analysis.get([]).value;
        const written = analysis.source.slice(range.from, range.to);
        return listDescribed(analysis.blockTypesAt(this.#offset), range, (name) => {
            // The word at the offset is a key as well.
            if (value.kind !== "block" || name === written) {
                return true;
            }
            const entry = value.get({ type: "key", name });
            // A block that is there can still get more keys, as in `a.b = 1`.
            return entry.exists !== "yes" || entry.value.kind === "block";
        });
    }

    /** Lists the values that the types at the offset allow, if there is a list of them. */
    #listAllowed(range: Range): Completion[] {
        return this.#listFromTypes(range, (value, { kind }) => {
            const text =
                typeof value === "string" && kind !== "word"
                    ? quoteForMessage(value)
                    : String(value);
            return { name: text, insert: text };
        });
    }

    /** Lists the strings that the types allow for one that is in quotes already. */
    #listStrings(open: Open): Completion[] {
        const range = { from: open.token.offset + open.token.literal.length, to: this.#offset };
        const isRaw = isRawString(open);
        return this.#listFromTypes(range, (value) =>
            typeof value !== "string" || (isRaw && /['\n\r]/.test(value))
                ? undefined
                : { name: value, insert: isRaw ? value : quoteForMessage(value).slice(1, -1) },
        );
    }

    #listFromTypes(
        range: Range,
        write: (
            value: NonNullable<TypeInfo["values"]>[number],
            type: TypeInfo,
        ) => Pick<Completion, "name" | "insert"> | undefined,
    ): Completion[] {
        const items = new Map<string, Completion>();
        for (const type of this.#analysis.valueTypesAt(this.#offset).flatMap(alternatives)) {
            for (const value of type.values ?? []) {
                const text = write(value, type);
                if (text !== undefined) {
                    items.set(text.name, { kind: "value", ...text, range, ...describe(type) });
                }
            }
        }
        return [...items.values()];
    }

    #listVariables(range: Range): Completion[] {
        return Array.from(
            this.#analysis.variablesAt(range.from),
            ([name, { exists, value }]): Completion => ({
                ...PLAIN,
                kind: "variable",
                name,
                insert: name,
                range,
                entry: { exists, value },
            }),
        );
    }

    #listModifiers(range: Range): Completion[] {
        return [
            ...Array.from(BUILTIN_MODIFIERS, ([name, signature]) =>
                toFunction("modifier", name, range, signature, true),
            ),
            ...this.#listDeclared("modifier", range),
        ];
    }

    #listDirectives(range: Range): Completion[] {
        return [
            ...BUILTIN_DIRECTIVES.map((name) =>
                toFunction("directive", `@${name}`, range, undefined, true),
            ),
            ...this.#listDeclared("directive", range),
        ];
    }

    /** Lists the functions that are declared and not built in. */
    #listDeclared(kind: FunctionDeclaration["type"], range: Range): Completion[] {
        // The same function can be declared in more than one file.
        const signatures = new Map<string, Signature>();
        for (const { type, name, signature } of this.#analysis.declarations) {
            if (type === kind && !isBuiltin(type, name)) {
                signatures.set(name, signature);
            }
        }
        return Array.from(signatures, ([name, signature]) =>
            toFunction(kind, kind === "directive" ? `@${name}` : name, range, signature, false),
        );
    }

    /** Lists the keys and variables of the block before a dot, and the keys that it can have. */
    #listMembers(range: Range): Completion[] {
        const analysis = this.#analysis;
        const dot = range.from - 1;
        const before = analysis.tokens.findLast(({ offset }) => offset < dot);
        if (before === undefined || !BEFORE_DOT.has(before.type)) {
            return [];
        }
        const occurrence = analysis.occurrenceAt(dot);
        if (occurrence?.range.to !== dot) {
            return [];
        }
        const block = blockOf(occurrence.entry.value);
        const names = block === undefined ? [] : listNames(block, range);
        const known = new Set(names.map(({ name }) => name));
        const types = analysis.typesOf(occurrence);
        return [...names, ...listDescribed(types, range, (name) => !known.has(name))];
    }

    /** Lists what can follow in the key path of `ref()` and `defined()`. */
    #listReferences(open: Open): Completion[] {
        const { tokens, source } = this.#analysis;
        const [paren, name] = [tokens[open.index - 1], tokens[open.index - 2]];
        if (
            paren?.type !== "LeftParen" ||
            (name?.literal !== "ref" && name?.literal !== "defined")
        ) {
            return [];
        }
        const text = source.slice(open.token.offset + open.token.literal.length, this.#offset);
        const dot = text.lastIndexOf(".");
        const word = text.slice(dot + 1);
        // Anything else, such as `[` or `${`, is not a name that is being written.
        if (!/^\$?[\p{L}\p{N}_-]*$/u.test(word)) {
            return [];
        }
        // The path starts at the root of the document.
        const root = this.#analysis.rootAt(this.#offset);
        const block = dot === -1 ? root : blockAt(root, text.slice(0, dot));
        if (block === undefined) {
            return [];
        }
        const isRaw = isRawString(open);
        return listNames(block, { from: this.#offset - word.length, to: this.#offset }, (key) =>
            isRaw ? key : key.replaceAll(/[\\"]/g, "\\$&"),
        );
    }
}

function isBeforeValue(previous: Token | undefined, inner: Open | undefined): boolean {
    if (previous === undefined) {
        return false;
    }
    const isInList = inner?.token.type === "LeftParen" || inner?.token.type === "LeftSquareBracket";
    return (
        BEFORE_VALUE.has(previous.type) ||
        (isInList && (previous.type === "Comma" || previous.type === "Newline"))
    );
}

/** @returns What a completion that comes from a type has */
function describe(
    type: TypeInfo,
): Pick<Completion, "type" | "description" | "isExpected" | "isBuiltin" | "isDeprecated"> {
    const { description, isDeprecated } = type;
    return {
        type,
        isExpected: true,
        isBuiltin: false,
        isDeprecated,
        ...(description !== undefined && { description }),
    };
}

function toFunction(
    kind: FunctionDeclaration["type"],
    name: string,
    range: Range,
    signature: Signature | undefined,
    isInBconf: boolean,
): Completion {
    return {
        ...PLAIN,
        kind,
        name,
        insert: name,
        range,
        isBuiltin: isInBconf,
        ...(signature !== undefined && {
            signature,
            description: signature.description,
            isDeprecated: signature.isDeprecated === true,
        }),
    };
}

/** Lists the keys that types describe. */
function listDescribed(
    types: readonly TypeInfo[],
    range: Range,
    isOffered: (name: string) => boolean,
): Completion[] {
    const items = new Map<string, Completion>();
    for (const { name, isOptional, type } of types
        .flatMap(alternatives)
        .flatMap(({ keys }) => keys)) {
        if (!items.has(name) && isOffered(name)) {
            const insert = writeKeyPath([{ type: "key", name }]);
            const isRequired = !isOptional;
            items.set(name, { kind: "key", name, insert, range, isRequired, ...describe(type) });
        }
    }
    return [...items.values()];
}

/** @param escape Turns a name into what has to be written, which is more in a string */
function listNames(
    block: BlockInfo,
    range: Range,
    escape: (name: string) => string = (name) => name,
): Completion[] {
    const toCompletion = (segment: Extract<Segment, { name: string }>): Completion => ({
        ...PLAIN,
        kind: segment.type,
        name: segment.name,
        insert: escape(writeKeyPath([segment])),
        range,
        entry: block.get(segment),
    });
    return [
        ...block.keys().map((name) => toCompletion({ type: "key", name })),
        ...block.variables().map((name) => toCompletion({ type: "variable", name })),
    ];
}

/** @returns The block that a value is, or what is known about it if it can be one */
function blockOf(value: Value): BlockInfo | undefined {
    const options = value.kind === "unknown" ? value.options : [value];
    return options.find((option) => option.kind === "block");
}

/** @returns The array that a value is, or what is known about it if it can be one */
function arrayOf(value: Value): ArrayInfo | undefined {
    const options = value.kind === "unknown" ? value.options : [value];
    return options.find((option) => option.kind === "array");
}

/** @returns The block at a key path, if there certainly is or may be one */
function blockAt(root: BlockInfo, path: string): BlockInfo | undefined {
    let value: Value | undefined = root;
    for (const node of parseKeyPath(path, 0) ?? [undefined]) {
        if (value === undefined) {
            return undefined;
        }
        if (node?.type === "indexKey") {
            value = arrayOf(value)?.get(node.index).value;
            continue;
        }
        let segment: Segment | undefined;
        if (node?.type === "identifier") {
            segment = { type: "key", name: node.name };
        } else if (node?.type === "variableKey") {
            segment = { type: "variable", name: node.name };
        } else if (node?.type === "string" && node.chunks.length === 1) {
            const [chunk] = node.chunks;
            if (chunk?.type === "textChunk") {
                segment = { type: "key", name: chunk.text };
            }
        }
        value = segment && blockOf(value)?.get(segment).value;
    }
    return value && blockOf(value);
}

function isRawString({ token: { type } }: Open): boolean {
    return type === "SingleQuote" || type === "TripleSingleQuote";
}

/** @returns A string the way it is written in a document */
function quoteForMessage(text: string): string {
    return JSON.stringify(text).replaceAll("${", "\\${");
}

// --- Functions

/** The name of a modifier or directive in the document. */
export type FunctionName = {
    type: "modifier" | "directive";
    /** With the `@` of a directive. */
    name: string;
    range: Range;
    /** Missing for the built-in directives, and for functions that are not declared. */
    signature: Signature | undefined;
    isBuiltin: boolean;
};

/** A call whose arguments are being written. */
export type OpenCall = FunctionName & {
    /** The index of the argument at the position, which may not be written yet. */
    argument: number;
    /** The index of the parameter that the argument is for. Missing if there is none. */
    parameter: number | undefined;
};

type FunctionType = FunctionDeclaration["type"];

function isBuiltin(type: FunctionType, name: string): boolean {
    return type === "modifier" ? BUILTIN_MODIFIERS.has(name) : BUILTIN_DIRECTIVES.includes(name);
}

/** Finds the function whose name is at an offset. */
export function findFunctionAt(analysis: Analysis, offset: number): FunctionName | undefined {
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
export function findCallAt(analysis: Analysis, offset: number): OpenCall | undefined {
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

/** Finds the built-in type whose name is at an offset, such as `int` in `@type int`. */
export function findBuiltinTypeAt(
    analysis: Analysis,
    offset: number,
): (BuiltinType & { name: string; range: Range }) | undefined {
    const word = analysis.nodesAt(offset).at(-1);
    if (word?.type !== "word" || analysis.directiveAt(word.start)?.role !== "type") {
        return undefined;
    }
    const type = BUILTIN_TYPES.get(word.text);
    return type && { ...type, name: word.text, range: rangeOf(word) };
}
