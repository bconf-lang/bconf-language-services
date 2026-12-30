// Reads `@declare`, and checks the calls of what is declared. A declaration does not change how a
// document is evaluated, so every mistake in one is a conditional error.

import { BlockValue, type Value as BconfValue } from "bconfjs";
import type {
    DirectiveNode,
    Expression,
    ModifierNode,
    SpreadNode,
    WordNode,
} from "bconfjs/tooling";
import type { Arguments } from "./builtins.ts";
import type { Evaluation } from "./evaluate.ts";
import { locateValue, partAt, rangeOfSpot } from "./locate.ts";
import {
    expected,
    quoteWritten,
    writeExpected,
    writeFound,
    writeNode,
    wrongCount,
} from "./problems.ts";
import { check, describeDeprecated, isUnknownKey, reportFindings } from "./schema.ts";
import type { Frame, Module } from "./state.ts";
import { MAX_SUGGESTIONS, findIntendedName, suggest } from "./suggest.ts";
import { quoteForMessage, rangeOf, shorten } from "./syntax.ts";
import { isSame, readKnown, toType, typeOfType } from "./type-data.ts";
import { ANY, DECLARATION_DETAILS, TypeData } from "./type-info.ts";
import { SyntaxReader } from "./type-reader.ts";
import type {
    Existence,
    FunctionDeclaration,
    Parameter,
    Problem,
    Range,
    TypeInfo,
} from "./types.ts";
import {
    Container,
    Unknown,
    View,
    both,
    canBe,
    isComplete,
    lookup,
    type Budget,
    type ReadValue,
    type StatementRef,
    type Type,
} from "./values.ts";

/** What a name can be, for a modifier or for a directive without its `@`. */
const NAME = /^[\p{L}\p{N}_-]+$/u;

export type DeclarationRecord = FunctionDeclaration & { isReached: Existence };

/** A call of a function that is not built in. */
export type CustomCall = {
    node: ModifierNode | DirectiveNode;
    args: Arguments;
    /** When it is called, so that the arguments can be read as they were. */
    time: number;
    statement: StatementRef;
    isReached: Existence;
    /** Whether nothing in it is reported. */
    isSilent: boolean;
    isStatement: boolean;
    /** What it returns, which only gets its types if it is declared later. */
    result: Unknown;
};

/** @returns The key of what declares a function, in `Module.declared` */
export function declarationKey({ type, name }: ModifierNode | DirectiveNode): string {
    return `${type} ${type === "directive" ? name.slice(1) : name}`;
}

/** Adds what an imported file declares, also in the files that it imports. */
export function addDeclarations(module: Module, imported: Module, isReached: Existence): void {
    for (const [key, declaration] of imported.declared) {
        if (!module.declared.has(key)) {
            const reached = both(isReached, declaration.isReached);
            module.declared.set(key, { ...declaration, isReached: reached });
        }
    }
}

// --- Reading declarations

export function readDeclaration(evaluation: Evaluation, node: DirectiveNode, outer: Frame): void {
    const { module, reporter } = evaluation;
    const frame = { ...outer, isDeclaration: true, isType: true };
    const [kind, name, ...rest] = node.args;
    const fail = (what: string, at: Expression | WordNode | undefined): Problem | undefined => {
        const reason = expected(what, writeNode(at, module.syntax.source));
        return reporter.report(frame, "eval.invalid-argument", reason, at ?? node);
    };
    if (kind?.type !== "word" || (kind.text !== "modifier" && kind.text !== "directive")) {
        const problem = fail("`modifier` or `directive`", kind);
        const similar =
            kind?.type === "word"
                ? findIntendedName(kind.text, ["modifier", "directive"])
                : undefined;
        if (problem !== undefined && similar !== undefined) {
            suggest(problem, similar);
        }
        return;
    }
    if (name?.type !== "word" || !NAME.test(name.text)) {
        fail(`the name of a ${kind.text}`, name);
        return;
    }

    const details = readDetails(evaluation, kind.text, rest, node, frame);
    if (outer.isReached === "no") {
        return;
    }
    const declaration: DeclarationRecord = {
        type: kind.text,
        name: name.text,
        file: module.file,
        node,
        ...details,
        isReached: outer.isReached,
    };
    module.declarations.push(declaration);
    const key = `${kind.text} ${name.text}`;
    const other = module.declared.get(key);
    if (other === undefined) {
        module.declared.set(key, declaration);
    } else if (
        other.isComplete &&
        declaration.isComplete &&
        both(other.isReached, "yes") === "yes" &&
        !isSame(toData(other), toData(declaration))
    ) {
        const word = kind.text === "modifier" ? "Modifier" : "Directive";
        const reason = `${word} ${quoteForMessage(name.text)} is already declared differently`;
        const problem = reporter.report(frame, "eval.invalid-type", reason, name);
        const isHere = other.file === module.file;
        problem?.related.push({
            reason: "The other declaration is here",
            ...(!isHere && { file: other.file }),
            range: rangeOf(other.node.args[1] ?? other.node),
        });
    }
}

