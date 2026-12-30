// Reports the problems of a file, with the same messages as `bconfjs`: the ones that are found while
// it is evaluated, and the ones that are only clear afterwards. The lint rules are in `lint.ts`.

import { FloatValue } from "bconfjs";
import type { Expression, KeyComponent, Severity, WordNode } from "bconfjs/tooling";
import { checkCalls, declarationKey } from "./declarations.ts";
import { checkSchemas } from "./schema.ts";
import type { Frame, ImportRecord, Module, UndefinedName } from "./state.ts";
import { quote, rangeOf, shorten } from "./syntax.ts";
import type { Existence, Kind, Occurrence, Problem, ProblemCode, Range, Segment } from "./types.ts";
import { KINDS } from "./type-info.ts";
import {
    isDeclared,
    isPrimitive,
    kindsOf,
    type Budget,
    type PathPart,
    type StoredValue,
    type View,
} from "./values.ts";

// --- While it is evaluated

export class Reporter {
    #module: Module;

    constructor(module: Module) {
        this.#module = module;
    }

    /**
     * Reports something that makes the document invalid if it is evaluated. It is as wrong in a
     * branch that may not be used, but then `isConditional` is set.
     *
     * @returns The problem, or `undefined` if there is none here
     */
    report(
        frame: Frame,
        code: ProblemCode,
        reason: string,
        node: { start: number },
        severity: Severity = "error",
        isAssumed = false,
    ): Problem | undefined {
        const range = shorten(node, this.#module.syntax.source);
        return this.reportAt(frame, code, reason, range, severity, isAssumed);
    }

    /**
     * Reports a problem at a range that is already short enough.
     *
     * @param isAssumed Whether it is only wrong if a declaration is right
     */
    reportAt(
        { isReached, isSilent = false, isDeclaration }: Frame,
        code: ProblemCode,
        reason: string,
        range: Range,
        severity: Severity = "error",
        isAssumed = false,
    ): Problem | undefined {
        if (isReached === "no" || isSilent) {
            return undefined;
        }
        // Declarations are for tools, so nothing in one can make the document invalid.
        const isCertain = isReached === "yes" && !isDeclaration && !isAssumed;
        const problem: Problem = {
            severity,
            ...(severity === "error" && !isCertain && { isConditional: true }),
            code,
            reason,
            range,
            related: [],
        };
        this.#module.problems.push(problem);
        return problem;
    }

    /**
     * Reports a name that does not exist, unless a later check finds that it can.
     *
     * @param path What it is in, or only the name itself
     * @param missing The part of the path that does not exist, and what does not have it
     */
    undefinedName(
        frame: Frame,
        code: "eval.undefined-variable" | "eval.undefined-key",
        name: string,
        node: { start: number },
        path: readonly Segment[],
        missing: UndefinedName["missing"],
    ): void {
        const kind = code === "eval.undefined-variable" ? "variable" : "key";
        const problem = this.report(frame, code, `Undefined ${kind} ${quote(name)}`, node);
        if (problem !== undefined) {
            const names = path.flatMap((segment) => (segment.type === "index" ? [] : segment.name));
            this.#module.undefinedNames.push({ problem, names, scope: frame.scope, missing });
        }
    }

    /** Reports that a container does not have something. */
    missing(view: View, segment: Segment, node: KeyComponent, frame: Frame): void {
        if (segment.type === "index") {
            const { length } = view.container;
            const array =
                length === undefined ? "each of the arrays" : `an array of length ${length}`;
            const reason = `Array index ${segment.index} is out of bounds for ${array}`;
            this.report(frame, "eval.undefined-key", reason, node);
            return;
        }
        const code = segment.type === "variable" ? "eval.undefined-variable" : "eval.undefined-key";
        this.undefinedName(frame, code, segment.name, node, [segment], { view, segment });
    }

    /** Reports that something cannot be read from a value. */
    mismatch(value: StoredValue, { segment, node }: PathPart, frame: Frame): void {
        if (segment === undefined) {
            this.wrongType(node, "Value accessed with a key", "a block", value, frame);
        } else if (segment.type === "index") {
            const subject = `Value indexed with ${quote(segment.index)}`;
            this.wrongType(node, subject, "an array", value, frame);
        } else {
            const subject = `Value accessed with ${quote(segment.name)}`;
            this.wrongType(node, subject, "a block", value, frame);
        }
    }

    wrongType(
        node: { start: number },
        subject: string,
        expected: string,
        actual: StoredValue,
        frame: Frame,
    ): void {
        const reason = `${subject} must be ${expected} but found ${describe(actual)}`;
        this.report(frame, "eval.type-mismatch", reason, node, "error", isDeclared(actual));
    }
}

const KIND_NAMES: Record<Kind, string> = {
    string: "a string",
    int: "an int",
    float: "a float",
    boolean: "a boolean",
    null: "null",
    array: "an array",
    block: "a block",
};

/** Describes what a value can be, such as `a string or a number`. */
export function describeKinds(kinds: readonly Kind[]): string {
    if (kinds.length === KINDS.length) {
        return "a value";
    }
    const isNumber = kinds.includes("int") && kinds.includes("float");
    const names = kinds
        .filter((kind) => !(isNumber && kind === "float"))
        .map((kind) => (isNumber && kind === "int" ? "a number" : KIND_NAMES[kind]));
    const last = names.pop() ?? "nothing";
    return names.length === 0 ? last : `${names.join(", ")} or ${last}`;
}

/** Describes a value for a message. */
export function describe(value: StoredValue): string {
    if (!isPrimitive(value) || value === null || typeof value === "string") {
        return describeKinds(kindsOf(value));
    }
    return `${kindsOf(value)[0]} (${value instanceof FloatValue ? value.value : value})`;
}

/** Describes an argument by how it is written. */
export function describeNode(node: Expression | WordNode | undefined): string {
    if (node === undefined) {
        return "nothing";
    }
    switch (node.type) {
        case "null":
            return "null";
        case "word":
            return `word ${quote(node.text)}`;
        case "array":
            return "an array";
        case "int":
        case "float":
        case "boolean":
            return `${node.type} (${String(node.value)})`;
        default:
            return `a ${node.type}`;
    }
}

/** The rest of a message that starts with the name of a function. */
export function wrongCount(count: number, min: number, max: number): string {
    const range = max === Infinity ? `at least ${min}` : min === max ? min : `${min}-${max}`;
    return `expects ${range} argument(s) but received ${count}`;
}

// --- After it was evaluated

/** @param isCircular Whether an imported file imports the one it is imported in, directly or not */
export function findProblems(
    module: Module,
    budget: Budget,
    isCircular: (file: string) => Existence,
): void {
    const imported = collectImports(module);
    module.problems = [
        ...module.syntax.problems,
        ...checkNames(module, imported.modules),
        ...module.imports.flatMap((record) => {
            const circular = checkCircular(record, module, isCircular);
            return record.status === "circular" ? circular : checkImported(record, module);
        }),
        ...(imported.isComplete ? findUnknownFunctions(module) : []),
        ...checkCalls(module, budget),
        ...findMismatched(module, imported.modules, budget),
    ].toSorted((left, right) => left.range.from - right.range.from);
}

/** @returns Every file that it imports, directly or not, and whether nothing is missing from them */
export function collectImports(module: Module): { modules: Set<Module>; isComplete: boolean } {
    const modules = new Set<Module>();
    let isComplete = true;
    const queue = [module];
    for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
        for (const { status, isOptional, module: target } of current.imports) {
            isComplete &&=
                target !== undefined ||
                status === "skipped" ||
                (status === "not-found" && isOptional === "yes");
            if (target !== undefined && !modules.has(target)) {
                modules.add(target);
                queue.push(target);
            }
        }
    }
    return { modules, isComplete };
}

