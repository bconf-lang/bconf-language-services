// Imports refer to files by path or URL. Every file has a URL here, so that this does not depend on
// the paths of an operating system.

const REMOTE = /^https?:/i;
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;

/**
 * @param {string} file
 * @returns {boolean} Whether it is loaded over HTTP or HTTPS
 */
export function isRemote(file) {
    return REMOTE.test(file);
}

/**
 * The result is always written in the same way for the same file, so that it can be compared.
 *
 * @param {string} specifier A path, a `file:` URL, or the full URL of a remote file
 * @param {string} from URL of the file that has the import
 * @returns {string | undefined} The URL of the imported file. `undefined` if the file that has the
 *   import has no location, such as one that was never saved, or is a remote file that imports a
 *   local one
 */
export function resolveImport(specifier, from) {
    if (isRemote(specifier) || isRemote(from)) {
        // A remote file cannot name one on the disk.
        const file = URL.parse(specifier, from)?.href;
        return file !== undefined && isRemote(file) ? file : undefined;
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

/**
 * @param {URL | null} url
 * @returns {string | undefined} Without a slash at the end, which means nothing in a path
 */
function withoutSlash(url) {
    return url?.href.replace(/(?<=[^/])\/$/, "");
}

/**
 * @param {string} url
 * @returns {string} With the drive of a Windows path in lower case and not escaped
 */
function normalizeDrive(url) {
    return url.replace(
        /^file:\/\/\/([a-z])(?::|%3a)\//i,
        (_, drive) => `file:///${String(drive).toLowerCase()}:/`,
    );
}

/**
 * Editors and systems escape different characters, such as `file:///c%3A/app.bconf`.
 *
 * @param {URL | null} url
 * @returns {string | undefined}
 */
function normalizeFile(url) {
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

/**
 * Escapes what is an ordinary character in a path but not in a URL.
 *
 * @param {string} path
 * @returns {string}
 */
function escapePath(path) {
    return path.replaceAll(/[%?#\\\t\n\r]/g, encodeURIComponent);
}
