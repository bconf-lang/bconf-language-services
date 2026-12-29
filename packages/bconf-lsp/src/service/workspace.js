/* oxlint-disable no-await-in-loop -- files are analyzed one at a time */
/**
 * @import {
 *   LoadedImport,
 *   Module
 * } from "./internal.d.ts"
 * @import {
 *   Analysis,
 *   FileHost,
 *   FileResult
 * } from "./types.d.ts"
 */

import { FileAnalysis } from "./analysis.js";
import { evaluateFile } from "./evaluate.js";
import { Syntax } from "./syntax.js";

/** Holds files, and keeps what is known about each one until it changes. */
export class Workspace {
    /** @type {FileHost} */ #host;
    /** @type {Map<string, string>} The text of the files that are held here */ #open = new Map();
    /** @type {Map<string, Promise<FileResult>>} What the host said about the others */
    #read = new Map();
    /** @type {Map<string, string>} Where the host found a file, if that was somewhere else */
    #redirects = new Map();
    /** @type {Map<string, FileAnalysis>} */ #analyses = new Map();
    /** @type {Map<string, Set<string>>} The files that each file imports, also if they don't exist */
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
        return this.#invalidate(file);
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
        for (const [from, to] of this.#redirects) {
            if (to === file) {
                this.#read.delete(from);
            }
        }
        // What the host has does not matter while the file is held here.
        return this.#open.has(file) ? [] : this.#invalidate(file);
    }

    /**
     * @param {string} file
     * @returns {Promise<Analysis | undefined>}
     */
    analyze(file) {
        // Only one at a time, because two files that import each other would wait for each other.
        const analysis = this.#queue.then(() => this.#analyzeLatest(file));
        this.#queue = analysis.catch(() => {});
        return analysis;
    }

    /**
     * @param {string} file
     * @returns {Promise<Analysis | undefined>}
     */
    async #analyzeLatest(file) {
        while (true) {
            const version = this.#version;
            const { status, analysis } = await this.#load(file, new Set());
            // Files can change while others are read.
            if (version === this.#version) {
                return status === "loaded" ? analysis : undefined;
            }
        }
    }

    /**
     * @param {string} file
     * @param {Set<string>} active The files that are being evaluated, each because the one before
     *   it imports it
     * @returns {Promise<LoadedImport & { analysis?: FileAnalysis }>}
     */
    async #load(file, active) {
        // What was read is already old if something changes in the meantime.
        const version = this.#version;
        const result = await this.#readFile(file);
        if (result.status !== "loaded") {
            return { status: result.status };
        }
        const { file: id = file, source } = result;
        if (active.has(id)) {
            return { status: "circular", file: id };
        }
        const known = this.#analyses.get(id);
        if (known !== undefined) {
            return { status: "loaded", file: id, module: known.module, analysis: known };
        }

        /** @type {Set<string>} */
        const imports = new Set();
        this.#imports.set(id, imports);
        active.add(id);
        /** @type {Module} */
        let module;
        try {
            /** @type {Set<string> | undefined} */
            let dependents;
            module = await evaluateFile(id, new Syntax(source), {
                load: async (target) => {
                    imports.add(target);
                    const loaded = await this.#load(target, active);
                    if (loaded.file !== undefined) {
                        imports.add(loaded.file);
                    }
                    return loaded;
                },
                isCircular: (target) => {
                    // Everything is evaluated by now, so this does not change anymore.
                    dependents ??= this.#findDependents(id);
                    return target === id || dependents.has(target);
                },
            });
        } finally {
            active.delete(id);
        }

        const analysis = new FileAnalysis(module);
        if (version === this.#version) {
            this.#analyses.set(id, analysis);
        }
        return { status: "loaded", file: id, module, analysis };
    }

    /**
     * @param {string} file
     * @returns {Promise<FileResult>}
     */
    async #readFile(file) {
        const source = this.#open.get(file);
        if (source !== undefined) {
            return { status: "loaded", source };
        }
        let result = this.#read.get(file);
        if (result === undefined) {
            // The function also turns an error that is thrown before there is a promise into one.
            result = (async () => this.#host.read(file))().catch(() => ({ status: "not-found" }));
            this.#read.set(file, result);
        }
        const found = await result;
        const target = found.status === "loaded" ? found.file : undefined;
        if (target === undefined) {
            return found;
        }
        this.#redirects.set(file, target);
        const held = this.#open.get(target);
        return held === undefined ? found : { status: "loaded", source: held, file: target };
    }

    /**
     * Forgets what was found out about a file and everything that depends on it.
     *
     * @param {string} file
     * @returns {string[]}
     */
    #invalidate(file) {
        this.#version += 1;
        const affected = [file, ...this.#findDependents(file)];
        for (const other of affected) {
            this.#analyses.delete(other);
        }
        return [...new Set(affected)];
    }

    /**
     * @param {string} file
     * @returns {Set<string>} Every file that imports it, directly or not
     */
    #findDependents(file) {
        /** @type {Map<string, string[]>} */
        const importers = new Map();
        for (const [importer, targets] of this.#imports) {
            for (const target of targets) {
                const others = importers.get(target);
                if (others === undefined) {
                    importers.set(target, [importer]);
                } else {
                    others.push(importer);
                }
            }
        }

        /** @type {Set<string>} */
        const found = new Set();
        const queue = [file];
        for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
            for (const importer of importers.get(current) ?? []) {
                if (!found.has(importer)) {
                    found.add(importer);
                    queue.push(importer);
                }
            }
        }
        return found;
    }
}
