// What is kept about a file while it is evaluated, and how statements change it.

import type {
    BlockLiteralNode,
    DirectiveNode,
    DocumentNode,
    KeyComponent,
    Node,
} from "bconfjs/tooling";
import type { CustomCall, DeclarationRecord } from "./declarations.ts";
import { OccurrenceRecord } from "./present.ts";
import type { Reporter } from "./problems.ts";
import type { SchemaRecord } from "./schema.ts";
import { all, createCondition, not, type Condition, type Facts } from "./conditions.ts";
import { rangeOf, type Syntax } from "./syntax.ts";
import { KINDS } from "./type-info.ts";
import type {
    Assignment,
    Block,
    Call,
    Deprecation,
    Existence,
    Import,
    Location,
    Problem,
    Range,
    Resolver,
    Segment,
    Variable,
} from "./types.ts";
import {
    ANYTHING,
    Container,
    Unknown,
    View,
    asCopy,
    canBe,
    isComplete,
    shouldBe,
    join,
    lookup,
    namesIn,
    partsOutside,
    normalizeIndex,
    placeIn,
    resolvePlace,
    type Absence,
    type Budget,
    type Found,
    type PathPart,
    type Place,
    type Result,
    type Slot,
    type StatementRef,
    type StoredValue,
    type Write,
} from "./values.ts";

/** Everything that is known about one version of a file. */
export type Module = {
    file: string;
    syntax: Syntax;
    root: Container;
    /** Its variables are what the file exports. */
    exports: Container;
    /** After the last statement. */
    end: number;
    problems: Problem[];
    deprecations: Deprecation[];
    undefinedNames: UndefinedName[];
    variables: VariableRecord[];
    occurrences: OccurrenceRecord[];
    assignments: Assignment[];
    blocks: BlockRecord[];
    resolvers: Resolver[];
    /** By the node of the block. */
    scopes: Map<Node | DocumentNode, Scope>;
    /** The values of expressions. Literals say what they are themselves. */
    results: Map<Node, { value: StoredValue; time: number }>;
    imports: ImportRecord[];
    calls: Call[];
    declarations: DeclarationRecord[];
    /** The declarations of the file and of what it imports, by what they are for. */
    declared: Map<string, DeclarationRecord>;
    /** The calls of functions that are not built in. */
    customCalls: CustomCall[];
    schemas: SchemaRecord[];
    /** The first part of each path that may not exist where it is read. */
    uncertainReads: UncertainReadRecord[];
    /** Whether a `ref()` reads a path that is not known, so that it can be any key or variable. */
    hasUnknownReads: boolean;
};

export type VariableRecord = Variable & {
    isExported: boolean;
    isRead: boolean;
    /** The block that it is declared in. */
    container: Container;
};

export type BlockRecord = Omit<Block, "value"> & { container: Container };

/** A problem about names that do not exist, which text that is not valid could explain. */
export type UndefinedName = {
    problem: Problem;
    names: string[];
    scope: Scope;
    /** The part of the path that does not exist, and what does not have it. */
    missing: { view: View; segment: Segment | undefined } | undefined;
};

/** A part of a path that does not exist in a case that is known. */
export type UncertainReadRecord = {
    node: { start: number; end?: number };
    segment: Segment;
    /** What comes before the segment. */
    owner: Range | undefined;
    absence: Absence;
    /** What it is read from. */
    value: View | Unknown;
};

/** An import, and the file if the status is `loaded`. */
export type ImportRecord = Omit<Import, "status"> & {
    status: Import["status"];
    node: DirectiveNode;
    module: Module | undefined;
    isOptional: Existence;
    isReached: Existence;
};

/** A block in the source that statements are evaluated in. */
export type Scope = {
    container: Container;
    parent: Scope | undefined;
    /** Where the block is from the root of the file, if it is part of the document. */
    path: readonly Segment[] | undefined;
    isExposed: boolean;
    node: DocumentNode | BlockLiteralNode;
    /** The time before each statement of `node`, and the one after the last. */
    times: number[];
};