type Details = Pick<FunctionDeclaration, "signature" | "isDiscardable" | "isComplete">;

const UNKNOWN_DETAILS: Details = {
    signature: {
        parameters: [describeParameter("args", new TypeData(ANY, false), { isVariadic: true })],
        returns: new TypeData(ANY, false).kinds,
        returnType: new TypeData(ANY, false),
        description: "",
    },
    isDiscardable: false,
    isComplete: false,
};

function describeParameter(
    name: string,
    type: TypeInfo,
    options: Pick<Parameter, "isOptional" | "isVariadic">,
): Parameter {
    return { name, kinds: type.kinds, type, ...options };
}

/** @param args What comes after the name */
function readDetails(
    evaluation: Evaluation,
    kind: "modifier" | "directive",
    args: readonly (Expression | WordNode)[],
    directive: DirectiveNode,
    frame: Frame,
): Details {
    const { module, budget, reporter, state } = evaluation;
    const reader = new SyntaxReader(evaluation, directive);
    const parts =
        args.length === 0
            ? { details: undefined, separator: undefined, contents: [] }
            : reader.split(args, "name", frame);
    if (parts === undefined) {
        return UNKNOWN_DETAILS;
    }

    const { value } = parts.details
        ? evaluation.evaluate(parts.details, frame)
        : { value: new Container("block") };
    const [first, ...rest] = parts.contents;
    const contents = parts.separator && typeOfType(reader.readArguments(first, rest, frame).value);
    if (!canBe(value, ["block"])) {
        const reason = expected("`block`", writeFound(value));
        reporter.report(frame, "eval.invalid-type", reason, parts.details as Expression);
        return UNKNOWN_DETAILS;
    }
    const view = value instanceof Container ? state.view(value) : value;
    if (!(view instanceof View)) {
        return UNKNOWN_DETAILS;
    }

    let isValid = true;
    const report = (reason: string, path: (string | number)[], part: "key" | "value"): void => {
        const { statement } = frame;
        const spot = locateValue(module, view, path, { expression: parts.details, statement });
        const range = rangeOfSpot(module, spot, part) ?? rangeOf(directive);
        reporter.reportAt(frame, "eval.invalid-type", reason, range);
        isValid = false;
    };
    const wanted = { data: DECLARATION_DETAILS[kind].data, isComplete: true };
    const start = { expression: parts.details, statement: frame.statement };
    const findings = check(module, view, wanted, budget, start).filter(
        ({ isAssumed }) => !isAssumed,
    );
    for (const finding of findings) {
        const [found] = reportFindings(module, [finding], rangeOf(directive), MAX_SUGGESTIONS);
        const { reason = "", range = rangeOf(directive), advice, fixes } = found ?? {};
        const isDetail = finding.path.length === 1 && isUnknownKey(finding);
        const problem = reporter.reportAt(
            frame,
            "eval.invalid-type",
            isDetail
                ? `Unknown detail ${quoteForMessage(finding.path[0])} of ${quoteForMessage(kind)}`
                : reason,
            range,
        );
        if (problem !== undefined) {
            Object.assign(problem, advice && { advice }, fixes && { fixes });
        }
        isValid = false;
    }
    if (!isValid) {
        return UNKNOWN_DETAILS;
    }

    let isKnown = isComplete(view) && contents?.isComplete !== false;
    const read = (block: View, name: string): ReadValue | undefined => {
        const found = lookup(block, { type: "key", name });
        if (found.exists === "no") {
            return undefined;
        }
        isKnown &&= found.exists === "yes" && !(found.value instanceof Unknown);
        return found.value;
    };
    const readType = (block: View, name: string): Type => {
        const found = read(block, name);
        // It was already checked that it is one, as far as it is known.
        const type = found === undefined ? undefined : toType(found, budget);
        const known = type === undefined || "expected" in type ? undefined : type;
        isKnown &&= known?.isComplete !== false;
        return known ?? { data: ANY, isComplete: found === undefined };
    };

    const parameters: Parameter[] = [];
    const params = read(view, "params");
    const count = params instanceof View ? params.container.length : 0;
    let isOpen = params instanceof Unknown || count === undefined;
    for (let index = 0; index < (count ?? 0); index += 1) {
        const { value: item } = lookup(params as View, { type: "index", index });
        if (!(item instanceof View)) {
            isOpen = true;
            break;
        }
        const name = read(item, "name");
        const isOptional = read(item, "optional");
        if (isOptional !== true && isKnown && parameters.at(-1)?.isOptional === true) {
            const reason = "A required parameter cannot come after an optional one";
            report(reason, ["params", index], "value");
        }
        const { data, isComplete: isTypeKnown } = readType(item, "type");
        parameters.push(
            describeParameter(
                typeof name === "string" ? name : `arg${index + 1}`,
                new TypeData(data, isTypeKnown),
                { isOptional: isOptional !== undefined && isOptional !== false },
            ),
        );
    }
    isKnown &&= !isOpen;
    const others = isOpen ? { data: ANY, isComplete: false } : contents;
    if (others !== undefined) {
        const type = new TypeData(others.data, others.isComplete);
        parameters.push(describeParameter("args", type, { isVariadic: true }));
    }

    const returns = readType(view, "returns");
    if (kind === "modifier" && returns.isComplete && returns.data.get("kind") === "void") {
        report("A modifier cannot return `void`", ["returns"], "value");
    }
    const returnType = new TypeData(returns.data, returns.isComplete);
    const description = read(view, "desc");
    const isDiscardable = read(view, "discardable");
    return {
        signature: {
            parameters,
            returns: returnType.kinds,
            returnType,
            description: typeof description === "string" ? description : "",
            isDeprecated: read(view, "deprecated") === true,
        },
        isDiscardable: isDiscardable !== undefined && isDiscardable !== false,
        isComplete: isKnown && isValid && readKnown(view, budget) !== undefined,
    };
}

