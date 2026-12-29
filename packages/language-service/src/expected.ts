// Finds what types say about a place in the document: what a block or value there has to match. It
// uses the syntax tree and what was evaluated, and only works when somebody asks.

import type { BlockValue } from "bconfjs";
import type {
    BlockLiteralNode,
    DirectiveNode,
    KeyComponent,
    Token,
    TokenType,
} from "bconfjs/tooling";
import { declarationKey } from "./declarations.ts";
import { isMeantFor } from "./schema.ts";
import type { Module } from "./state.ts";
import { DataReader, typeOfType } from "./type-data.ts";
import {
    DECLARATION_DETAILS,
    DIRECTIVE_OPTIONS,
    TypeData,
    alternatives,
    detailsOf,
    kindOf,
    typesInside,
} from "./type-info.ts";
import type { OpenDirective, Segment, SyntaxNode, TypeInfo } from "./types.ts";
import {
    Budget,
    Unknown,
    View,
    fits,
    isPrimitive,
    lookup,
    type Container,
    type ReadValue,
} from "./values.ts";

/**
 * Finds the types that a value has to match.
 *
 * @param nodes The nodes around the place, from the document to the innermost one
 * @param offset Where a value is missing, if the last node is not one
 */
export function findTypes(
    module: Module,
    nodes: readonly SyntaxNode[],
    offset: number,
): readonly TypeInfo[] {
    let types: readonly TypeInfo[] = [];
    let block: View | undefined;
    for (const [index, node] of nodes.entries()) {
        const next = nodes[index + 1];
        switch (node.type) {
            case "doc":
            case "block": {
                const container = module.scopes.get(node)?.container;
                block = container && new View(container, module.end);
                types = addSchemas(types, module, container);
                if (next !== undefined) {
                    const [key] = next.type === "keyValue" ? next.path.segments : [];
                    types = narrow(types, block, toSegment(key));
                }
                break;
            }
            case "keyValue": {
                const { segments } = node.path;
                if (next?.type !== "keyPath") {
                    types = followPath(module, types, block, segments);
                }
                break;
            }
            case "keyPath": {
                const end = next === undefined ? -1 : node.segments.indexOf(next as KeyComponent);
                const segments = end === -1 ? node.segments : node.segments.slice(0, end + 1);
                return followPath(
                    module,
                    types,
                    block,
                    segments.filter(({ type }) => type !== "badExpression"),
                );
            }
            case "array": {
                const count =
                    next === undefined
                        ? node.values.filter(({ end = Infinity }) => end <= offset).length
                        : node.values.indexOf(next as (typeof node.values)[number]);
                const hasSpread = node.values
                    .slice(0, count + 1)
                    .some(({ type }) => type === "spread");
                types = hasSpread ? [] : inside(types, { type: "index", index: count });
                break;
            }
            case "directive":
            case "modifier": {
                const count =
                    next === undefined
                        ? node.args.filter(({ end = Infinity }) => end <= offset).length
                        : (node.args as SyntaxNode[]).indexOf(next);
                types = typesOfArgument(module, node, count);
                break;
            }
            case "spread": {
                // What is spread into a block adds the same keys.
                const outer = nodes[index - 1];
                types = outer?.type === "doc" || outer?.type === "block" ? types : [];
                break;
            }
            case "resolverBranch":
                types = next !== undefined && next === node.condition ? [] : types;
                break;
            case "resolver":
            case "word":
                break;
            case "string":
                types = node.chunks.length > 1 ? [] : types;
                break;
            default:
                return next === undefined ? types : [];
        }
    }
    return types;
}

/** Finds the types of a block, without the branches of a union that it is not meant for. */
export function findBlockTypes(
    module: Module,
    nodes: readonly SyntaxNode[],
    offset: number,
): readonly TypeInfo[] {
    const container = module.scopes.get(nodes.at(-1) as BlockLiteralNode)?.container;
    const view = container && new View(container, module.end);
    return narrow(findTypes(module, nodes, offset), view, undefined).filter(
        ({ kind }) => kind === "block",
    );
}