/** @returns What does not match a schema, unless text that is not valid could be why */
function findMismatched(
    module: Module,
    imported: ReadonlySet<Module>,
    budget: Budget,
): readonly Problem[] {
    // A bracket that is not closed can move every key after it to another block.
    if (
        module.schemas.length === 0 ||
        [module, ...imported].some(({ syntax }) => syntax.isUnclosed)
    ) {
        return [];
    }
    const broken = [...imported].filter(({ syntax }) => syntax.hasErrors);
    const isHidden = findHidden(module, ["declare", "write", "read", "export"]);
    return checkSchemas(
        module,
        budget,
        (name) => isHidden(name) || broken.some(({ syntax }) => syntax.countMentions(name) > 0),
    );
}

/** @returns The problems that were found so far, without the names that may exist after all */
function checkNames(module: Module, imported: ReadonlySet<Module>): readonly Problem[] {
    const { problems, undefinedNames, syntax } = module;
    if (undefinedNames.length === 0) {
        return problems;
    }
    const broken = [...imported].filter((other) => other.syntax.hasErrors);
    const hasOtherReads = findHidden(module, ["read"]);
    /**
     * Text that is not valid could be why a name does not exist. The parser leaves such text out,
     * and a bracket that is not closed can move a declaration to another block.
     */
    const mayExist = (name: string): boolean =>
        broken.some((other) => other.syntax.countMentions(name) > 0) || hasOtherReads(name);

    const uncertain = new Set<Problem>();
    for (const { names, problem } of undefinedNames) {
        // Only a part of the name could be there, such as in `$ho+st`.
        if (syntax.isInterrupted({ end: problem.range.to }) || names.some(mayExist)) {
            uncertain.add(problem);
        }
    }
    return problems.filter((problem) => !uncertain.has(problem));
}