/** What is around an expression while it is evaluated. */
export type Frame = {
    scope: Scope;
    statement: StatementRef;
    isReached: Existence;
    /** What is certainly the case where it is evaluated. */
    facts: Facts | undefined;
    /** Whether nothing in it is reported, because something else is or it may not be evaluated. */
    isSilent?: boolean;
    /** Whether it is in an `@declare`. */
    isDeclaration: boolean;
    /** Whether it is in the arguments of `@type`, `@schema` or `@declare`. */
    isType: boolean;
    /** Whether it is an argument of a function that is not known. */
    isExposed: boolean;
    /**
     * What the value belongs to in the source, also if it is only an argument: a path, or the name
     * of a directive if it is not in an assignment.
     */
    owner: readonly Segment[] | string | undefined;
};

/** Changes the blocks and arrays of a file while it is evaluated. */
export class State {
    /** Goes up with every statement that writes something. */
    time = 0;
    #module: Module;
    #reporter: Reporter;
    #budget: Budget;

    constructor(module: Module, reporter: Reporter, budget: Budget) {
        this.#module = module;
        this.#reporter = reporter;
        this.#budget = budget;
    }

    /** @returns The container as it is now */
    view(container: Container): View {
        return new View(container, this.time);
    }

    /**
     * Writes a value through a key path. Missing blocks are created on the way. Even if it is not
     * certain that this sets the value, it exists afterwards, because it was already set
     * otherwise.
     *
     * @param segments The ones of `parts` that are known
     * @param absence When there is no value yet, if it is only set then
     */
    write(
        parts: readonly PathPart[],
        segments: readonly Segment[],
        assigned: Result,
        status: Write["status"],
        frame: Frame,
        absence?: Absence,
    ): void {
        const { scope } = frame;
        const start = this.view(scope.container);
        let container: Container | undefined = scope.container;

        for (const [index, { segment, node }] of parts.entries()) {
            if (segment === undefined) {
                // It can be any key. One that could not be parsed is already reported.
                if (container !== undefined && node.type !== "badExpression") {
                    this.writeUnclear(container, frame.statement);
                }
                break;
            }

            const range = rangeOf(node);
            const next = parts[index + 1];
            const path = index + 1 === segments.length ? segments : segments.slice(0, index + 1);
            let role: OccurrenceRecord["role"] = "write";
            let variable: VariableRecord | undefined;
            if (container !== undefined) {
                const view = this.view(container);
                const target = normalizeIndex(view, segment);
                const before = lookup(view, segment);
                role = before.exists === "no" ? "declare" : "write";
                let child: Container | undefined;
                if (target === undefined) {
                    if (before.exists === "no") {
                        this.#reporter.missing(view, segment, node, frame);
                    } else {
                        this.writeUnclear(container, frame.statement);
                    }
                } else if (next === undefined) {
                    this.writeSlot(container, target, frame.statement, {
                        status,
                        assigned,
                        exists: "yes",
                        when: absence?.isExact ? absence.when : undefined,
                        assignedKey: { file: this.#module.file, range },
                    });
                } else {
                    child = this.#openChild(view, target, before, node, next, status, frame);
                }
                const slot = target && container.slotOf(target);
                if (slot !== undefined) {
                    if (before.exists === "no") {
                        slot.key ??= { file: this.#module.file, range };
                    }
                    slot.definition ??= before.slot?.definition ?? {
                        file: this.#module.file,
                        range,
                    };
                    if (segment.type === "variable") {
                        slot.variable ??= this.#identify(
                            container,
                            segment.name,
                            range,
                            path,
                            frame,
                        );
                        ({ variable } = slot);
                    }
                }
                container = child;
            }
            this.#module.occurrences.push(
                new OccurrenceRecord(role, range, segment, { view: start, path }, variable),
            );
        }
    }