/** Adds the types of the schemas of a block, which the path to it may have found already. */
function addSchemas(
    types: readonly TypeInfo[],
    { schemas }: Module,
    container: Container | undefined,
): readonly TypeInfo[] {
    const found = schemas.flatMap(({ container: target, type: { data, isComplete } }) =>
        target === container && types.every((type) => type.data !== data)
            ? new TypeData(data, isComplete)
            : [],
    );
    return found.length === 0 ? types : [...types, ...found];
}

/**
 * Leaves out the branches of unions that do not fit what a block has.
 *
 * @param except A key that is being written, so that its value does not decide
 */
function narrow(
    types: readonly TypeInfo[],
    view: View | undefined,
    except: Segment | undefined,
): readonly TypeInfo[] {
    if (view === undefined || types.every(({ kind }) => kind !== "union")) {
        return types;
    }
    const reader = new DataReader(new Budget());
    const data = reader.read(view) as BlockValue;
    if (except?.type === "key") {
        data.delete(except.name);
    }
    return types.flatMap((type) => {
        const blocks = alternatives(type).filter(({ kind }) => kind === "block");
        const fitting = blocks.filter((branch) => isMeantFor(data, branch, reader));
        return fitting.length > 0 ? fitting : blocks;
    });
}

function inside(types: readonly TypeInfo[], segment: Segment): readonly TypeInfo[] {
    const found = types.flatMap(alternatives).flatMap((type) => typesInside(type, segment));
    // Several types in a union can lead to the same one.
    return [...new Map(found.map((type) => [type.data, type])).values()];
}

function followPath(
    module: Module,
    start: readonly TypeInfo[],
    block: View | undefined,
    path: readonly KeyComponent[],
): readonly TypeInfo[] {
    let types = start;
    let current: ReadValue | undefined = block;
    for (const node of path) {
        const segment = toSegment(node);
        if (segment === undefined) {
            return [];
        }
        current =
            current instanceof View && fits(segment, current)
                ? lookup(current, segment).value
                : undefined;
        // The block can also have a schema of its own.
        const container = current instanceof View ? current.container : undefined;
        types = addSchemas(inside(types, segment), module, container);
    }
    return types;
}

/** @returns `undefined` if the name depends on a value */
function toSegment(node: KeyComponent | undefined): Segment | undefined {
    switch (node?.type) {
        case "identifier":
            return { type: "key", name: node.name };
        case "variableKey":
            return { type: "variable", name: node.name };
        case "indexKey":
            return { type: "index", index: node.index };
        case "string": {
            const texts = node.chunks.map((chunk) =>
                chunk.type === "textChunk"
                    ? chunk.text
                    : chunk.type === "escapeSequenceChunk"
                      ? chunk.value
                      : undefined,
            );
            return texts.includes(undefined) ? undefined : { type: "key", name: texts.join("") };
        }
        default:
            return undefined;
    }
}

/** @returns The types of an argument, by its index. */
export function typesOfArgument(
    module: Module,
    node: Extract<SyntaxNode, { type: "modifier" | "directive" }>,
    index: number,
): readonly TypeInfo[] {
    if (node.type === "directive") {
        switch (node.name) {
            case "@bconf":
                return index === 0 ? listOf(DIRECTIVE_OPTIONS.get("bconf")) : [];
            case "@import":
                return index === 1 ? listOf(DIRECTIVE_OPTIONS.get("import")) : [];
            case "@type":
            case "@schema":
            case "@declare":
                return listOf(typeOfDetails(module, node, index));
            default:
        }
    }
    const { parameters = [] } = module.declared.get(declarationKey(node))?.signature ?? {};
    const last = parameters.at(-1);
    return listOf((parameters[index] ?? (last?.isVariadic === true ? last : undefined))?.type);
}

function listOf(type: TypeInfo | undefined): readonly TypeInfo[] {
    return type === undefined ? [] : [type];
}

