// Reports the problems of a file: the ones that are found while it is evaluated, and the ones that are
// only clear afterwards. How they are worded is in `write.ts`. What is valid but probably a mistake is
// up to the linter.

import type { Expression, KeyComponent, Severity, WordNode } from "bconfjs/tooling";
import { checkCalls } from "./declarations.ts";
import { checkSchemas } from "./schema.ts";
import type { Frame, ImportRecord, Module, UndefinedName } from "./state.ts";
import { quoteForMessage, rangeOf, rangeOfFirstLine } from "./syntax.ts";
import type {
    Existence,
    Kind,
    Occurrence,
    Problem,
    ProblemCode,
    Range,
    RelatedPlace,
    Segment,
} from "./types.ts";
import { expectedButFound, writeKinds, writeFound, writeCount } from "./write.ts";
import {
    isDeclared,
    kindsOf,
    partsOutside,
    shouldBe,
    type Part,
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
        const range = rangeOfFirstLine(node, this.#module.syntax.source);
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
        const problem = this.report(
            frame,
            code,
            `Undefined ${kind} ${quoteForMessage(name)}`,
            node,
        );
        if (problem !== undefined) {
            const names = path.flatMap((segment) => (segment.type === "index" ? [] : segment.name));
            this.#module.undefinedNames.push({ problem, names, scope: frame.scope, missing });
        }
    }

    /** Reports that a container does not have something. */
    missing(view: View, segment: Segment, node: KeyComponent, frame: Frame): void {
        if (segment.type === "index") {
            const { length } = view.container;
            const items =
                length === undefined ? "" : `: the array has ${writeCount(length, "item")}`;
            const reason = `Undefined item ${quoteForMessage(segment.index)}${items}`;
            this.report(frame, "eval.undefined-key", reason, node);
            return;
        }
        const code = segment.type === "variable" ? "eval.undefined-variable" : "eval.undefined-key";
        this.undefinedName(frame, code, segment.name, node, [segment], { view, segment });
    }

    /** Reports that something cannot be read from a value. */
    mismatch(
        value: StoredValue,
        { segment, node }: PathPart,
        frame: Frame,
        kinds = kindsOf(value),
        isAssumed = isDeclared(value),
    ): void {
        let part = "a key";
        if (segment !== undefined) {
            part =
                segment.type === "index"
                    ? `item ${quoteForMessage(segment.index)}`
                    : `${segment.type} ${quoteForMessage(segment.name)}`;
        }
        const reason = `Cannot read ${part} of ${quoteForMessage(writeKinds(kinds))}`;
        this.report(frame, "eval.type-mismatch", reason, node, "error", isAssumed);
    }

    /** Reports a value that is not of one of the kinds, or that is not in every case. */
    checkKinds(
        node: { start: number; end?: number },
        kinds: readonly Kind[],
        value: StoredValue,
        frame: Frame,
    ): void {
        if (shouldBe(value, kinds)) {
            this.wrongCases(node, kinds, value, frame);
        } else {
            this.wrongType(node, kinds, value, frame);
        }
    }

    /**
     * Reports the values that something can be, but should not. Each one that is written in the
     * expression itself is marked there.
     */
    wrongCases(
        node: { start: number; end?: number },
        kinds: readonly Kind[],
        value: StoredValue,
        frame: Frame,
    ): void {
        const elsewhere: Part[] = [];
        for (const part of partsOutside(value, kinds, frame.facts)) {
            const branch = part.branches.at(-1);
            const { start, end = start } = branch?.value ?? { start: -1 };
            const isInside =
                branch?.module === this.#module && start >= node.start && end <= (node.end ?? 0);
            if (isInside) {
                const reason = expectedButFound(
                    quoteForMessage(writeKinds(kinds)),
                    writeFound(part.value),
                );
                this.report(frame, "eval.type-mismatch", reason, branch.value, "error", true);
            } else {
                elsewhere.push(part);
            }
        }
        if (elsewhere.length === 0) {
            return;
        }
        const found = [...new Set(elsewhere.map((part) => writeFound(part.value)))].join(" or ");
        const reason = `Expected ${quoteForMessage(writeKinds(kinds))}, but this can be ${found}`;
        const problem = this.report(frame, "eval.type-mismatch", reason, node, "error", true);
        problem?.related.push(...elsewhere.flatMap((part) => this.#relatedTo(part)));
    }

    #relatedTo({ branches }: Part): RelatedPlace[] {
        const branch = branches.at(-1);
        if (branch === undefined) {
            return [];
        }
        const { module, value } = branch;
        const range = rangeOfFirstLine(value, module.syntax.source);
        const file = module === this.#module ? {} : { file: module.file };
        return [{ reason: "The value is from here", range, ...file }];
    }

    wrongType(
        node: { start: number },
        kinds: readonly Kind[],
        actual: StoredValue,
        frame: Frame,
    ): void {
        const reason = expectedButFound(quoteForMessage(writeKinds(kinds)), writeFound(actual));
        this.report(frame, "eval.type-mismatch", reason, node, "error", isDeclared(actual));
    }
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
        ...checkCalls(module, budget),
        ...findMismatched(module, imported.modules, budget),
    ].toSorted((left, right) => left.range.from - right.range.from);
    module.deprecations.sort((left, right) => left.range.from - right.range.from);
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
                    : `Circular import of ${quoteForMessage(path)}`,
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
            reason: `File ${quoteForMessage(readPath(path, source))} has an error`,
            range: rangeOfFirstLine(path, source),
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
