import type { BlockValue, FloatValue, Value as BconfValue } from "bconfjs";
import type {
    BlockLiteralNode,
    DirectiveNode,
    DocumentNode,
    ErrorCode,
    KeyValueNode,
    ModifierNode,
    Node,
    Severity,
    StringChunk,
    KeyComponent,
    KeyPathNode,
    ResolverBranchNode,
    ResolverNode,
    Token,
} from "bconfjs/tooling";

/** UTF-16 code unit offsets into the source. `to` is just past the last character. */
export type Range = { from: number; to: number };

/** A place in a file. */
export type Location = { file: string; range: Range };

// --- Problems

export type ProblemCode =
    | ErrorCode
    /** A file that could not be loaded without permission. What it has is unknown. */
    | "import.not-loaded"
    /** A file with an error in it, which cannot be imported until that is fixed. */
    | "import.has-errors"
    | LintCode;

/** Something wrong in a document. */
export type Problem = {
    severity: Severity;
    /**
     * Set for an error that an evaluation may never get to, such as one in a branch, or that only
     * tools look at, such as one in an `@declare`. The document can be valid in spite of it.
     */
    isConditional?: true;
    code: ProblemCode;
    /** Says what is wrong, but neither where it is nor what to do about it. */
    reason: string;
    /**
     * What was probably meant, such as ``Did you mean `port`?``. It is written like `reason`, so
     * that `${reason}. ${advice}` is a message with both. What somebody could do about a problem is
     * in `fixes`.
     */
    advice?: string;
    /** Empty if there is no text to point at, such as at the end of the source. */
    range: Range;
    related: RelatedPlace[];
    /** What would solve it, with the most likely one first. */
    fixes?: Fix[];
    /** Set if the marked text does nothing, so that the document means the same without it. */
    isUnnecessary?: true;
    /** Set if the marked text is for something that should no longer be used. */
    isDeprecated?: true;
};

/** A change that would solve a problem. It is a guess, so a person has to choose it. */
export type Fix = {
    /** Plain text in one line. */
    title: string;
    edits: TextEdit[];
};

/** Another place that helps to understand a problem, such as the bracket that is never closed. */
export type RelatedPlace = {
    reason: string;
    range: Range;
    /** Only if it is in another file. */
    file?: string;
};

// --- Lint rules

export type LintCode =
    /** A key, value or function that its type or declaration says should no longer be used. */
    | "lint.deprecated"
    | "lint.already-set"
    | "lint.shadowed-variable"
    | "lint.changed-export"
    | "lint.unused-variable"
    | "lint.no-fallback"
    | "lint.variables-only"
    | "lint.variable-in-text"
    | "lint.impossible-condition"
    | "lint.unreachable-branch"
    | "lint.possibly-missing"
    | "lint.no-effect";

/**
 * What the problems of a rule are reported as, for each rule that should not have its default.
 * `all` is for the rules that are not listed.
 */
export type LintOptions = Partial<Record<LintCode | "all", Severity | "off">>;

/** What a rule reports, without what the options decide. */
export type Finding = Pick<
    Problem,
    "reason" | "advice" | "range" | "related" | "isUnnecessary" | "isDeprecated"
> & {
    /**
     * What would solve it. A function is only called for the problems that get fixes, which not all
     * do in a document with very many.
     */
    fixes?: Fix[] | (() => Fix[]);
};

export type LintRule = {
    /** What its problems are reported as by default. */
    severity: Severity;
    /** What it reports, in a sentence or two of Markdown. */
    description: string;
    /** The rules that would only repeat its problems, where they mark the same text. */
    replaces?: readonly LintCode[];
    check(analysis: Analysis): readonly Finding[];
};

/** A `// bconf-ignore` or `// bconf-ignore-file` comment. */
export type IgnoreComment = {
    /** The comment itself. */
    range: Range;
    /** The rules that it names, or none if it is for every lint rule. */
    rules: readonly string[];
    /**
     * Where the problems that it is for start: a line with what follows it in a string, or the
     * file.
     */
    target: Range;
    isForFile: boolean;
};

// --- Files

