/** @import {FileHost} from "../service/index.js" */

import { readFile, stat } from "node:fs/promises";
import { resolveImport } from "../service/index.js";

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
        // On Windows, a file URL with a host is on another computer, which also is a request.
        if (/^https?:$/.test(url.protocol) || url.host !== "") {
            return { status: "not-allowed" };
        }
        // Something like a device could be read forever.
        if (url.protocol !== "file:" || !(await stat(url)).isFile()) {
            return { status: "not-found" };
        }
        return { status: "loaded", source: await readFile(url, "utf8") };
    },
};
