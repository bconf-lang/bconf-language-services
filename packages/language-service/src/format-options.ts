/** How to format a document. An option that is left out has its default. */
export type FormatOptions = {
    /** How many spaces each level is indented by, or `"tab"`. */
    indent?: number | "tab";
    maxConsecutiveBlankLines?: number;
    splitStatements?: Split;
    splitArrayItems?: Split;
    splitArguments?: Split;
    splitBranches?: Split;
    semicolons?: "never" | "always" | "preserve";
    trailingCommas?: Separator;
    leadingPipes?: Separator;
    blockSpacing?: boolean;
    arraySpacing?: boolean;
    /** How many spaces are before a comment that follows something on its line. */
    commentSpacing?: number | "preserve";
    alignComments?: boolean;
};

/** Which brackets have each of their parts on a line of its own. */
export type Split = "never" | "multiline" | "always";

/** Whether to write a separator that means nothing, before the first or after the last part. */
export type Separator = "never" | "multiline" | "preserve";

type Option<T> = {
    default: T;
    /** What it does, in a sentence or two of Markdown. The documentation shows it as well. */
    description: string;
    /** The texts that it can be. */
    values?: readonly T[];
    /** The numbers that it can be, if it can be one. */
    range?: { min: number; max: number };
};

const SPLITS = ["never", "multiline", "always"] as const;
const SEPARATORS = ["never", "multiline", "preserve"] as const;

/** Every option, with its default, what it can be and what it does. */
export const FORMAT_OPTIONS: {
    readonly [Name in keyof FormatOptions]-?: Option<NonNullable<FormatOptions[Name]>>;
} = {
    indent: {
        default: 4,
        description:
            'How many spaces each level is indented by, or `"tab"`. Editors use their own setting for this.',
        values: ["tab"],
        range: { min: 1, max: 16 },
    },
    maxConsecutiveBlankLines: {
        default: 1,
        description: "How many blank lines in a row are kept. More than that are removed.",
        range: { min: 0, max: 100 },
    },
    splitStatements: {
        default: "never",
        description:
            '`"never"` keeps statements such as `host = "a"; port = 80` on one line. `"multiline"` puts each of them on its own line, unless the whole block is on one line. `"always"` also splits a block such as `{ a = 1; b = 2 }`.',
        values: SPLITS,
    },
    splitArrayItems: {
        default: "never",
        description: "The same as `splitStatements`, for the items of an array.",
        values: SPLITS,
    },
    splitArguments: {
        default: "never",
        description: "The same as `splitStatements`, for the arguments of a modifier.",
        values: SPLITS,
    },
    splitBranches: {
        default: "never",
        description: "The same as `splitStatements`, for the branches of a resolver.",
        values: SPLITS,
    },
    semicolons: {
        default: "never",
        description:
            'Whether the last statement of a line ends with a semicolon. `"preserve"` keeps what is written. The ones between two statements on a line always stay.',
        values: ["never", "always", "preserve"],
    },
    trailingCommas: {
        default: "multiline",
        description:
            'Whether there is a comma after the last item or argument. `"multiline"` writes one if the closing bracket is on another line, and `"preserve"` keeps what is written.',
        values: SEPARATORS,
    },
    leadingPipes: {
        default: "preserve",
        description:
            'Whether there is a `|` before the first branch of a resolver. `"multiline"` writes one if there are several branches and the first one starts on its own line, and `"preserve"` keeps what is written.',
        values: SEPARATORS,
    },
    blockSpacing: {
        default: true,
        description: "Whether there are spaces inside the brackets of a block, as in `{ a = 1 }`.",
    },
    arraySpacing: {
        default: false,
        description: "Whether there are spaces inside the brackets of an array, as in `[ 1, 2 ]`.",
    },
    commentSpacing: {
        default: "preserve",
        description:
            'How many spaces are before a comment that follows something on its line. `"preserve"` keeps what is written.',
        values: ["preserve"],
        range: { min: 1, max: 100 },
    },
    alignComments: {
        default: false,
        description:
            "Whether the comments at the end of lines that follow each other start in the same column. The longest line has the `commentSpacing`, or one space if that is preserved.",
    },
};

/**
 * Reads options from settings, and leaves out what is not an option, or not a value that it can
 * have.
 */
export function readFormatOptions(value: unknown): FormatOptions {
    return Object.fromEntries(
        Object.entries(value ?? {}).filter(([name, setting]) => {
            const option = Object.hasOwn(FORMAT_OPTIONS, name)
                ? (FORMAT_OPTIONS[name as keyof FormatOptions] as Option<unknown>)
                : undefined;
            return option !== undefined && isValid(option, setting);
        }),
    );
}

function isValid({ default: standard, values, range }: Option<unknown>, value: unknown): boolean {
    return typeof value === "number"
        ? range !== undefined && Number.isInteger(value) && range.min <= value && value <= range.max
        : typeof value === "boolean"
          ? typeof standard === "boolean"
          : values?.includes(value) === true;
}

export function withDefaults(options: FormatOptions): Required<FormatOptions> {
    const defaults = Object.fromEntries(
        Object.entries(FORMAT_OPTIONS).map(([name, option]) => [name, option.default]),
    );
    return { ...(defaults as Required<FormatOptions>), ...options };
}