/**
 * Gives a workspace the files that it does not hold itself. Files are named by their URL, such as
 * `file:///app/main.bconf`.
 */
export type FileHost = {
    /** An error that it throws is the same as `not-found`. */
    read(file: string): FileResult | Promise<FileResult>;
    /**
     * Every file of the project, which is where `Workspace.references()` and `rename()` look for
     * uses. Without it, they only know the files that are open and what those import.
     */
    list?(): readonly string[] | Promise<readonly string[]>;
    /**
     * Whether a file belongs to the project, so that a rename can change it. Without it, only files
     * that are listed or open do.
     */
    isInProject?(file: string): boolean;
};

// --- References

/** A use of a name in one of the files. */
export type Reference = Location & {
    role: Occurrence["role"];
    /** Whether it is one of the places that define it. */
    isDefinition: boolean;
};

export type TextEdit = { range: Range; text: string };

/** What a rename changes in one file. */
export type FileEdit = {
    file: string;
    /** The text that the edits are for. */
    source: string;
    /** In source order. */
    edits: TextEdit[];
};

export type RenameResult =
    | { status: "renamed"; files: FileEdit[] }
    /** `place` is the name that is in the way, if that is the reason. */
    | { status: "refused"; reason: string; place?: Location };

export type FileResult =
    /**
     * `source` is text or UTF-8 bytes. Bytes that are not valid UTF-8 are reported at the import,
     * so prefer them to text that was already decoded. `file` is the URL that a redirect led to, if
     * there was one.
     */
    | { status: "loaded"; source: string | Uint8Array; file?: string }
    | { status: "not-found" }
    /** It may exist, but loading it needs permission first. */
    | { status: "not-allowed" };

// --- Values

export type Kind = "string" | "int" | "float" | "boolean" | "null" | "array" | "block";

/** `maybe` if only an evaluation could tell. */
export type Existence = "yes" | "maybe" | "no";

/** One step on the way to a value. The name of a variable includes its `$`. */
export type Segment = { type: "key" | "variable"; name: string } | { type: "index"; index: number };

/** What is known about a value. */
export type Value = PrimitiveValue | BlockInfo | ArrayInfo | UnknownValue;

/** Integers are `bigint` values if a `number` cannot hold them exactly. */
export type PrimitiveValue =
    | { kind: "string"; value: string }
    | { kind: "int"; value: number | bigint }
    | { kind: "float"; value: FloatValue }
    | { kind: "boolean"; value: boolean }
    | { kind: "null"; value: null };

/** A value that only an evaluation could tell, such as the result of `env()` or of a condition. */
export type UnknownValue = {
    kind: "unknown";
    /** What it can be. Has every kind if nothing is known about it. */
    kinds: readonly Kind[];
    /** The types that it matches, if a declaration has them. */
    types: readonly TypeInfo[];
    /**
     * The values that it can be, as far as they are known. If it can be one of a few blocks, there
     * is one block for all of them here, which has every key that one of them has. The same goes
     * for arrays.
     */
    options: readonly (PrimitiveValue | BlockInfo | ArrayInfo)[];
    /** Whether it is certainly one of `options`. */
    isComplete: boolean;
    /** Each value that it can be, with one for each block. Empty if they are not known. */
    readonly shapes: readonly Shape[];
    /** Whether there are more than the ones in `shapes`, because there can be millions. */
    readonly hasMoreShapes: boolean;
};

/** What a value is in some of the evaluations. */
export type Shape = {
    value: Value;
    /**
     * The branches that it is from, from the outermost one to the innermost one. Empty if something
     * else decides it, such as whether an argument of `coalesce()` is `null`.
     */
    branches: readonly ShapeBranch[];
};

/** A branch of a resolver, such as `$dev => 1`. */
export type ShapeBranch = {
    /** The condition as it is written, or `undefined` if more than one decides it. */
    condition: string | undefined;
    /** Whether the condition has to be met. It is the one of the other branch if not. */
    isMet: boolean;
    file: string;
    /** The first line of the value of the branch. */
    range: Range;
};

