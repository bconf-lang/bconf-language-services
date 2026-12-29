/* oxlint-disable no-await-in-loop -- files are analyzed one at a time */
/**
 * @import {
 *   LoadedImport,
 *   Module
 * } from "./internal.d.ts"
 * @import {
 *   Analysis,
 *   Existence,
 *   FileHost,
 *   FileResult
 * } from "./types.d.ts"
 */

import { FileAnalysis } from "./analysis.js";
import { evaluateFile } from "./evaluate.js";
import { Syntax } from "./syntax.js";

/**
 * An answer of the host. `done` is set until there is one.
 *
 * @typedef {{ result: FileResult; done: Promise<void> | undefined }} Reading
 */

/** How deeply imports can be nested. Links between folders could make them go on forever. */
const MAX_DEPTH = 100;

/**
 * What finding out about one file needs. Files that import each other cannot all be evaluated
 * before each other, so what is found out about them here depends on which one was asked for. It is
 * not used for anything else.
 */
class Run {
    /** @type {Set<string>} Files that are evaluated, each because the one before it imports it */
    active = new Set();
    /** @type {Map<string, FileAnalysis>} */ provisional = new Map();
    /** @type {Map<string, Map<string, boolean>>} What files import, and whether they certainly do */
    imports = new Map();
    /** @type {Set<Promise<void>>} What has to be read first */ pending = new Set();

    /**
     * @param {string} from
     * @param {string} to
     * @returns {Existence} Whether a file imports another one, directly or not
     */
    leadsTo(from, to) {
        if (from === to || this.#findPath(from, to, true)) {
            return "yes";
        }
        return this.#findPath(from, to, false) ? "maybe" : "no";
    }

    /**
     * @param {string} from
     * @param {string} to
     * @param {boolean} isCertain Whether to only follow imports that are certainly evaluated
     * @returns {boolean}
     */
    #findPath(from, to, isCertain) {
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

/** Holds files, and keeps what is known about each one until it changes. */
export class Workspace {
    /** @type {FileHost} */ #host;
    /** @type {Map<string, string>} The text of the files that are held here */ #open = new Map();
    /** @type {Map<string, Reading>} What the host said about the others */
    #read = new Map();
    /** @type {Map<string, string>} Where the host found a file, if that was somewhere else */
    #redirects = new Map();
    /** @type {Map<string, { analysis: FileAnalysis; isProvisional: boolean }>} */
    #analyses = new Map();
    /**
     * @type {Map<string, { source: string; files: Set<string> }>} What each version of a file
     *   imports
     */
    #imports = new Map();
    /** @type {Promise<unknown>} */ #queue = Promise.resolve();
    /** How often something changed. */
    #version = 0;

    /** @param {FileHost} host */
    constructor(host) {
        this.#host = host;
    }

    /**
     * @param {string} file
     * @param {string} source
     * @returns {string[]}
     */
    open(file, source) {
        if (this.#open.get(file) === source) {
            return [];
        }
        this.#open.set(file, source);
        return this.#invalidate([file]);
    }

    /**
     * @param {string} file
     * @returns {string[]}
     */
    close(file) {
        return this.#open.delete(file) ? this.refresh(file) : [];
    }

    /**
     * @param {string} [file]
     * @returns {string[]}
     */
    refresh(file) {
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

    /**
     * @param {string} file
     * @returns {string[]}
     */
    importersOf(file) {
        const files = this.#findImporters([file]);
        files.delete(file);
        return [...files];
    }

    /**
     * @param {string} file
     * @returns {Promise<Analysis | undefined>}
     */
    async analyze(file) {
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

    /**
     * @param {string} file
     * @returns {Promise<{
     *     isDone: boolean;
     *     analysis?: FileAnalysis | undefined;
     *     pending: Iterable<Promise<void>>;
     * }>}
     */
    async #run(file) {
        const version = this.#version;
        const run = new Run();
        const { analysis } = await this.#load(file, run);
        const isDone = run.pending.size === 0 && version === this.#version;
        return { isDone, analysis, pending: run.pending };
    }

    /**
     * @param {string} file
     * @param {Run} run
     * @returns {Promise<LoadedImport & { analysis?: FileAnalysis; isProvisional?: boolean }>}
     */
    async #load(file, run) {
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
        /** @type {Map<string, boolean>} */
        const imports = new Map();
        run.imports.set(id, imports);
        active.add(id);
        /** @type {Module} */
        let module;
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

    /**
     * @param {string} file
     * @param {string} source
     * @returns {Set<string>} The files that this version imports, also if they don't exist
     */
    #importsOf(file, source) {
        let known = this.#imports.get(file);
        if (known?.source !== source) {
            known = { source, files: new Set() };
            this.#imports.set(file, known);
        }
        return known.files;
    }

    /**
     * @param {string} file
     * @returns {FileResult | Promise<void>} A promise if it has to be read first
     */
    #readFile(file) {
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

    /**
     * @param {string} file
     * @returns {Reading}
     */
    #startReading(file) {
        /** @type {Reading} */
        const reading = { result: { status: "not-found" }, done: undefined };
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

    /**
     * Forgets what was found out about files and everything that depends on them.
     *
     * @param {readonly string[]} files
     * @returns {string[]}
     */
    #invalidate(files) {
        this.#version += 1;
        const affected = this.#findImporters(files);
        for (const file of affected) {
            this.#analyses.delete(file);
        }
        return [...affected];
    }

    /**
     * @param {readonly string[]} files
     * @returns {Set<string>} The files and every file that imports one of them, directly or not
     */
    #findImporters(files) {
        /** @type {Map<string, string[]>} */
        const importers = new Map();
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

/**
 * @param {Reading} reading
 * @param {Promise<FileResult>} found
 * @returns {Promise<void>}
 */
async function finishReading(reading, found) {
    try {
        reading.result = await found;
    } catch {}
    reading.done = undefined;
}
