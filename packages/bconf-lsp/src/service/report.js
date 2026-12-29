/**
 * @import {
 *   KeyComponent,
 *   Severity
 * } from "bconfjs/tooling"
 * @import {
 *   Frame,
 *   Module,
 *   PathPart,
 *   StoredValue
 * } from "./internal.d.ts"
 * @import {
 *   ProblemCode,
 *   Range,
 *   Segment
 * } from "./types.d.ts"
 * @import {View} from "./values.js"
 */

import { describe } from "./builtins.js";
import { quote, rangeOf } from "./syntax.js";
import { knownSegments } from "./values.js";

/** The problems that mean the same in a type as they do elsewhere. */
const NAME_PROBLEMS = new Set(["eval.undefined-variable", "eval.undefined-key"]);

/** Collects the problems of a file, with the same messages as `bconfjs`. */
export class Reporter {
    /** @type {Module} */ #module;

    /** @param {Module} module */
    constructor(module) {
        this.#module = module;
    }

    /**
     * @param {Frame} frame
     * @param {ProblemCode} code
     * @param {string} reason
     * @param {{ start: number }} node
     * @param {Severity} [severity]
     * @returns {void}
     */
    report(frame, code, reason, node, severity = "error") {
        // It is only a problem if the document always gets there.
        if (frame.isReached !== "yes" || (frame.isType && !NAME_PROBLEMS.has(code))) {
            return;
        }
        this.#module.problems.push({
            severity,
            code,
            reason,
            range: this.#shorten(node),
            related: [],
        });
    }

    /**
     * The part of a node to mark, because one that has many lines hides everything else in it.
     *
     * @param {{ start: number; end?: number }} node
     * @returns {Range}
     */
    #shorten(node) {
        const { from, to } = rangeOf(node);
        const { type, name = "" } = /** @type {{ type?: string; name?: string }} */ (node);
        if (type === "modifier" || type === "directive") {
            return { from, to: from + name.length };
        }
        const [line = ""] = this.#module.syntax.source.slice(from, to).split(/\r?\n/, 1);
        return { from, to: from + line.length };
    }

    /**
     * Reports a name that does not exist, unless a later check finds that it can.
     *
     * @param {Frame} frame
     * @param {"eval.undefined-variable" | "eval.undefined-key"} code
     * @param {string} name
     * @param {{ start: number }} node
     * @param {readonly PathPart[]} parts The path that it is in, or only the name itself
     * @returns {void}
     */
    undefinedName(frame, code, name, node, parts) {
        const count = this.#module.problems.length;
        const kind = code === "eval.undefined-variable" ? "variable" : "key";
        this.report(frame, code, `Undefined ${kind} ${quote(name)}`, node);
        const problem = this.#module.problems[count];
        if (problem !== undefined) {
            const names = knownSegments(parts).flatMap((segment) =>
                segment.type === "index" ? [] : segment.name,
            );
            this.#module.undefinedNames.push({ problem, names, scope: frame.scope });
        }
    }

    /**
     * Reports that a container does not have something.
     *
     * @param {View} view
     * @param {Segment} segment
     * @param {KeyComponent} node
     * @param {Frame} frame
     * @returns {void}
     */
    missing(view, segment, node, frame) {
        if (segment.type === "index") {
            const reason = `Array index ${segment.index} is out of bounds for an array of length ${view.container.length}`;
            this.report(frame, "eval.undefined-key", reason, node);
            return;
        }
        const code = segment.type === "variable" ? "eval.undefined-variable" : "eval.undefined-key";
        this.undefinedName(frame, code, segment.name, node, [{ segment, node }]);
    }

    /**
     * Reports that something cannot be read from a value.
     *
     * @param {StoredValue} value
     * @param {PathPart} part
     * @param {Frame} frame
     * @returns {void}
     */
    mismatch(value, { segment, node }, frame) {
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

    /**
     * @param {{ start: number }} node
     * @param {string} subject
     * @param {string} expected
     * @param {StoredValue} actual
     * @param {Frame} frame
     * @returns {void}
     */
    wrongType(node, subject, expected, actual, frame) {
        const reason = `${subject} must be ${expected} but found ${describe(actual)}`;
        this.report(frame, "eval.type-mismatch", reason, node);
    }
}
