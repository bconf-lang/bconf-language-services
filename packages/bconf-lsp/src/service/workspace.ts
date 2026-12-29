import { FileAnalysis } from "./analysis.ts";
import { evaluateFile } from "./evaluate.ts";
import { isRemote } from "./imports.ts";
import { findUses, toReferences } from "./references.ts";
import { renameIn } from "./rename.ts";
import type { Module } from "./state.ts";
import { Syntax } from "./syntax.ts";
import type {
    Analysis,
    Existence,
    FileHost,
    FileResult,
    LintOptions,
    Reference,
    RenameResult,
} from "./types.ts";

/** Loads and analyzes the files that a file imports. */
export type ImportLoader = {
    /**
     * @param isReached Whether the import is certainly evaluated
     * @param depth How many expressions of the file it is nested in
     */
    load: (file: string, isReached: boolean, depth: number) => LoadedImport;
    /** Whether an imported file imports the one it is imported in, directly or not. */
    isCircular: (file: string) => Existence;
};

export type LoadedImport =
    | { status: "loaded"; file: string; module: Module }
    | {
          status: "not-found" | "not-allowed" | "invalid" | "circular";
          file?: string | undefined;
          module?: undefined;
      };

type Evaluated = {
    analysis: FileAnalysis;
    /** Whether it depends on which file was asked for, or on one that is not read yet. */
    isProvisional: boolean;
};

type Loaded = LoadedImport & { analysis?: FileAnalysis; isProvisional: boolean };

/** What the host said about a file, once it is decoded. */
type FileText =
    | { status: "loaded"; source: string; file?: string | undefined }
    | { status: "invalid"; file?: string | undefined }
    | { status: "not-found" | "not-allowed"; file?: undefined };

type Reading = {
    result: FileText;
    /** Set until there is a result. */
    done: Promise<void> | undefined;
    /** Whether it has to be read again, because it may have changed. */
    isStale: boolean;
};

/** One version of a file. */
type Version = {
    syntax: Syntax;
    /** The files that it imports, also if they don't exist. */
    imports: Set<string>;
};

/** How deeply imports can be nested. Links between folders could make them go on forever. */
const MAX_DEPTH = 100;
/**
 * How many expressions all of the imports can be nested in, which keeps this from running out of
 * stack.
 */
const MAX_NESTING = 600;

/**
 * What finding out about one file needs. Files that import each other cannot all be evaluated
 * before each other, so what is found out about them here depends on which one was asked for. It is
 * not used for anything else.
 */
class Run {
    /** Files that are evaluated, each because the one before it imports it. */
    active = new Set<string>();
    /** How many expressions their imports are nested in. */
    nesting = 0;
    provisional = new Map<string, Evaluated>();
    /** What files import, and whether they certainly do. */
    imports = new Map<string, Map<string, boolean>>();
    /** Files that were read again if they are stale, as well as everything that they import. */
    checked = new Set<string>();
    /** What has to be read first. */
    pending = new Set<Promise<void>>();

    /** @returns Whether a file imports another one, directly or not */
    leadsTo(from: string, to: string): Existence {
        if (from === to || this.#findPath(from, to, true)) {
            return "yes";
        }
        return this.#findPath(from, to, false) ? "maybe" : "no";
    }

    /** @param isCertain Whether to only follow imports that are certainly evaluated */
    #findPath(from: string, to: string, isCertain: boolean): boolean {
        const found = new Set([from]);
        for (const file of found) {
            for (const [target, isReached] of this.imports.get(file) ?? []) {
                if (isReached || !isCertain) {
                    found.add(target);
                }
            }
        }
        return found.has(to);
    }
}

export type WorkspaceOptions = {
    lint?: LintOptions | undefined;
};

/**
 * The files that belong together. It holds the ones that are open, and reads what they import from
 * its host. An analysis is kept until something that it depends on changes.
 *
 * The methods that change something return the files that have to be analyzed again, which are the
 * file itself and everything that imports it.
 */