/**
 * Looks for names in the parts of a file that are not valid.
 *
 * @returns A function for whether a name is written more often than it occurs in these roles
 */
export function findHidden(
    { occurrences, syntax }: Module,
    roles: readonly Occurrence["role"][],
): (name: string) => boolean {
    if (!syntax.hasErrors) {
        return () => false;
    }
    const counts = new Map<string, number>();
    for (const { role, range } of occurrences) {
        if (roles.includes(role)) {
            const name = syntax.source.slice(range.from, range.to);
            counts.set(name, (counts.get(name) ?? 0) + 1);
        }
    }
    return (name) => syntax.countMentions(name) > (counts.get(name) ?? 0);
}

function checkCircular(
    record: ImportRecord,
    module: Module,
    isCircular: (file: string) => Existence,
): Problem[] {
    const { file, status, isReached, node } = record;
    const isCertain = file === undefined || status === "skipped" ? "no" : isCircular(file);
    if (isCertain === "no") {
        return [];
    }
    record.status = "circular";
    if (isCertain !== "yes" || isReached === "no") {
        return [];
    }
    const path = module.syntax.source.slice(record.path.from, record.path.to);
    return [
        {
            severity: "error",
            ...(isReached === "maybe" && { isConditional: true }),
            code: "eval.circular-file",
            reason:
                file === module.file
                    ? "A file cannot import itself"
                    : `Circular import: ${quote(path)} imports this file, directly or through another one`,
            range: rangeOf(node.args[0] ?? node),
            related: [],
        },
    ];
}

/** Reports a file that cannot be imported, because evaluating it fails. */
function checkImported(
    { module: imported, isReached, node }: ImportRecord,
    { syntax: { source } }: Module,
): Problem[] {
    // Whether schemas are checked is up to the application.
    const problem = imported?.problems.find(
        ({ severity, isConditional, code }) =>
            severity === "error" && isConditional !== true && code !== "eval.schema-mismatch",
    );
    if (imported === undefined || problem === undefined || isReached === "no") {
        return [];
    }
    const path = node.args[0] ?? node;
    const { reason, range } = problem;
    // The error can be in a file that this one imports.
    const cause = problem.code === "import.has-errors" ? problem.related[0] : undefined;
    return [
        {
            severity: "error",
            ...(isReached === "maybe" && { isConditional: true }),
            code: "import.has-errors",
            reason: `File ${quote(readPath(path, source))} cannot be imported, because it has an error`,
            range: shorten(path, source),
            related: [cause ?? { reason, range, file: imported.file }],
        },
    ];
}

/** @returns A path the way that it is written, without quotes if it has some */
function readPath(node: Expression | WordNode, source: string): string {
    const [chunk, ...others] = node.type === "string" ? node.chunks : [];
    const { from, to } = rangeOf(chunk !== undefined && others.length === 0 ? chunk : node);
    return source.slice(from, to);
}

function findUnknownFunctions({ calls, declared }: Module): Problem[] {
    const unknown = calls.filter(({ isBuiltin, isReached }) => !isBuiltin && isReached !== "no");
    return unknown.flatMap(({ node }) => {
        const { type, name, start } = node;
        return declared.has(declarationKey(node))
            ? []
            : {
                  severity: "warning",
                  code: type === "directive" ? "eval.unknown-directive" : "eval.unknown-modifier",
                  reason: `Unknown ${type} ${quote(name)}`,
                  advice: "If your application provides it, describe it with `@declare`",
                  range: { from: start, to: start + name.length },
                  related: [],
              };
    });
}
