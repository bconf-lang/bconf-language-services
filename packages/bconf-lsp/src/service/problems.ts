// Finds the problems that are only clear once a whole file was evaluated.

import type {
    ImportLoader,
    ImportRecord,
    Module,
    Scope,
    UndefinedName,
    VariableRecord,
} from "./internal.ts";
import { quote, rangeOf, type Syntax } from "./syntax.ts";
import type { Problem } from "./types.ts";
import { both } from "./values.ts";

export function findProblems(module: Module, loader: ImportLoader): void {
    const { syntax, undefinedNames, problems, imports } = module;
    const imported = collectImports(module);
    const broken = [...imported.modules].filter((other) => other.syntax.hasErrors);

    const reads = countNames(module, ["read"]);
    const uncertain = new Set(
        undefinedNames
            .filter(
                ({ names, problem: { range } }) =>
                    // Only a part of the name could be there, such as in `$ho+st`.
                    syntax.isInterrupted({ end: range.to }) ||
                    names.some((name) => mayExist(name, syntax, reads, broken)),
            )
            .map(({ problem }) => problem),
    );
    for (const undefinedName of undefinedNames) {
        explain(undefinedName);
    }

    module.problems = [
        ...syntax.problems,
        ...problems.filter((problem) => !uncertain.has(problem)),
        ...imports.flatMap((record) => checkCircular(record, module, loader)),
        ...(imported.isComplete ? findUnknownFunctions(module, imported.modules) : []),
        ...findUnused(module),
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

/**
 * Whether text that is not valid could be why a name does not exist. The parser leaves such text
 * out, and a bracket that is not closed can move a declaration to another block.
 *
 * @param reads How often each name is read in the valid parts
 * @param broken The imported files that are not valid
 */
function mayExist(
    name: string,
    syntax: Syntax,
    reads: ReadonlyMap<string, number>,
    broken: readonly Module[],
): boolean {
    return (
        broken.some((other) => other.syntax.countMentions(name) > 0) ||
        (syntax.hasErrors && syntax.countMentions(name) > (reads.get(name) ?? 0))
    );
}

/** @returns How often each name is written in the parts of the file that are valid */
function countNames(
    { occurrences, syntax: { source } }: Module,
    roles: readonly string[],
): Map<string, number> {
    const counts = new Map<string, number>();
    for (const { role, range } of occurrences) {
        if (roles.includes(role)) {
            const name = source.slice(range.from, range.to);
            counts.set(name, (counts.get(name) ?? 0) + 1);
        }
    }
    return counts;
}

/** Adds where a variable is declared, if it is only too late. */
function explain({ problem, names: [name = ""], scope }: UndefinedName): void {
    if (problem.code !== "eval.undefined-variable") {
        return;
    }
    let current: Scope | undefined = scope;
    while (current !== undefined) {
        const variable = current.container.variables.get(name)?.variable;
        if (variable !== undefined && variable.range.from >= problem.range.from) {
            const reason = `${quote(name)} is only declared here`;
            problem.related.push({ reason, range: variable.range });
            return;
        }
        current = current.parent;
    }
}

function checkCircular(record: ImportRecord, module: Module, loader: ImportLoader): Problem[] {
    const { file, status, isReached, node } = record;
    const isCircular = file === undefined || status === "skipped" ? "no" : loader.isCircular(file);
    if (isCircular === "no") {
        return [];
    }
    record.status = "circular";
    if (both(isReached, isCircular) !== "yes") {
        return [];
    }
    const path = module.syntax.source.slice(record.path.from, record.path.to);
    return [
        {
            severity: "error",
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

function findUnknownFunctions(
    { calls, declarations }: Module,
    imported: ReadonlySet<Module>,
): Problem[] {
    const declared = new Set(
        [...declarations, ...[...imported].flatMap((other) => other.declarations)].map(
            ({ type, name }) => `${type} ${name}`,
        ),
    );
    return calls.flatMap(({ node, isBuiltin, isReached }) => {
        const { type, name, start } = node;
        const key = `${type} ${type === "directive" ? name.slice(1) : name}`;
        return isBuiltin || isReached === "no" || declared.has(key)
            ? []
            : {
                  severity: "warning",
                  code: type === "directive" ? "eval.unknown-directive" : "eval.unknown-modifier",
                  reason: `Unknown ${type} ${quote(name)}. If your application provides it, describe it with \`@declare\``,
                  range: { from: start, to: start + name.length },
                  related: [],
              };
    });
}

function findUnused(module: Module): Problem[] {
    const { occurrences, variables, syntax, root, hasUnknownReads } = module;
    const used = new Set<VariableRecord | undefined>();
    for (const { role, variable } of occurrences) {
        if (role === "read" || role === "export") {
            used.add(variable);
        }
    }

    const written = countNames(module, ["declare", "write", "read", "export"]);
    return variables
        .filter(
            (variable) =>
                !used.has(variable) &&
                !variable.isExported &&
                !variable.isExposed &&
                !(hasUnknownReads && variable.container === root) &&
                !(
                    syntax.hasErrors &&
                    syntax.countMentions(variable.name) > (written.get(variable.name) ?? 0)
                ),
        )
        .map(({ name, range }) => ({
            severity: "hint",
            code: "lint.unused-variable",
            reason: `${quote(name)} is never used`,
            range,
            related: [],
        }));
}
