/** How to format a document. An option that is left out has its default. */
export type FormatOptions = {
    /**
     * Whether lines are indented by tabs instead of spaces.
     *
     * @default false
     */
    useTabs?: boolean;
    /**
     * How many spaces each level is indented by, if it is not by tabs. From 1 to 16.
     *
     * @default 4
     */
    indentWidth?: number;
    /**
     * How many blank lines in a row are kept. More than that are removed. From 0 to 100.
     *
     * @default 1
     */
    maxConsecutiveBlankLines?: number;
    /**
     * Whether each statement goes on its own line.
     *
     * - `"never"`: Statements such as `host = "a"; port = 80` stay on one line.
     * - `"multiline"`: They do, except in a block that is all on one line.
     * - `"always"`: They do, also in a block such as `{ a = 1; b = 2 }`.
     *
     * @default "never"
     */
    splitStatements?: Split;
    /**
     * Whether each item of an array goes on its own line.
     *
     * - `"never"`: Items stay on the lines that they are on.
     * - `"multiline"`: They do, except in an array that is all on one line.
     * - `"always"`: They do in every array with several items.
     *
     * @default "never"
     */
    splitArrayItems?: Split;
    /**
     * Whether each argument of a modifier goes on its own line.
     *
     * - `"never"`: Arguments stay on the lines that they are on.
     * - `"multiline"`: They do, except in a call that is all on one line.
     * - `"always"`: They do in every call with several arguments.
     *
     * @default "never"
     */
    splitArguments?: Split;
    /**
     * Whether each branch of a resolver goes on its own line.
     *
     * - `"never"`: Branches stay on the lines that they are on.
     * - `"multiline"`: They do, except in a resolver that is all on one line.
     * - `"always"`: They do in every resolver with several branches.
     *
     * @default "never"
     */
    splitBranches?: Split;
    /**
     * Whether the last statement of a line ends with a semicolon. The ones between two statements
     * on a line always stay.
     *
     * - `"never"`: It does not.
     * - `"always"`: It does.
     * - `"preserve"`: Every semicolon stays as it is written.
     *
     * @default "never"
     */
    semicolons?: "never" | "always" | "preserve";
    /**
     * Whether there is a comma after the last item of an array or the last argument.
     *
     * - `"never"`: There is none.
     * - `"multiline"`: There is one if the closing bracket is on another line.
     * - `"preserve"`: It stays as it is written.
     *
     * @default "multiline"
     */
    trailingCommas?: Separator;
    /**
     * Whether there is a `|` before the first branch of a resolver.
     *
     * - `"never"`: There is none.
     * - `"multiline"`: There is one if there are several branches and the first one starts on its own
     *   line.
     * - `"preserve"`: It stays as it is written.
     *
     * @default "preserve"
     */
    leadingPipes?: Separator;
    /**
     * Whether there are spaces inside the brackets of a block, as in `{ a = 1 }`.
     *
     * @default true
     */
    blockSpacing?: boolean;
    /**
     * Whether there are spaces inside the brackets of an array, as in `[ 1, 2 ]`.
     *
     * @default false
     */
    arraySpacing?: boolean;
    /**
     * Whether the comments at the end of lines that follow each other start in the same column.
     *
     * - `"never"`: Each of them has the `commentSpacing` before it.
     * - `"always"`: They do, and the longest line has the `commentSpacing`.
     * - `"preserve"`: The space before them stays as it is written.
     *
     * @default "preserve"
     */
    alignComments?: "never" | "always" | "preserve";
    /**
     * How many spaces are before a comment that follows something on its line, unless
     * `alignComments` is `"preserve"`. From 1 to 100.
     *
     * @default 1
     */
    commentSpacing?: number;
};

/** Which brackets have each of their parts on a line of its own. */
export type Split = "never" | "multiline" | "always";

/** Whether to write a separator that means nothing, before the first or after the last part. */
export type Separator = "never" | "multiline" | "preserve";

/**
 * What an option is, as data that a tool with options of its own can use. Each option has one type,
 * because in many tools it can't have several.
 */
export type FormatOption =
    | (Describes<boolean> & { type: "boolean" })
    | (Describes<number> & { type: "integer"; min: number; max: number })
    | ChoiceOption<string>;

type Describes<T> = {
    default: T;
    /** What it is about, in a sentence or two of Markdown. */
    description: string;
};

type ChoiceOption<T extends string> = Describes<T> & {
    type: "choice";
    /** What it can be, with a sentence of Markdown about what that does. */
    choices: readonly { value: T; description: string }[];
};

type OptionFor<T> = [T] extends [string] ? ChoiceOption<T> : Extract<FormatOption, { default: T }>;