/** @returns The type of the details, if the argument at an index is some */
function typeOfDetails(
    { results }: Module,
    { name, args }: DirectiveNode,
    index: number,
): TypeInfo | undefined {
    const texts = args.map((arg) => (arg.type === "word" ? arg.text : ""));
    const [kind = ""] = texts;
    if (roleOfArgument(name, texts, index) !== "details") {
        return undefined;
    }
    if (name === "@declare" && index === 3) {
        return kind === "modifier" || kind === "directive" ? DECLARATION_DETAILS[kind] : undefined;
    }
    const type = args[index - 2];
    const value = type && results.get(type)?.value;
    return value === undefined || isPrimitive(value) || value instanceof Unknown
        ? detailsOf("literal")
        : detailsOf(kindOf(typeOfType(value).data));
}

/** @param args The arguments as they are written */
function roleOfArgument(
    name: string,
    args: readonly string[],
    index: number,
): OpenDirective["role"] {
    const isDeclaration = name === "@declare";
    if (isDeclaration && index === 0) {
        return "kind";
    }
    // Where the last type is, or the name of a declaration.
    let position = isDeclaration ? 1 : 0;
    while (index > position + 3 || args[position + 1] === "::") {
        if (index <= position + 1) {
            break;
        }
        const hasContents = args[position + 1] === "::";
        if (!hasContents && (args[position + 1] !== ":" || args[position + 3] !== ":")) {
            return undefined;
        }
        position += hasContents ? 2 : 4;
    }
    switch (index - position) {
        case 0:
            return isDeclaration && position === 1 ? "name" : "type";
        case 2:
            return args[position + 1] === ":" ? "details" : undefined;
        default:
            return "separator";
    }
}

/** Finds the directive that an argument at a position would be for, which has no node yet. */
export function findDirective(
    { tokens, source }: Module["syntax"],
    offset: number,
): OpenDirective | undefined {
    let args: { from: number; to: number }[] = [];
    let depth = 0;
    let isAfterStatement = false;
    let isInUnion = false;
    // A word that ends at the offset is still being written.
    let index = tokens.findLastIndex(({ type, offset: from, literal }) => {
        const end = from + literal.length;
        return type !== "EOF" && (end < offset || (end === offset && !WORDS.has(type)));
    });
    for (; index >= 0; index -= 1) {
        const { type, offset: from, literal } = tokens[index] as Token;
        const to = from + literal.length;
        const isOpening = OPENING.has(type);
        const before = tokens[index - 1];
        if (depth === 0 && SEPARATORS.has(type)) {
            // Unless it turns out to be between the types of a union.
            isAfterStatement = true;
            continue;
        }
        if (depth === 0 && type === "LeftParen" && before?.type !== "Identifier") {
            // What is written in a union has the role of the union.
            args = [];
            isAfterStatement = false;
            isInUnion = true;
            continue;
        }
        if (depth === 0 && (isOpening || type === "Semicolon")) {
            return undefined;
        }
        if (type === "Directive" && depth === 0) {
            const texts = args.toReversed().map((arg) => source.slice(arg.from, arg.to));
            if (isAfterStatement || (isInUnion && !TYPE_DIRECTIVES.has(literal))) {
                return undefined;
            }
            const isTyped = TYPE_DIRECTIVES.has(literal);
            const role = isTyped ? roleOfArgument(literal, texts, texts.length) : undefined;
            return { name: literal, start: from, args: texts, role };
        }
        // Everything without whitespace between it is one argument.
        const last = args.at(-1);
        const isPart = depth > 0 || last?.from === to;
        depth += CLOSING.has(type) ? 1 : isOpening ? -1 : 0;
        if (last !== undefined && isPart) {
            last.from = from;
        } else {
            args.push({ from, to });
        }
    }
    return undefined;
}

const WORDS: ReadonlySet<TokenType> = new Set(["Word", "Variable", "Directive"]);
const TYPE_DIRECTIVES = new Set(["@type", "@schema", "@declare"]);
const SEPARATORS: ReadonlySet<TokenType> = new Set([
    "Newline",
    "Comment",
    "Pipe",
    "Comma",
    "Arrow",
]);
const OPENING: ReadonlySet<TokenType> = new Set([
    "LeftCurlyBrace",
    "DollarLeftCurlyBrace",
    "LeftSquareBracket",
    "LeftParen",
]);
const CLOSING: ReadonlySet<TokenType> = new Set([
    "RightCurlyBrace",
    "RightSquareBracket",
    "RightParen",
]);
