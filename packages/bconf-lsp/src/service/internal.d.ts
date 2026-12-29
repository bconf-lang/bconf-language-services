import type { FloatValue } from "bconfjs";
import type {
    BlockLiteralNode,
    DirectiveNode,
    DocumentNode,
    KeyComponent,
    Node,
    Statement,
} from "bconfjs/tooling";
import type { Evaluation } from "./evaluate.js";
import type { Syntax } from "./syntax.js";
import type {
    Call,
    Existence,
    FunctionDeclaration,
    Import,
    Problem,
    Range,
    Segment,
    TraceStep,
    Variable,
} from "./types.d.ts";
import type { Container, Slot, Unknown, View } from "./values.js";

export type { Existence };

export type Primitive = string | number | bigint | boolean | null | FloatValue;

/** What can be stored in a slot. A `Container` is only in one slot, and a `View` is a copy. */
export type StoredValue = Primitive | Unknown | Container | View;

/** What reading gives. */
export type ReadValue = Primitive | Unknown | View;

/** A statement, which is the same object every time so that it can be compared. */
export type StatementRef = { module: Module; node: Statement };

/** When a statement brought a value somewhere. */
export type Origin = { statement: StatementRef; time: number };

/** Where a value was read from. */
export type Place = { view: View; path: readonly Segment[] };

/** The value of an expression. */
export type Result = {
    value: StoredValue;
    /** Set if the value was read from somewhere else. */
    place?: Place | undefined;
};

/** The value of a path, and the variable at the end of it if there is one. */
export type PathResult = Result & { variable?: VariableRecord | undefined };

/** Evaluates a directive. It returns `undefined` if the directive has no result. */
export type DirectiveFn = (
    evaluation: Evaluation,
    node: DirectiveNode,
    frame: Frame,
) => Promise<Result | undefined>;

/** What a statement did to one key, variable or item. */
export type Write = {
    /** Position in the evaluation of the file. */
    time: number;
    statement: StatementRef;
    /** `inside` if it only changed a part of the value. */
    type: "whole" | "inside";
    status: Exclude<TraceStep["status"], "replaced">;
    /** What it assigned. Also set if the assignment was skipped. */
    assigned?: Result | undefined;
    /** Whether a trace goes from `assigned` to here without mentioning the statement. */
    isDirect?: boolean | undefined;

    // What the slot has after it.
    value: StoredValue;
    exists: "yes" | "maybe";
};

export type Found = { exists: Existence; value: ReadValue; slot: Slot | undefined };

export type VariableRecord = Variable & {
    isExported: boolean;
    /** The block that it is declared in. */
    container: Container;
    /** Whether a function that is not known can read it without this showing in the document. */
    isExposed: boolean;
};

export type OccurrenceRecord = {
    role: "declare" | "write" | "read" | "export";
    range: Range;
    segment: Segment;
    place: Place;
    variable: VariableRecord | undefined;
};

/** A block in the source that statements are evaluated in. */
export type Scope = {
    container: Container;
    parent: Scope | undefined;
    /** Where the block is from the root of the file, if it is part of the document. */
    path: readonly Segment[] | undefined;
    isExposed: boolean;
    node: DocumentNode | BlockLiteralNode;
    /** The time before each statement of `node`. */
    times: number[];
};

/** What is around an expression while it is evaluated. */
export type Frame = {
    scope: Scope;
    statement: StatementRef;
    isReached: Existence;
    /** Whether it is in a type, whose syntax does not have its usual meaning. */
    isType: boolean;
    /** Whether it is an argument of a function that is not known. */
    isExposed: boolean;
    /** Where the value will be, from the root of the file. */
    path: readonly Segment[] | undefined;
    /** What the value belongs to in the source, also if it is only an argument. */
    owner: Owner;
};

export type Owner = { path: readonly Segment[]; name: string | undefined };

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
    undefinedNames: UndefinedName[];
    variables: VariableRecord[];
    occurrences: OccurrenceRecord[];
    /** By the node of the block. */
    scopes: Map<Node | DocumentNode, Scope>;
    results: Map<Node, { result: Result; time: number }>;
    imports: ImportRecord[];
    calls: Call[];
    declarations: FunctionDeclaration[];
    /** Whether a `ref()` reads a path that is not known, so that it can be any key or variable. */
    hasUnknownReads: boolean;
};

/** A problem about names that do not exist, which text that is not valid could explain. */
export type UndefinedName = { problem: Problem; names: string[]; scope: Scope };

/** An import, and the file if the status is `loaded`. */
export type ImportRecord = Omit<Import, "status"> & {
    status: Import["status"];
    node: DirectiveNode;
    module: Module | undefined;
    isOptional: Existence;
    isReached: Existence;
};

export type LoadedImport =
    | { status: "loaded"; file: string; module: Module }
    | {
          status: "not-found" | "not-allowed" | "circular";
          file?: string | undefined;
          module?: undefined;
      };

/** Loads and analyzes the files that a file imports. */
export type ImportLoader = {
    /** `isReached` is whether the import is certainly evaluated. */
    load(file: string, isReached: boolean): Promise<LoadedImport>;
    /** Whether an imported file imports the one it is imported in, directly or not. */
    isCircular(file: string): Existence;
};

/** A segment of a path, or `undefined` if its name is not known. */
export type PathPart = { segment: Segment | undefined; node: KeyComponent };