/** @returns Data that is the same for two declarations that say the same */
function toData({ signature, isDiscardable }: FunctionDeclaration): BconfValue {
    const { parameters, returnType, description, isDeprecated = false } = signature;
    return [
        description,
        isDeprecated,
        isDiscardable,
        returnType?.data ?? null,
        parameters.map(
            ({ name, type, isOptional = false, isVariadic = false }) =>
                new BlockValue([
                    ["name", name],
                    ["type", type?.data ?? null],
                    ["isOptional", isOptional],
                    ["isVariadic", isVariadic],
                ]),
        ),
    ];
}

// --- Checking calls

/** Says what a call returns, if the function is declared. */
export function setResult({ declared }: Module, { node, result }: CustomCall): void {
    const { signature, isReached } = declared.get(declarationKey(node)) ?? {};
    if (signature?.returnType !== undefined && isReached === "yes") {
        const { kinds, types } = Unknown.of([signature.returnType]);
        result.kinds = kinds;
        result.types = types;
    }
}

/** Declarations are about the whole document, also if they come after a call. */
export function resolveCalls(module: Module): void {
    if (module.declared.size > 0) {
        module.customCalls.forEach((call) => setResult(module, call));
    }
}

/** Compares the calls of declared functions with their declarations. */
export function checkCalls(module: Module, budget: Budget): Problem[] {
    const { customCalls, declared, syntax } = module;
    let fixable = MAX_SUGGESTIONS;
    return customCalls.flatMap((call) => {
        const declaration = declared.get(declarationKey(call.node));
        // While a call is written, the parser adds what is missing.
        if (
            declaration?.isReached !== "yes" ||
            call.isReached === "no" ||
            call.isSilent ||
            call.node.args.some(({ type }) => type === "badExpression") ||
            syntax.isInterrupted(call.node)
        ) {
            return [];
        }
        const problems = checkCall(module, call, declaration, budget, fixable);
        fixable -= problems.length;
        return problems;
    });
}

