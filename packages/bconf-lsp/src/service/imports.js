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
 * @param {string} specifier A path, a `file:` URL, or the full URL of a remote file
 * @param {string} from URL of the file that has the import
 * @returns {string | undefined} The URL of the imported file, or `undefined` if the file that has
 *   the import has no location, such as one that was never saved
 */
export function resolveImport(specifier, from) {
    if (isRemote(specifier) || isRemote(from) || /^file:/i.test(specifier)) {
        return URL.parse(specifier, from)?.href;
    }
    // Backslashes only separate the parts of a path on Windows.
    const isOnWindows = WINDOWS_DRIVE.test(specifier) || /^file:\/\/\/[a-z](?::|%3a)\//i.test(from);
    const path = escapePath(isOnWindows ? specifier.replaceAll("\\", "/") : specifier);
    if (WINDOWS_DRIVE.test(specifier)) {
        return URL.parse(`file:///${path}`)?.href;
    }
    // Without these, `a:b` would be a URL, and the first part of `//a/b` would be a host.
    return URL.parse(path.startsWith("/") ? path.replace(/^\/+/, "/") : `./${path}`, from)?.href;
}

/**
 * Escapes what is an ordinary character in a path but not in a URL.
 *
 * @param {string} path
 * @returns {string}
 */
function escapePath(path) {
    return path.replaceAll(/[%?#\\]/g, encodeURIComponent);
}