/**
 * A block, or what is known about one if it depends on a condition which one it is. A key that not
 * all of them have then exists `maybe`.
 *
 * Parts of it are only read when they are asked for, because values can be very large.
 */
export interface BlockInfo {
    readonly kind: "block";
    /** Whether it has no other keys than these. */
    readonly isComplete: boolean;
    /** What it describes, if it is a type that `@type` made. */
    readonly type: TypeInfo | undefined;
    /** In the order in which they were added. */
    keys(): string[];
    /** The variables that are declared in it. A copy of a block does not have them. */
    variables(): string[];
    /**
     * Each block that it can be, if it is one of a few. A key that this block may have then exists
     * or does not exist. Empty if it is always the same one.
     */
    readonly shapes: readonly Shape[];
    /** Whether there are more than the ones in `shapes`, because there can be millions. */
    readonly hasMoreShapes: boolean;
    /** Reads a key, or a variable if the name is one of `variables()`. */
    get(segment: Segment): Entry;
}

export interface ArrayInfo {
    readonly kind: "array";
    /** `undefined` if it is not known. */
    readonly length: number | undefined;
    /** Each array that it can be, like the ones of a block. */
    readonly shapes: readonly Shape[];
    /** Whether there are more than the ones in `shapes`, because there can be millions. */
    readonly hasMoreShapes: boolean;
    /** A negative index counts from the end. */
    get(index: number): Entry;
}

export type Entry = { exists: Existence; value: Value };

// --- Types

export type TypeKind =
    | "any"
    | "string"
    | "number"
    | "int"
    | "float"
    | "boolean"
    | "array"
    | "block"
    | "literal"
    | "union"
    | "type"
    | "self"
    | "word"
    | "void";

/** What is known about a type, such as the result of `@type`. */
export interface TypeInfo {
    readonly kind: TypeKind;
    /**
     * The type as plain data, which `findMismatches` from `bconfjs/tooling` can check values with.
     * What is not known is left out, so that it matches at least everything that the type does.
     */
    readonly data: BlockValue;
    /** Whether everything about the type is known. */
    readonly isComplete: boolean;
    /** The kinds of the values that can match it. */
    readonly kinds: readonly Kind[];
    /** Its `desc`. */
    readonly description: string | undefined;
    readonly isDeprecated: boolean;
    /** What the application uses if there is no value. */
    readonly default: BconfValue | undefined;
    /** The only primitives that match, or `undefined` if there is no list of them. */
    readonly values: readonly Exclude<BconfValue, BlockValue | BconfValue[]>[] | undefined;
    /** The types of a union, and nothing for the others. */
    readonly branches: readonly TypeInfo[];
    /** The keys that a block type lists by name. */
    readonly keys: readonly TypeKey[];
    /** The types that the value of a key has to match, which are none if it is not described. */
    typesOf(key: string): readonly TypeInfo[];
    /** The type of an item, or `undefined` if there cannot be one or it is not an array type. */
    itemType(index: number): TypeInfo | undefined;
    /** Writes it like the arguments of `@type`, without what is only for people. */
    toString(): string;
}

export type TypeKey = { name: string; isOptional: boolean; type: TypeInfo };

/** A type that can be written by its name. */
export type BuiltinType = {
    /** What it matches, in a sentence or two of Markdown. */
    description: string;
    /** A type for its details. */
    details: TypeInfo;
    /** Whether it can have contents, as in `array :: string`. */
    hasContents: boolean;
};

// --- Names

/** A variable in one block. A variable with the same name in another block is not the same one. */
export interface Variable {
    /** Includes the `$`. */
    readonly name: string;
    /** The file it is declared in. */
    readonly file: string;
    /** Where it is declared first. */
    readonly range: Range;
    /**
     * From the root of the file, with the variable itself at the end. Missing if it is in a block
     * that is not part of the document, such as an argument.
     */
    readonly path: readonly Segment[] | undefined;
    readonly isExported: boolean;
    /** Whether something in its own file reads it. */
    readonly isRead: boolean;
    /**
     * Whether it is in an argument of a function that is not known, which can read it without this
     * showing in the document.
     */
    readonly isExposed: boolean;
}