function checkCall(
    module: Module,
    { node, args, time, statement, isStatement }: CustomCall,
    { signature, isDiscardable }: FunctionDeclaration,
    budget: Budget,
    fixable: number,
): Problem[] {
    const { source } = module.syntax;
    const { parameters, returns, returnType, description, isDeprecated } = signature;
    const label = node.type === "modifier" ? `${node.name}()` : node.name;
    const problems: Problem[] = [];
    const add = (
        code: "eval.invalid-argument" | "eval.type-mismatch",
        reason: string,
        range: Range,
    ): Problem => {
        const problem: Problem = {
            severity: "error",
            isConditional: true,
            code,
            reason,
            range,
            related: [],
        };
        problems.push(problem);
        return problem;
    };

    const min = parameters.filter(
        ({ isOptional, isVariadic }) => !isOptional && !isVariadic,
    ).length;
    const max = parameters.at(-1)?.isVariadic === true ? Infinity : parameters.length;
    const { length } = args.results;
    if (length > max || (args.isComplete && length < min)) {
        const reason = wrongCount(length, min, max);
        add("eval.invalid-argument", reason, shorten(node, source));
    }

    for (const [index, { value }] of args.results.entries()) {
        const type = (parameters[index] ?? (max === Infinity ? parameters.at(-1) : undefined))
            ?.type;
        if (type === undefined) {
            break;
        }
        const arg = partAt<Expression | SpreadNode | WordNode>(module, node.args, index);
        if (arg?.type === "word") {
            if (takesWords(type)) {
                continue;
            }
            if (arg.value === null) {
                const what = quoteWritten(writeExpected(type));
                const reason = expected(what, writeNode(arg, source));
                add("eval.type-mismatch", reason, rangeOf(arg));
                continue;
            }
        }
        const read = value instanceof Container ? new View(value, time) : value;
        if (type.kind === "word") {
            const reason = expected("`word`", writeFound(read));
            add("eval.type-mismatch", reason, shorten(arg ?? node, source));
            continue;
        }
        const start = { expression: arg, statement };
        const findings = check(module, read, type, budget, start);
        const fallback = shorten(node, source);
        const left = fixable - problems.length;
        for (const { isAssumed: _, ...found } of reportFindings(module, findings, fallback, left)) {
            Object.assign(add("eval.type-mismatch", found.reason, found.range), found);
        }
    }

    if (
        isStatement &&
        !isDiscardable &&
        returnType?.isComplete === true &&
        returnType.kind !== "any" &&
        returns.length > 0 &&
        !canReturnNothing(returnType)
    ) {
        const reason = `The result of ${quoteForMessage(label)} is not used`;
        add("eval.invalid-argument", reason, shorten(node, source));
    }
    if (isDeprecated === true) {
        problems.push({
            severity: "warning",
            code: "lint.deprecated",
            reason: describeDeprecated(quoteForMessage(label), description),
            isDeprecated: true,
            range: { from: node.start, to: node.start + node.name.length },
            related: [],
        });
    }
    return problems;
}

/** The spec only says that a word is matched by `word`, so for `any` this could be wrong. */
function takesWords(type: TypeInfo): boolean {
    return type.kind === "word" || type.kind === "any" || type.branches.some(takesWords);
}

function canReturnNothing(type: TypeInfo): boolean {
    return type.kind === "void" || type.kind === "any" || type.branches.some(canReturnNothing);
}