/** Every option, with what it can be and what it does. */
export const FORMAT_OPTIONS: {
    readonly [Name in keyof FormatOptions]-?: OptionFor<NonNullable<FormatOptions[Name]>>;
} = {
    useTabs: {
        type: "boolean",
        default: false,
        description: "Whether lines are indented by tabs instead of spaces.",
    },
    indentWidth: {
        type: "integer",
        default: 4,
        min: 1,
        max: 16,
        description: "How many spaces each level is indented by, if it is not by tabs.",
    },
    maxConsecutiveBlankLines: {
        type: "integer",
        default: 1,
        min: 0,
        max: 100,
        description: "How many blank lines in a row are kept. More than that are removed.",
    },
    splitStatements: {
        type: "choice",
        default: "never",
        description: "Whether each statement goes on its own line.",
        choices: [
            {
                value: "never",
                description: 'Statements such as `host = "a"; port = 80` stay on one line.',
            },
            {
                value: "multiline",
                description: "They do, except in a block that is all on one line.",
            },
            {
                value: "always",
                description: "They do, also in a block such as `{ a = 1; b = 2 }`.",
            },
        ],
    },
    splitArrayItems: {
        type: "choice",
        default: "never",
        description: "Whether each item of an array goes on its own line.",
        choices: [
            { value: "never", description: "Items stay on the lines that they are on." },
            {
                value: "multiline",
                description: "They do, except in an array that is all on one line.",
            },
            { value: "always", description: "They do in every array with several items." },
        ],
    },
    splitArguments: {
        type: "choice",
        default: "never",
        description: "Whether each argument of a modifier goes on its own line.",
        choices: [
            { value: "never", description: "Arguments stay on the lines that they are on." },
            {
                value: "multiline",
                description: "They do, except in a call that is all on one line.",
            },
            { value: "always", description: "They do in every call with several arguments." },
        ],
    },
    splitBranches: {
        type: "choice",
        default: "never",
        description: "Whether each branch of a resolver goes on its own line.",
        choices: [
            { value: "never", description: "Branches stay on the lines that they are on." },
            {
                value: "multiline",
                description: "They do, except in a resolver that is all on one line.",
            },
            { value: "always", description: "They do in every resolver with several branches." },
        ],
    },
    semicolons: {
        type: "choice",
        default: "never",
        description:
            "Whether the last statement of a line ends with a semicolon. The ones between two statements on a line always stay.",
        choices: [
            { value: "never", description: "It does not." },
            { value: "always", description: "It does." },
            { value: "preserve", description: "Every semicolon stays as it is written." },
        ],
    },
    trailingCommas: {
        type: "choice",
        default: "multiline",
        description:
            "Whether there is a comma after the last item of an array or the last argument.",
        choices: [
            { value: "never", description: "There is none." },
            {
                value: "multiline",
                description: "There is one if the closing bracket is on another line.",
            },
            { value: "preserve", description: "It stays as it is written." },
        ],
    },
    leadingPipes: {
        type: "choice",
        default: "preserve",
        description: "Whether there is a `|` before the first branch of a resolver.",
        choices: [
            { value: "never", description: "There is none." },
            {
                value: "multiline",
                description:
                    "There is one if there are several branches and the first one starts on its own line.",
            },
            { value: "preserve", description: "It stays as it is written." },
        ],
    },
    blockSpacing: {
        type: "boolean",
        default: true,
        description: "Whether there are spaces inside the brackets of a block, as in `{ a = 1 }`.",
    },
    arraySpacing: {
        type: "boolean",
        default: false,
        description: "Whether there are spaces inside the brackets of an array, as in `[ 1, 2 ]`.",
    },
    alignComments: {
        type: "choice",
        default: "preserve",
        description:
            "Whether the comments at the end of lines that follow each other start in the same column.",
        choices: [
            { value: "never", description: "Each of them has the `commentSpacing` before it." },
            {
                value: "always",
                description: "They do, and the longest line has the `commentSpacing`.",
            },
            { value: "preserve", description: "The space before them stays as it is written." },
        ],
    },
    commentSpacing: {
        type: "integer",
        default: 1,
        min: 1,
        max: 100,
        description:
            'How many spaces are before a comment that follows something on its line, unless `alignComments` is `"preserve"`.',
    },
};

/**
 * Reads options from settings, and leaves out what is not an option, or not a value that it can
 * have.
 */
export function readFormatOptions(value: unknown): FormatOptions {
    return Object.fromEntries(
        Object.entries(value ?? {}).filter(
            ([name, setting]) =>
                Object.hasOwn(FORMAT_OPTIONS, name) &&
                isValid(FORMAT_OPTIONS[name as keyof FormatOptions], setting),
        ),
    );
}

function isValid(option: FormatOption, value: unknown): boolean {
    if (option.type === "choice") {
        return option.choices.some((choice) => choice.value === value);
    }
    if (option.type === "boolean") {
        return typeof value === "boolean";
    }
    return Number.isInteger(value) && option.min <= Number(value) && Number(value) <= option.max;
}

export function withDefaults(options: FormatOptions): Required<FormatOptions> {
    return Object.fromEntries(
        Object.entries(FORMAT_OPTIONS).map(([name, option]) => [
            name,
            // Tools often pass on options that nobody has set.
            options[name as keyof FormatOptions] ?? option.default,
        ]),
    ) as Required<FormatOptions>;
}