/**
 * One part of a path in the document, such as `$config` and `port` in `$config.port`.
 *
 * - `declare`: sets a key or variable that did not exist
 * - `write`: sets one that did, or a part of it
 * - `read`: uses its value
 * - `export`: a standalone variable in `@export`
 */
export interface Occurrence {
    readonly role: "declare" | "write" | "read" | "export";
    readonly range: Range;
    readonly segment: Segment;
    /** Which variable it is. Missing for keys, and for variables that are not known to exist. */
    readonly variable: Variable | undefined;
    /**
     * Where the key or variable is written first, which can be in another file. It stays the same
     * in copies and imports of a block, so occurrences with the same definition are the same key.
     * Missing for items, and for names that are not known to exist.
     */
    readonly definition: Location | undefined;
    /**
     * The keys or variables that it stands for, which `Workspace.rename()` changes together. A key
     * belongs to the block that it is written in, so in `{ ...$base; port = 80 }` it is not the
     * same one as the `port` of `$base`, although that is its `definition`. One that is read is the
     * key that its value comes from. There are more if that depends on a condition.
     */
    readonly definitions: readonly Location[];
    /** The value that it read, or that it has after the statement that sets it. */
    readonly entry: Entry;
    /** The value before the statement that sets it. The same as `entry` if it is only read. */
    readonly before: Entry;
}

// --- Statements and blocks

/**
 * A statement that assigns a value to a path, such as `server.port = 80`. The ones in a type are
 * not assignments.
 */
export interface Assignment {
    readonly node: KeyValueNode;
    /** Whether it is evaluated. */
    readonly isReached: Existence;
    /** Whether it is a `?=` that does nothing, because there already is a value. */
    readonly isSkipped: Existence;
    /** The last part of the path. Missing if a part of the path is not known. */
    readonly target: Occurrence | undefined;
}

/** A block that is written in the document as a value, and not as a type or in `@export`. */
export interface Block {
    readonly node: BlockLiteralNode;
    /** From the root of the file. Missing if it is not part of the document, such as an argument. */
    readonly path: readonly Segment[] | undefined;
    /** Whether it is evaluated. */
    readonly isReached: Existence;
    /** Whether it is in an argument of a function that is not known. */
    readonly isExposed: boolean;
    /**
     * What it has at the end of the file, with everything that was written to it since. `valueOf()`
     * has what it had at first.
     */
    readonly value: BlockInfo;
}

/** A resolver, such as `($dev => 1 | 2)`. A union in a type is not one. */
export interface Resolver {
    readonly node: ResolverNode;
    /** Whether it is evaluated. */
    readonly isReached: Existence;
    /**
     * Whether none of its branches is used, so that it fails. It is `no` for `($a => 1 | not($a) =>
     * 2)`, because one of the conditions is always met.
     */
    readonly isUnmatched: Existence;
}

/**
 * A part of a path that is read, but does not exist in a case that the document describes. The
 * document fails then. There is only one for each path, because nothing after it is read.
 */
export interface UncertainRead {
    /** The part of the path. */
    readonly range: Range;
    readonly segment: Segment;
    /** What comes before it, as it is written. */
    readonly owner: string | undefined;
    /** What the value before it can be that has no keys or items, such as `null`. */
    readonly kinds: readonly Kind[];
    /** The condition that decides it, if there is only one, and whether it is missing if it is met. */
    readonly condition: { text: string; isMet: boolean } | undefined;
    /** The branches that do not have it. */
    readonly branches: readonly ShapeBranch[];
}

/** A name that can be used at a position. It may not exist if a condition decides that. */
export type VisibleVariable = Entry & { variable: Variable };

// --- Imports and calls

export interface Import {
    readonly range: Range;
    /** The path as it is written, without quotes. */
    readonly path: Range;
    /** URL of the file, or `undefined` if it is not known. */
    readonly file: string | undefined;
    /**
     * `invalid` if the file is not UTF-8, and `skipped` if the import is in a part of the document
     * that is never evaluated.
     */
    readonly status:
        | "loaded"
        | "not-found"
        | "not-allowed"
        | "invalid"
        | "circular"
        | "unknown"
        | "skipped";
}

