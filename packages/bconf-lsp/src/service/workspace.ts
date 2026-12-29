/* oxlint-disable no-await-in-loop -- files are analyzed one at a time */
import { FileAnalysis } from "./analysis.ts";
import { evaluateFile } from "./evaluate.ts";
import type { LoadedImport, Module } from "./internal.ts";
import { Syntax } from "./syntax.ts";
import type { Analysis, Existence, FileHost, FileResult } from "./types.ts";

/** An answer of the host. `done` is set until there is one. */
type Reading = { result: FileResult; done: Promise<void> | undefined };

/** How deeply imports can be nested. Links between folders could make them go on forever. */
const MAX_DEPTH = 100;

/**
 * What finding out about one file needs. Files that import each other cannot all be evaluated
 * before each other, so what is found out about them here depends on which one was asked for. It is
 * not used for anything else.
 */
class Run {
    /** Files that are evaluated, each because the one before it imports it. */
    active = new Set<string>();
    provisional = new Map<string, FileAnalysis>();
    /** What files import, and whether they certainly do. */
    imports = new Map<string, Map<string, boolean>>();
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

/**
 * The files that belong together. It holds the ones that are open, and reads what they import from
 * its host. An analysis is kept until something that it depends on changes.
 *
 * The methods that change something return the files that have to be analyzed again, which are the
 * file itself and everything that imports it.
 */
export class Workspace {
    #host: FileHost;
    /** The text of the files that are held here. */
    #open = new Map<string, string>();
    /** What the host said about the others. */
    #read = new Map<string, Reading>();
    /** Where the host found a file, if that was somewhere else. */
    #redirects = new Map<string, string>();
    #analyses = new Map<string, { analysis: FileAnalysis; isProvisional: boolean }>();
    /** What each version of a file imports. */
    #imports = new Map<string, { source: string; files: Set<string> }>();
    #queue: Promise<unknown> = Promise.resolve();
    /** How often something changed. */
    #version = 0;

    constructor(host: FileHost) {
        this.#host = host;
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
            this.#read.clear();
            this.#redirects.clear();
            this.#analyses.clear();
            this.#version += 1;
            return [...this.#imports.keys()];
        }
        this.#read.delete(file);
        // What the host has does not matter while the file is held here.
        const changed = this.#open.has(file) ? [] : [file];
        for (const [from, to] of this.#redirects) {
            if (to === file) {
                this.#read.delete(from);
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

    /** Resolves to `undefined` if the file cannot be loaded. */
    async analyze(file: string): Promise<Analysis | undefined> {
        while (true) {
            // One at a time, so that files which several others import are only evaluated once.
            const next = this.#queue.then(() => this.#run(file));
            this.#queue = next.catch(() => {});
            const { isDone, analysis, pending } = await next;
            if (isDone) {
                return analysis;
            }
            // Nothing else has to wait for files that take long to read.
            await Promise.all(pending);
        }
    }

    async #run(file: string): Promise<{
        isDone: boolean;
        analysis?: FileAnalysis | undefined;
        pending: Iterable<Promise<void>>;
    }> {
        const version = this.#version;
        const run = new Run();
        const { analysis } = await this.#load(file, run);
        const isDone = run.pending.size === 0 && version === this.#version;
        return { isDone, analysis, pending: run.pending };
    }

    async #load(
        file: string,
        run: Run,
    ): Promise<LoadedImport & { analysis?: FileAnalysis; isProvisional?: boolean }> {
        const { active } = run;
        const version = this.#version;
        const result = this.#readFile(file);
        if (result instanceof Promise) {
            run.pending.add(result);
            return { status: "not-allowed", isProvisional: true };
        }
        if (result.status !== "loaded") {
            return { status: result.status };
        }

        const { file: id = file, source } = result;
        if (active.has(id)) {
            return { status: "circular", file: id, isProvisional: true };
        }
        const kept = this.#analyses.get(id);
        const known =
            kept?.analysis.source === source && (active.size === 0 || !kept.isProvisional)
                ? kept.analysis
                : run.provisional.get(id);
        if (known !== undefined) {
            const isProvisional = run.provisional.has(id);
            return {
                status: "loaded",
                file: id,
                module: known.module,
                analysis: known,
                isProvisional,
            };
        }
        if (active.size >= MAX_DEPTH) {
            return { status: "not-allowed", file: id, isProvisional: true };
        }

        let isProvisional = false;
        const files = this.#importsOf(id, source);
        const imports = new Map<string, boolean>();
        run.imports.set(id, imports);
        active.add(id);
        let module: Module;
        try {
            module = await evaluateFile(id, new Syntax(source), {
                load: async (target, isReached) => {
                    files.add(target);
                    const loaded = await this.#load(target, run);
                    if (loaded.file !== undefined) {
                        files.add(loaded.file);
                    }
                    const found = loaded.file ?? target;
                    imports.set(found, isReached || imports.get(found) === true);
                    isProvisional ||= loaded.isProvisional === true;
                    return loaded;
                },
                isCircular: (target) => run.leadsTo(target, id),
            });
        } finally {
            active.delete(id);
        }

        const analysis = new FileAnalysis(module);
        if (isProvisional && active.size > 0) {
            run.provisional.set(id, analysis);
        } else if (version === this.#version && run.pending.size === 0) {
            this.#analyses.set(id, { analysis, isProvisional });
        }
        return { status: "loaded", file: id, module, analysis, isProvisional };
    }

    /** @returns The files that this version imports, also if they don't exist */
    #importsOf(file: string, source: string): Set<string> {
        let known = this.#imports.get(file);
        if (known?.source !== source) {
            known = { source, files: new Set() };
            this.#imports.set(file, known);
        }
        return known.files;
    }

    /** @returns A promise if it has to be read first */
    #readFile(file: string): FileResult | Promise<void> {
        const source = this.#open.get(file);
        if (source !== undefined) {
            return { status: "loaded", source };
        }
        const { result, done } = this.#read.get(file) ?? this.#startReading(file);
        if (done !== undefined) {
            return done;
        }
        const target = result.status === "loaded" ? result.file : undefined;
        if (target === undefined) {
            return result;
        }
        this.#redirects.set(file, target);
        const held = this.#open.get(target);
        return held === undefined ? result : { status: "loaded", source: held, file: target };
    }

    #startReading(file: string): Reading {
        const reading: Reading = { result: { status: "not-found" }, done: undefined };
        this.#read.set(file, reading);
        try {
            const found = this.#host.read(file);
            if (found instanceof Promise) {
                reading.done = finishReading(reading, found);
            } else {
                reading.result = found;
            }
        } catch {}
        return reading;
    }

    /** Forgets what was found out about files and everything that depends on them. */
    #invalidate(files: readonly string[]): string[] {
        this.#version += 1;
        const affected = this.#findImporters(files);
        for (const file of affected) {
            this.#analyses.delete(file);
        }
        return [...affected];
    }

    /** @returns The files and every file that imports one of them, directly or not */
    #findImporters(files: readonly string[]): Set<string> {
        const importers = new Map<string, string[]>();
        for (const [importer, { files: targets }] of this.#imports) {
            for (const target of targets) {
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

async function finishReading(reading: Reading, found: Promise<FileResult>): Promise<void> {
    try {
        reading.result = await found;
    } catch {}
    reading.done = undefined;
}
