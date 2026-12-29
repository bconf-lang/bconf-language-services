/** @import {FileHost} from "../service/index.js" */

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { resolveImport } from "../service/index.js";

/** Bytes of a file. A larger one is not a configuration that somebody wrote. */
const MAX_SIZE = 5_000_000;

/**
 * @param {string} uri What an editor calls a document
 * @returns {string} What the service calls it
 */
export function toFile(uri) {
    return (uri.startsWith("file:") && resolveImport(uri, uri)) || uri;
}

/**
 * Reads what documents import from the disk.
 *
 * @type {FileHost}
 */
export const DISK = {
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

        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        // Some files that the system provides have no end, and say that they are empty.
        for await (const chunk of createReadStream(url, { end: MAX_SIZE })) {
            chunks.push(/** @type {Buffer} */ (chunk));
            size += chunks.at(-1)?.length ?? 0;
        }
        return size > MAX_SIZE
            ? { status: "not-allowed" }
            : { status: "loaded", source: Buffer.concat(chunks).toString("utf8") };
    },
};
