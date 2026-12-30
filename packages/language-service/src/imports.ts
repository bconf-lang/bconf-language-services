// Imports refer to files by path or URL. Every file has a URL here, so that this does not depend on
// the paths of an operating system.

const REMOTE = /^https?:/i;
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;

/** @returns Whether it is loaded over HTTP or HTTPS */
export function isRemoteUrl(file: string): boolean {
    return REMOTE.test(file);
}

/**
 * Checks what an `@import` names, in the same way as `bconfjs`.
 *
 * @param path What is written in the document
 * @param from URL of the file that has the import
 * @returns The specifier for `resolveImport`, or why it cannot be imported
 */
export function checkImport(path: string, from: string): { specifier?: string; reason?: string } {
    const isFromRemote = isRemoteUrl(from);
    const url = URL.parse(path, isFromRemote ? from : "file:///");
    if (url !== null && isRemoteUrl(url.href)) {
        return { specifier: url.href };
    }
    // A two-character protocol is a Windows drive letter, such as `c:`.
    const isLocal = url?.host === "" && (url.protocol === "file:" || url.protocol.length === 2);
    if (!isLocal) {
        return { reason: "only paths and `file:`, `http:` and `https:` URLs can be imported" };
    }
    return isFromRemote
        ? { reason: "a remote file cannot import local files" }
        : { specifier: path };
}

/**
 * The URL of a file that is imported with a path or URL. It is always written in the same way for
 * the same file, unlike what editors use, which `resolveImport(url, url)` turns into it.
 *
 * @param specifier A path, a `file:` URL, or the full URL of a remote file
 * @param from URL of the file that has the import
 * @returns `undefined` if the file that has the import has no location, such as one that was never
 *   saved, or is a remote file that imports a local one
 */
export function resolveImport(specifier: string, from: string): string | undefined {
    if (isRemoteUrl(specifier) || isRemoteUrl(from)) {
        // A remote file cannot name one on the disk.
        const file = URL.parse(specifier, from)?.href;
        return file !== undefined && isRemoteUrl(file) ? file : undefined;
    }
    if (/^file:/i.test(specifier)) {
        return normalizeFile(URL.parse(specifier, from));
    }
    // Backslashes only separate the parts of a path on Windows.
    const isOnWindows = WINDOWS_DRIVE.test(specifier) || /^file:\/\/\/[a-z](?::|%3a)\//i.test(from);
    const path = escapePath(isOnWindows ? specifier.replaceAll("\\", "/") : specifier)
        // A URL can have empty parts, which would make two files out of one.
        .replaceAll(/\/{2,}/g, "/");
    if (WINDOWS_DRIVE.test(specifier)) {
        return withoutSlash(URL.parse(normalizeDrive(`file:///${path}`)));
    }
    // Without the dot, `a:b` would be a URL.
    return withoutSlash(URL.parse(path.startsWith("/") ? path : `./${path}`, normalizeDrive(from)));
}

/** @returns Without a slash at the end, which means nothing in a path */
function withoutSlash(url: URL | null): string | undefined {
    return url?.href.replace(/(?<=[^/])\/$/, "");
}

/** @returns With the drive of a Windows path in lower case and not escaped */
function normalizeDrive(url: string): string {
    return url.replace(
        /^file:\/\/\/([a-z])(?::|%3a)\//i,
        (_, drive) => `file:///${String(drive).toLowerCase()}:/`,
    );
}

/** Editors and systems escape different characters, such as `file:///c%3A/app.bconf`. */
function normalizeFile(url: URL | null): string | undefined {
    if (url === null || url.host !== "") {
        return url?.href;
    }
    try {
        const path = decodeURIComponent(url.pathname);
        return resolveImport(path.replace(/^\/(?=[a-z]:\/)/i, ""), "file:///");
    } catch {
        // It has a `%` that does not escape anything.
        return url.href;
    }
}

/** Escapes what is an ordinary character in a path but not in a URL. */
function escapePath(path: string): string {
    return path.replaceAll(/[%?#\\\t\n\r]/g, encodeURIComponent);
}