/** A call of a modifier or directive. */
export interface Call {
    readonly node: ModifierNode | DirectiveNode;
    /** Whether it is evaluated. */
    readonly isReached: Existence;
    readonly isBuiltin: boolean;
    /** What it is assigned to, such as `$Port`. For an argument, the directive that has it. */
    readonly name: string | undefined;
}

/** A directive whose arguments are being written. */
export type OpenDirective = {
    /** With its `@`. */
    name: string;
    /** The offset of the name. */
    start: number;
    /** The arguments before the position, as they are written. */
    args: readonly string[];
    /**
     * What the next argument of `@type`, `@schema` or `@declare` is for. The `kind` and the `name`
     * are the ones of a declaration.
     */
    role: "kind" | "name" | "type" | "details" | "separator" | undefined;
};

/** An `@declare` in the document or in a file it imports. */
export type FunctionDeclaration = {
    type: "modifier" | "directive";
    /** Without the `@` of a directive. */
    name: string;
    file: string;
    node: DirectiveNode;
    signature: Signature;
    /** Whether a directive can be used as a statement even if it has a result. */
    isDiscardable: boolean;
    /** Whether everything in it is known. */
    isComplete: boolean;
};

/** A parameter of a modifier or directive. */
export type Parameter = {
    name: string;
    /** The kinds of the values that it takes. A word that is an argument has none. */
    kinds: readonly Kind[];
    /** Missing for the built-in functions. */
    type?: TypeInfo;
    isOptional?: boolean;
    /** The last parameter, which any number of arguments can be for. */
    isVariadic?: boolean;
};

export type Signature = {
    parameters: readonly Parameter[];
    returns: readonly Kind[];
    /** Missing for the built-in functions. */
    returnType?: TypeInfo;
    /** What it does, in a sentence or two of Markdown. The one of a declaration is plain text. */
    description: string;
    isDeprecated?: boolean;
};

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

// --- Completion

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

// --- Tracing

/** A statement that is a part of where a value comes from. */
export type TracedLocation = Location & {
    /** The text of the statement. */
    source: string;
    /** The part of the statement that says what it sets: its key, or all of it for a spread. */
    target: Range;
};

export type TraceStep = {
    /**
     * - `used`: it set the value, or a part of it.
     * - `replaced`: a later step set the value again.
     * - `skipped`: it is a `?=`, and the value was already set.
     * - `possible`: it is only known that it can set the value, such as a spread of an unknown block.
     */
    status: "used" | "replaced" | "skipped" | "possible";
    location: TracedLocation;
    /**
     * The statements that brought the value here from where this step is, such as a spread or `port
     * = $port`.
     */
    through: TracedLocation[];
};

export type Trace = {
    /** In the order in which they are evaluated. */
    steps: TraceStep[];
    /** Whether these are all of the steps. References can lead to more of them than anyone can read. */
    isComplete: boolean;
};

/** A statement to show for a trace. `through` passes on the value of the statements before it. */
export type TracedStatement = { location: TracedLocation; status: TraceStep["status"] | "through" };

// --- Entry points

/**
 * What a file means. It describes one version of the file and of everything it imports, and never
 * changes.
 */
