/**
 * @import {
 *   ImportLoader,
 *   ImportRecord,
 *   Module,
 *   Scope,
 *   UndefinedName,
 *   VariableRecord
 * } from "./internal.d.ts"
 * @import {Problem} from "./types.d.ts"
 */

// Finds the problems that are only clear once a whole file was evaluated.

import { quote, rangeOf } from "./syntax.js";

/**
 * @param {Module} module
 * @param {ImportLoader} loader
 * @returns {void}
 */
export function findProblems(module, loader) {
    const { syntax, undefinedNames, problems, imports } = module;
    const imported = collectImports(module);
    const broken = [...imported.modules].filter((other) => other.syntax.hasErrors);

    const uncertain = new Set(
        undefinedNames
            .filter(({ names }) => names.some((name) => mayExist(name, module, broken)))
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

/**
 * @param {Module} module
 * @returns {{ modules: Set<Module>; isComplete: boolean }} Every file that it imports, directly or
 *   not, and whether nothing is missing from them
 */
export function collectImports(module) {
    /** @type {Set<Module>} */
    const modules = new Set();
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
 * @param {string} name
 * @param {Module} module
 * @param {readonly Module[]} broken The imported files that are not valid
 * @returns {boolean}
 */
function mayExist(name, module, broken) {
    return (
        broken.some(({ syntax }) => syntax.countMentions(name) > 0) ||
        (module.syntax.hasErrors &&
            module.syntax.countMentions(name) > countOccurrences(module, name, ["read"]))
    );
}

/**
 * @param {Module} module
 * @param {string} name
 * @param {readonly string[]} roles
 * @returns {number} How often the name is written in the parts of the file that are valid
 */
function countOccurrences({ occurrences, syntax: { source } }, name, roles) {
    return occurrences.filter(
        ({ role, range }) => roles.includes(role) && source.slice(range.from, range.to) === name,
    ).length;
}

/**
 * Adds where a variable is declared, if it is only too late.
 *
 * @param {UndefinedName} undefinedName
 * @returns {void}
 */
function explain({ problem, names: [name = ""], scope }) {
    if (problem.code !== "eval.undefined-variable") {
        return;
    }
    /** @type {Scope | undefined} */
    let current = scope;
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

/**
 * @param {ImportRecord} record
 * @param {Module} module
 * @param {ImportLoader} loader
 * @returns {Problem[]}
 */
function checkCircular(record, module, loader) {
    const { file, status, isReached, node } = record;
    if (file === undefined || status === "skipped" || !loader.isCircular(file)) {
        return [];
    }
    record.status = "circular";
    if (isReached !== "yes") {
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

/**
 * @param {Module} module
 * @param {ReadonlySet<Module>} imported
 * @returns {Problem[]}
 */
function findUnknownFunctions({ calls, declarations }, imported) {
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

/**
 * @param {Module} module
 * @returns {Problem[]}
 */
function findUnused(module) {
    const { occurrences, variables, syntax, root, hasUnknownReads } = module;
    /** @type {Set<VariableRecord | undefined>} */
    const used = new Set();
    for (const { role, variable } of occurrences) {
        if (role === "read" || role === "export") {
            used.add(variable);
        }
    }

    const roles = ["declare", "write", "read", "export"];
    return variables
        .filter(
            (variable) =>
                !used.has(variable) &&
                !variable.isExported &&
                !variable.isExposed &&
                !(hasUnknownReads && variable.container === root) &&
                !(
                    syntax.hasErrors &&
                    syntax.countMentions(variable.name) >
                        countOccurrences(module, variable.name, roles)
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