export class Workspace {
    #host: FileHost;
    #lint: LintOptions;
    /** The text of the files that are held here. */
    #open = new Map<string, string>();
    /** What the host said about the others. */
    #readings = new Map<string, Reading>();
    /** Where the host found a file, if that was somewhere else. */
    #redirects = new Map<string, string>();
    #versions = new Map<string, Version>();
    #analyses = new Map<string, Evaluated>();

    constructor(host: FileHost, { lint = {} }: WorkspaceOptions = {}) {
        this.#host = host;
        this.#lint = lint;
    }

    /** Changes which lint rules there are, and what their problems are reported as. */
    setLint(options: LintOptions): string[] {
        this.#lint = options;
        // What the files mean stays the same, so they are not evaluated again.
        for (const evaluated of this.#analyses.values()) {
            evaluated.analysis = new FileAnalysis(evaluated.analysis.module, options);
        }
        return [...this.#versions.keys()];
    }

    /** Holds the text of a file, which is used instead of what the host has. */
    open(file: string, source: string): string[] {
        if (this.#open.get(file) === source) {
            return [];
        }
        this.#open.set(file, source);
        return this.#invalidate([file]);
    }

    /** Stops holding a file, so that the host has it again. */
    close(file: string): string[] {
        return this.#open.delete(file) ? this.refresh(file) : [];
    }

    /** Has to be called when what the host has for a file changed, or for all files without one. */
    refresh(file?: string): string[] {
        if (file === undefined) {
            for (const reading of this.#readings.values()) {
                reading.isStale = true;
            }
            return [...this.#versions.keys()];
        }
        this.#readings.delete(file);
        // What the host has does not matter while the file is held here.
        const changed = this.#open.has(file) ? [] : [file];
        for (const [from, to] of this.#redirects) {
            if (to === file) {
                this.#readings.delete(from);
                changed.push(from);
            } else if (from === file) {
                changed.push(to);
            }
        }
        return changed.length === 0 ? [] : this.#invalidate(changed);
    }

    /** Every file that imports it, directly or not. Only knows files that were analyzed. */
    importersOf(file: string): string[] {
        const files = this.#findImporters([file]);
        files.delete(file);
        return [...files];
    }

    /**
     * Finds every use of the key or variable at an offset, in the files that are open, what they
     * import, and the files that the host lists. This reads the whole project again, unless it is a
     * variable that other files cannot use.
     *
     * @returns `undefined` if there is no name, or nothing is known about it
     */
    async references(file: string, offset: number): Promise<Reference[] | undefined> {
        const uses = await findUses(new Snapshot(this.#host, this.#open), file, offset);
        return uses && toReferences(uses);
    }

    /**
     * Finds what to change to rename the key or variable at an offset. It changes nothing itself.
     *
     * Files outside of the project are left alone, as well as uses that only an evaluation could
     * tell. It is refused if the new name is not valid, or already means something else.
     */
    rename(file: string, offset: number, name: string): Promise<RenameResult> {
        return renameIn(new Snapshot(this.#host, this.#open), file, offset, name);
    }

    /** Resolves to `undefined` if the file cannot be loaded. */
    async analyze(file: string): Promise<Analysis | undefined> {
        while (true) {
            const run = new Run();
            const { analysis } = this.#load(file, run, 0);
            if (run.pending.size === 0) {
                return analysis;
            }
            // Anything can change in the meantime, so this starts over.
            // oxlint-disable-next-line no-await-in-loop
            await Promise.all(run.pending);
        }
    }

    /** @param depth How many expressions the import is nested in */
    #load(file: string, run: Run, depth: number): Loaded {
        const { active, pending } = run;
        if (this.#readStale(file, run)) {
            return { status: "not-allowed", isProvisional: true };
        }
        const result = this.#readFile(file);
        if (result instanceof Promise) {
            pending.add(result);
            return { status: "not-allowed", isProvisional: true };
        }
        if (result.status !== "loaded") {
            return { status: result.status, isProvisional: false };
        }

        const { file: id = file, source } = result;
        if (active.has(id)) {
            return { status: "circular", file: id, isProvisional: true };
        }
        const kept = this.#analyses.get(id);
        const known =
            kept?.analysis.source === source && (active.size === 0 || !kept.isProvisional)
                ? kept
                : run.provisional.get(id);
        if (known !== undefined) {
            return { status: "loaded", file: id, module: known.analysis.module, ...known };
        }
        if (active.size >= MAX_DEPTH || run.nesting + depth > MAX_NESTING) {
            return { status: "not-allowed", file: id, isProvisional: true };
        }

        run.nesting += depth;
        active.add(id);
        const evaluated = this.#evaluate(id, source, run);
        active.delete(id);
        run.nesting -= depth;

        if (evaluated.isProvisional && active.size > 0) {
            run.provisional.set(id, evaluated);
        } else if (!evaluated.isProvisional || pending.size === 0) {
            this.#analyses.set(id, evaluated);
        }
        return { status: "loaded", file: id, module: evaluated.analysis.module, ...evaluated };
    }

    #evaluate(id: string, source: string, run: Run): Evaluated {
        let version = this.#versions.get(id);
        if (version?.syntax.source !== source) {
            version = { syntax: new Syntax(source), imports: new Set() };
            this.#versions.set(id, version);
        }
        const { syntax, imports: files } = version;
        const imports = new Map<string, boolean>();
        run.imports.set(id, imports);
        let isProvisional = false;
        const module = evaluateFile(id, syntax, {
            load: (target, isReached, depth) => {
                const loaded = this.#load(target, run, depth);
                const { file = target } = loaded;
                files.add(target).add(file);
                imports.set(file, isReached || imports.get(file) === true);
                isProvisional ||= loaded.isProvisional;
                return loaded;
            },
            isCircular: (target) => run.leadsTo(target, id),
        });
        return { analysis: new FileAnalysis(module, this.#lint), isProvisional };
    }

    /** @returns A promise if it has to be read first */
    #readFile(file: string): FileText | Promise<void> {
        const source = this.#open.get(file);
        if (source !== undefined) {
            return { status: "loaded", source };
        }
        const { result, done } = this.#readings.get(file) ?? this.#startReading(file);
        if (done !== undefined) {
            return done;
        }
        const { file: target } = result;
        if (target === undefined) {
            return result;
        }
        this.#redirects.set(file, target);
        const held = this.#open.get(target);
        return held === undefined ? result : { status: "loaded", source: held, file: target };
    }

    /**
     * Reads what may have changed again, for a file and everything that it imports. This is done
     * before an analysis is used again, and reads all of them at the same time.
     *
     * @returns Whether that takes some time
     */
    #readStale(start: string, { checked, pending }: Run): boolean {
        const { size } = pending;
        const files = [start];
        for (let file = files.pop(); file !== undefined; file = files.pop()) {
            if (checked.has(file)) {
                continue;
            }
            checked.add(file);
            let reading = this.#open.has(file) ? undefined : this.#readings.get(file);
            if (reading?.isStale === true) {
                reading = this.#startReading(file, reading.result);
            }
            if (reading?.done !== undefined) {
                pending.add(reading.done);
            }
            files.push(...(this.#versions.get(file)?.imports ?? []));
        }
        return pending.size > size;
    }

    /** @param before What was read the last time, if anything still depends on it */
    #startReading(file: string, before?: FileText): Reading {
        const reading: Reading = {
            result: before ?? NOT_FOUND,
            done: undefined,
            isStale: false,
        };
        this.#readings.set(file, reading);
        const finish = (found: FileResult): void => {
            const result = decode(found);
            reading.done = undefined;
            reading.result = result;
            const isCurrent = this.#readings.get(file) === reading;
            if (isCurrent && before !== undefined && !isSame(before, result)) {
                this.#redirects.delete(file);
                this.#invalidate([file]);
            }
        };
        let answer: FileResult | Promise<FileResult> = NOT_FOUND;
        try {
            answer = this.#host.read(file);
        } catch {}
        if (answer instanceof Promise) {
            reading.done = answer.catch(() => NOT_FOUND).then(finish);
        } else {
            finish(answer);
        }
        return reading;
    }

    /** Forgets what was found out about files and everything that depends on them. */
    #invalidate(files: readonly string[]): string[] {
        const affected = this.#findImporters(files);
        for (const file of affected) {
            this.#analyses.delete(file);
        }
        return [...affected];
    }

    /** @returns The files and every file that imports one of them, directly or not */
    #findImporters(files: readonly string[]): Set<string> {
        const importers = new Map<string, string[]>();
        for (const [importer, { imports }] of this.#versions) {
            for (const target of imports) {
                const others = importers.get(target);
                if (others === undefined) {
                    importers.set(target, [importer]);
                } else {
                    others.push(importer);
                }
            }
        }

        const found = new Set(files);
        // This also goes through the ones that are added on the way.
        for (const file of found) {
            for (const importer of importers.get(file) ?? []) {
                found.add(importer);
            }
        }
        return found;
    }
}

/**
 * All files as they are at one moment. It is only used for one search, because a project can have
 * many files that nobody needs afterwards.
 */
export class Snapshot {
    #host: FileHost;
    #open: ReadonlyMap<string, string>;
    #results: Map<string, FileResult | Promise<FileResult>>;
    #workspace: Workspace;
    #listed: ReadonlySet<string> = new Set();

    constructor(
        host: FileHost,
        open: ReadonlyMap<string, string>,
        results = new Map<string, FileResult | Promise<FileResult>>(),
    ) {
        this.#host = host;
        this.#open = new Map(open);
        this.#results = results;
        this.#workspace = new Workspace({
            read: (file): FileResult | Promise<FileResult> => this.#read(file),
        });
        for (const [file, source] of open) {
            this.#workspace.open(file, source);
        }
    }

    analyze(file: string): Promise<Analysis | undefined> {
        return this.#workspace.analyze(file);
    }

    /** @returns The files of the project and the ones that are open, with their text */
    async list(): Promise<[file: string, source: string][]> {
        let listed: readonly string[] = [];
        try {
            listed = (await this.#host.list?.()) ?? [];
        } catch {}
        const files = [...new Set([...this.#open.keys(), ...listed])];
        const sources = await Promise.all(
            files.map(async (file): Promise<string | undefined> => {
                const source = this.#open.get(file);
                if (source !== undefined) {
                    return source;
                }
                const text = decode(await this.#read(file));
                return text.status === "loaded" ? text.source : undefined;
            }),
        );
        this.#listed = new Set(listed);
        return files.flatMap((file, index) => {
            const source = sources[index];
            return source === undefined ? [] : [[file, source]];
        });
    }

    /** Whether a rename can change it. */
    isEditable(file: string): boolean {
        return (
            !isRemote(file) &&
            (this.#host.isInProject?.(file) ?? (this.#listed.has(file) || this.#open.has(file)))
        );
    }

    /** @returns The same files, but with another text for some of them */
    with(sources: ReadonlyMap<string, string>): Snapshot {
        return new Snapshot(this.#host, new Map([...this.#open, ...sources]), this.#results);
    }

    /** Reads each file only once, so that it cannot change on the way. */
    #read(file: string): FileResult | Promise<FileResult> {
        let result = this.#results.get(file);
        if (result === undefined) {
            try {
                result = this.#host.read(file);
            } catch {
                result = NOT_FOUND;
            }
            if (result instanceof Promise) {
                result = result.catch(() => NOT_FOUND);
            }
            this.#results.set(file, result);
        }
        return result;
    }
}

const NOT_FOUND = { status: "not-found" } as const;

/** Like in `bconfjs`, this keeps a byte order mark, which the lexer removes. */
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decode(result: FileResult): FileText {
    if (result.status !== "loaded") {
        return result;
    }
    const { source, file } = result;
    if (typeof source === "string") {
        return { status: "loaded", source, file };
    }
    try {
        return { status: "loaded", source: DECODER.decode(source), file };
    } catch {
        return { status: "invalid", file };
    }
}

function isSame(left: FileText, right: FileText): boolean {
    const hasSameText =
        left.status !== "loaded" || right.status !== "loaded" || left.source === right.source;
    return left.status === right.status && left.file === right.file && hasSameText;
}