export interface Analysis {
    readonly file: string;
    readonly source: string;
    readonly document: DocumentNode;
    readonly tokens: readonly Token[];
    /** In source order. Has the ones of the lint rules that are not off. */
    readonly problems: readonly Problem[];
    /** The ones of `problems` that no lint rule found, so that a rule can look at them. */
    readonly documentProblems: readonly Problem[];
    /** What comments in the file say about lint rules. `lint()` leaves those problems out. */
    readonly ignoreComments: readonly IgnoreComment[];
    /** Where something is used that its type or declaration says should no longer be. */
    readonly deprecations: readonly Finding[];
    /** Whether the parser left out a part of the file, or had to guess where a block ends. */
    readonly hasSyntaxErrors: boolean;
    /** Every variable that is declared in the file, in the order in which they are evaluated. */
    readonly variables: readonly Variable[];
    /** The variables that a file which imports this one can use, by name. */
    readonly exports: ReadonlyMap<string, VisibleVariable>;
    /** In source order. */
    readonly occurrences: readonly Occurrence[];
    /** In the order in which they are evaluated. */
    readonly assignments: readonly Assignment[];
    /** In the order in which they are evaluated. */
    readonly blocks: readonly Block[];
    /** In the order in which they are evaluated. */
    readonly resolvers: readonly Resolver[];
    /** In a part that is never evaluated, or in an argument of `defined()`, there are none. */
    readonly uncertainReads: readonly UncertainRead[];
    readonly imports: readonly Import[];
    readonly calls: readonly Call[];
    /** Every `@declare` in the file and in the files that it imports. */
    readonly declarations: readonly FunctionDeclaration[];
    /**
     * Whether a `ref()` or `defined()` reads a path that is not written in the document as it is.
     * No occurrence shows what it reads.
     */
    readonly hasUnknownReads: boolean;
    /** What the file evaluates to. */
    readonly root: BlockInfo;

    /** The part of a path at an offset, also if the offset is just after it. */
    occurrenceAt(offset: number): Occurrence | undefined;

    /** The parts of paths that start in a range, in source order. */
    occurrencesIn(range: Range): Occurrence[];

    /**
     * Whether a name is also written in text that is not valid, or in a comment of a file that has
     * such text. No occurrence shows that.
     */
    isInInvalidText(name: string): boolean;

    /**
     * Every use in the file of a variable, or of a key by its definition, also from another file.
     * `Workspace.references()` finds the ones in all files.
     */
    occurrencesOf(target: Variable | Location | Occurrence): Occurrence[];

    /** The variables that can be used at an offset, by name. */
    variablesAt(offset: number): Map<string, VisibleVariable>;

    /** The variable that a name stands for at an offset. */
    variableAt(name: string, offset: number): VisibleVariable | undefined;

    /** The document as `ref()` sees it at an offset. */
    rootAt(offset: number): BlockInfo;

    /** The nodes around an offset, from the document to the innermost one. */
    nodesAt(offset: number): SyntaxNode[];

    /** The value of an expression in the document, or `undefined` if it is not part of it. */
    valueOf(node: Node): Value | undefined;

    /** Reads a path from the root of the file, after everything in it was evaluated. */
    get(path: readonly Segment[]): Entry;

    /**
     * What a name has to match: the types that a schema or the details of a type have for a key
     * that is set, or the ones that a declaration has for a value that is read. The branches of a
     * union are left out if the other keys do not fit them. Empty if nothing describes it.
     */
    typesOf(occurrence: Occurrence): readonly TypeInfo[];

    /** The types of the keys that can be written in the block around an offset. */
    blockTypesAt(offset: number): readonly TypeInfo[];

    /** The types that a value at an offset has to match, also if it is not written yet. */
    valueTypesAt(offset: number): readonly TypeInfo[];

    /** The directive that an argument at an offset would be for, also if it is not written yet. */
    directiveAt(offset: number): OpenDirective | undefined;

    /** What can be written at an offset, with what is expected there first. */
    completionsAt(offset: number): Completion[];

    /** The function whose name is at an offset, also if the offset is just after it. */
    functionAt(offset: number): FunctionName | undefined;

    /** The innermost call that has an argument at an offset, also if it is not written yet. */
    callAt(offset: number): OpenCall | undefined;

    /** The built-in type whose name is at an offset, such as `int` in `@type int`. */
    builtinTypeAt(offset: number): (BuiltinType & { name: string; range: Range }) | undefined;

    /** The import whose directive is around an offset. */
    importAt(offset: number): Import | undefined;

    /** The signature of a function that is built in or declared. The name has no `@`. */
    signatureOf(type: "modifier" | "directive", name: string): Signature | undefined;

    /** Where a value comes from: one at a path from the root of the file, or one in the document. */
    trace(target: readonly Segment[] | Occurrence): Trace;
}

/** Everything that a document consists of. */
export type SyntaxNode =
    | DocumentNode
    | Node
    | KeyComponent
    | KeyPathNode
    | ResolverBranchNode
    | StringChunk;