    /**
     * Prepares a container in another one for a change to a part of it.
     *
     * @param before What the segment has now
     * @param node Node of the segment
     * @returns `undefined` if it cannot be changed
     */
    #openChild(
        view: View,
        segment: Segment,
        before: Found,
        node: KeyComponent,
        next: PathPart,
        status: Write["status"],
        frame: Frame,
    ): Container | undefined {
        if (next.node.type === "badExpression" && segment.type !== "index") {
            // Nobody can tell what it was meant to be, and it is already reported.
            if (before.exists === "no") {
                this.writeSlot(view.container, segment, frame.statement, {
                    status,
                    assigned: { value: new Unknown(["array", "block"]) },
                    exists: "yes",
                });
            }
            return undefined;
        }
        const kind = next.segment?.type === "index" ? "array" : "block";
        const value = latest(view.container, segment, before);
        if (before.exists === "yes" && !shouldBe(value, [kind])) {
            this.#reporter.mismatch(value, next, frame);
        } else if (before.exists === "yes") {
            const wrong = partsOutside(value, [kind], frame.facts).map((part) => part.value);
            if (wrong.length > 0) {
                const kinds = KINDS.filter((other) =>
                    wrong.some((part) => shouldBe(part, [other])),
                );
                this.#reporter.mismatch(value, next, frame, kinds, true);
            }
        }
        let child: Container;
        if (before.exists === "no") {
            if (segment.type === "index" || kind === "array") {
                this.#reporter.missing(view, segment, node, frame);
                return undefined;
            }
            child = new Container("block");
        } else if (before.exists === "yes" && !canBe(value, [kind])) {
            return undefined;
        } else if (
            before.exists === "yes" &&
            value instanceof Container &&
            value.kind === kind &&
            value.type === undefined
        ) {
            child = value;
        } else {
            child = this.#copyForChange(value, before, kind, frame.statement);
        }

        view.container.write(segment, {
            time: this.time,
            statement: frame.statement,
            type: "inside",
            status,
            assigned: undefined,
            isDirect: false,
            value: child,
            exists: "yes",
        });
        return child;
    }

    /** @returns A container that can be changed, and has what is known about a value */
    #copyForChange(
        value: StoredValue,
        { exists, absence }: Found,
        kind: "block" | "array",
        statement: StatementRef,
    ): Container {
        const base = value instanceof Container ? this.view(value) : value;
        if (exists === "yes" || kind === "array") {
            return Container.from(kind, exists === "yes" ? base : undefined);
        }
        // It is a new one if there was nothing.
        const isNew = absence?.isExact ? absence.when : createCondition();
        const options = [
            { value: base, when: not(isNew) },
            { value: new Container(kind), when: isNew },
        ];
        return Container.from(kind, join(options, { statement, time: this.time }).value);
    }

    /**
     * Copies the keys of a block into another one.
     *
     * @param place Where the block was read from
     * @returns Whether it did, because it could take too long
     */
    copyBlock(container: Container, view: View, statement: StatementRef, place?: Place): boolean {
        // The first check is not about the names, which already take long to find.
        const names = this.#budget.take(1) ? namesIn(view, "key") : undefined;
        if (names === undefined || !this.#budget.take(names.length)) {
            return false;
        }
        if (!isComplete(view)) {
            this.writeUnclear(container, statement, view);
        }
        for (const name of names) {
            const segment: Segment = { type: "key", name };
            const { exists, absence, value, slot } = lookup(view, segment);
            this.writeSlot(container, segment, statement, {
                absence,
                when: absence?.isExact ? not(absence.when) : undefined,
                status: exists === "yes" ? "used" : "possible",
                assigned: { value: asCopy(value), place: placeIn(view, segment, place) },
                isDirect: place === undefined,
                definition: slot?.definition,
                source: view,
            });
        }
        return true;
    }

    /** @param segment With a positive index */
    writeSlot(
        container: Container,
        segment: Segment,
        statement: StatementRef,
        {
            status,
            assigned,
            isDirect = false,
            exists,
            definition,
            assignedKey,
            source,
            when = createCondition(),
            absence,
        }: {
            status: Write["status"];
            assigned: Result;
            isDirect?: boolean;
            exists?: Write["exists"];
            definition?: Location | undefined;
            /** The key in the statement, if it has one for this. */
            assignedKey?: Location | undefined;
            /** The block that it was copied from by a spread, or the key that it was read from. */
            source?: View | Location | undefined;
            /** When it has an effect, if the status is `possible`. */
            when?: Condition | undefined;
            /** When what is assigned does not exist. */
            absence?: Absence | undefined;
        },
    ): Slot {
        let { value } = assigned;
        let existence: Write["exists"] = "yes";
        let missing: Absence | undefined;
        if (status !== "used") {
            const found = lookup(this.view(container), segment);
            const before = latest(container, segment, found);
            existence = exists ?? (found.exists === "yes" ? "yes" : "maybe");
            if (status === "skipped") {
                value = before;
            } else if (found.exists !== "no") {
                const options = [
                    { value: before, when: not(when) },
                    { ...assigned, when },
                ];
                ({ value } = join(options, { statement, time: this.time }));
            }
            if (existence === "maybe" && absence !== undefined) {
                missing = found.exists === "no" ? absence : bothAbsent(found.absence, absence);
            }
        }
        const slot = container.write(segment, {
            time: this.time,
            statement,
            type: "whole",
            status,
            assigned,
            isDirect,
            value,
            exists: existence,
            absence: missing,
        });
        slot.definition ??= definition;
        if (assignedKey !== undefined) {
            slot.key ??= assignedKey;
        }
        const write = slot.writes.at(-1) as Write;
        write.key = source ?? slot.key;
        return slot;
    }

    /**
     * Adds a write that can be of any key.
     *
     * @param source The block that the keys are from, if that is what is not known
     */
    writeUnclear(container: Container, statement: StatementRef, source?: StoredValue): void {
        container.unclear.push({
            time: this.time,
            statement,
            type: "whole",
            status: "possible",
            assigned: { value: source ?? ANYTHING },
            isDirect: false,
            value: ANYTHING,
            exists: "maybe",
        });
    }

    /**
     * Whether a path from a container exists.
     *
     * @param segments The ones of `parts` that are known
     */
    exists(
        container: Container,
        parts: readonly PathPart[],
        segments: readonly Segment[],
        facts: Facts | undefined,
    ): { exists: Existence; absence?: Absence | undefined } {
        const place = { view: this.view(container), path: segments, facts };
        const { exists, absence } = resolvePlace(place);
        return segments.length === parts.length || exists === "no"
            ? { exists, absence }
            : { exists: "maybe", absence: absence && { ...absence, isExact: false } };
    }

    /**
     * Finds the variable that a new slot is for, or creates it.
     *
     * @param path From the scope
     */
    #identify(
        container: Container,
        name: string,
        range: Range,
        path: readonly Segment[],
        { scope }: Frame,
    ): VariableRecord {
        // An imported file has the variable, if the block came from one.
        const { variableBase } = container;
        const inherited =
            variableBase && lookup(variableBase, { type: "variable", name }).slot?.variable;
        if (inherited !== undefined) {
            return inherited;
        }
        const variable: VariableRecord = {
            name,
            file: this.#module.file,
            range,
            path: scope.path && [...scope.path, ...path],
            isExported: false,
            isRead: false,
            container,
            isExposed: scope.isExposed,
        };
        this.#module.variables.push(variable);
        return variable;
    }
}

/** @returns When neither of two things exists */
function bothAbsent(left: Absence | undefined, right: Absence): Absence | undefined {
    return (
        left && {
            when: all(left.when, right.when),
            isExact: left.isExact && right.isExact,
            branches: [...left.branches, ...right.branches],
        }
    );
}

/**
 * @param found What `lookup` finds in the slot
 * @returns What the slot has now. Unlike in `found`, a container in it can still be changed
 */
function latest(container: Container, segment: Segment, { value }: Found): StoredValue {
    const last = container.slotOf(segment)?.writes.at(-1);
    return value === ANYTHING || last === undefined ? value : last.value;
}
