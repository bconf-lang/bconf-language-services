import { MAX_FILE_SIZE } from "@bconf/language-service/remote";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { resolveImport, type FileHost } from "@bconf/language-service";

/**
 * @param uri What an editor calls a document
 * @returns What the service calls it
 */
export function toFile(uri: string): string {
    return (uri.startsWith("file:") && resolveImport(uri, uri)) || uri;
}

/** Reads what documents import from the disk. */
export const DISK: FileHost = {
    async read(file) {
        const url = new URL(file);
        // Editors have documents that are not on the disk. On Windows, a file URL with a host is on
        // another computer, which would be a request.
        if (url.protocol !== "file:" || url.host !== "") {
            return { status: "not-allowed" };
        }
        // Something like a device could be read forever.
        if (!(await stat(url)).isFile()) {
            return { status: "not-found" };
        }

        const chunks: Buffer[] = [];
        let size = 0;
        // Some files that the system provides have no end, and say that they are empty.
        for await (const chunk of createReadStream(url, { end: MAX_FILE_SIZE })) {
            chunks.push(chunk as Buffer);
            size += chunks.at(-1)?.length ?? 0;
        }
        return size > MAX_FILE_SIZE
            ? { status: "not-allowed" }
            : { status: "loaded", source: Buffer.concat(chunks) };
    },
};

/** The folders that an editor has open. */
export class Folders {
    /** Without a slash at the end. */
    #folders = new Set<string>();

    get isEmpty(): boolean {
        return this.#folders.size === 0;
    }

    add(uri: string): void {
        this.#folders.add(toFile(uri));
    }

    delete(uri: string): void {
        this.#folders.delete(toFile(uri));
    }

    /** Whether a file is in one of them, and not in a hidden folder or one with dependencies. */
    has(file: string): boolean {
        return [...this.#folders].some((folder) => {
            const start = folder.endsWith("/") ? folder : `${folder}/`;
            const parts = file.startsWith(start) ? file.slice(start.length).split("/") : undefined;
            return parts?.slice(0, -1).every((name) => !isIgnored(name)) ?? false;
        });
    }

    /** Finds every bconf file in them. */
    async list(): Promise<string[]> {
        const found = new Set<string>();
        const search = async (folder: string): Promise<void> => {
            const url = new URL(folder.endsWith("/") ? folder : `${folder}/`);
            if (url.protocol !== "file:" || url.host !== "") {
                return;
            }
            // One that cannot be read has no files that the server could use.
            const entries = await readdir(url, { withFileTypes: true }).catch(() => []);
            await Promise.all(
                entries.map(async (entry) => {
                    const file = resolveImport(`./${entry.name}`, url.href);
                    if (file === undefined) {
                        return;
                    }
                    if (entry.isDirectory() && !isIgnored(entry.name)) {
                        await search(file);
                    } else if (entry.name.endsWith(".bconf") && !entry.isDirectory()) {
                        found.add(file);
                    }
                }),
            );
        };
        await Promise.all([...this.#folders].map(search));
        return [...found].toSorted();
    }
}

function isIgnored(folder: string): boolean {
    return folder === "node_modules" || folder.startsWith(".");
}
