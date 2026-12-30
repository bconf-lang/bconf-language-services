/* oxlint-disable no-await-in-loop -- one redirect leads to the next, and a body comes in parts */
// Downloads remote files that were allowed, for a tool to use in its `FileHost`. A workspace never
// downloads anything by itself. This is the only code that makes requests, and it checks every URL
// right before it requests it.
//
// What is allowed is a list of URLs. Only a person should be able to add to it: a file can put values
// from other files into a URL, so that downloading it tells whoever serves it about them.

import type { FileResult } from "./types.ts";

/** Larger files are not configuration, and would stall what reads them. */
export const MAX_FILE_SIZE = 5_000_000;

const TIMEOUT = 10_000;
const MAX_REDIRECTS = 5;
/** How many files are downloaded at the same time. */
const CONCURRENT = 4;

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export type RemoteOptions = {
    /** Milliseconds for one file, which includes its redirects. */
    timeout?: number;
    /** Bytes of one file. */
    maxSize?: number;
    /**
     * What a request says is making it. Leave it out in a browser, which has a name of its own, and
     * could need the permission of the server to send another one.
     */
    userAgent?: string;
    fetch?: typeof fetch;
};

/** What happened when a URL was requested. */
type Download = {
    result: FileResult;
    /** The URLs that were requested, which all have to stay allowed for the result to be used. */
    requested: readonly string[];
    /** A redirect that was not followed, because it is not allowed. */
    blocked?: string;
    /** Why there is no file. */
    reason?: string;
};

/** A download that still runs. */
type Running = { requested: string[]; controller: AbortController };

/** @returns The URL as it is requested, or `undefined` if it can never be */
function parse(url: string, base?: string): URL | undefined {
    const parsed = URL.parse(url, base);
    if (
        parsed === null ||
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.username !== "" ||
        parsed.password !== ""
    ) {
        return undefined;
    }
    // A fragment is not a part of a request.
    parsed.hash = "";
    return parsed;
}

/** @returns The URL as `allow()` needs it, or `undefined` if it can never be downloaded */
export function normalizeRemoteUrl(url: string): string | undefined {
    return parse(url)?.href;
}

export class RemoteFiles {
    #allowed: ReadonlySet<string> = new Set();
    #options: Required<Omit<RemoteOptions, "userAgent" | "fetch">>;
    #fetch: typeof fetch;
    #headers: Record<string, string>;
    /** By the URL that was asked for. */
    #downloads = new Map<string, Download>();
    #pending = new Map<string, Promise<void>>();
    #active = new Set<Running>();
    /** Changes when everything is forgotten, so that downloads which still run are not kept. */
    #session = 0;
    #running = 0;
    #waiting: (() => void)[] = [];

    constructor({
        timeout = TIMEOUT,
        maxSize = MAX_FILE_SIZE,
        userAgent,
        fetch: request = fetch,
    }: RemoteOptions = {}) {
        this.#options = { timeout, maxSize };
        // Browsers reject a call of `fetch` as a method of something else.
        this.#fetch = async (...args): Promise<Response> => request(...args);
        this.#headers = userAgent === undefined ? {} : { "user-agent": userAgent };
    }

    /**
     * Replaces what is allowed. What was downloaded from URLs that are gone is forgotten, and
     * downloads that are not allowed anymore are stopped.
     */
    allow(entries: readonly string[]): void {
        this.#allowed = new Set(
            entries.map(normalizeRemoteUrl).filter((entry) => entry !== undefined),
        );
        for (const [url, { requested }] of this.#downloads) {
            if (!this.#areAllowed(requested)) {
                this.#downloads.delete(url);
            }
        }
        for (const { requested, controller } of this.#active) {
            if (!this.#areAllowed(requested)) {
                controller.abort();
            }
        }
    }

    /** Downloads everything again when it is read the next time. */
    reload(): void {
        for (const { controller } of this.#active) {
            controller.abort();
        }
        this.#downloads.clear();
        this.#pending.clear();
        this.#session += 1;
    }

    isAllowed(url: string): boolean {
        const entry = normalizeRemoteUrl(url);
        return entry !== undefined && this.#allowed.has(entry);
    }

    /** @returns What is known about why a URL has no file */
    explain(url: string): { blocked?: string; reason?: string } {
        const { blocked, reason } = this.#downloads.get(url) ?? {};
        return {
            ...(blocked !== undefined && { blocked }),
            ...(reason !== undefined && { reason }),
        };
    }

    /** Has the signature of `FileHost.read`. */
    read(url: string): FileResult | Promise<FileResult> {
        if (!this.isAllowed(url)) {
            return { status: "not-allowed" };
        }
        const known = this.#downloads.get(url);
        if (known !== undefined) {
            if (known.blocked === undefined || !this.isAllowed(known.blocked)) {
                return known.result;
            }
            // The redirect can be followed now.
            this.#downloads.delete(url);
        }

        let pending = this.#pending.get(url);
        if (pending === undefined) {
            pending = this.#start(url);
            this.#pending.set(url, pending);
        }
        // What is allowed may change while it is downloaded, so this checks again.
        return pending.then(() => this.read(url));
    }

    async #start(url: string): Promise<void> {
        const session = this.#session;
        // Also lets the caller keep the promise before anything is done.
        do {
            await new Promise<void>((resolve) => {
                if (this.#running < CONCURRENT) {
                    resolve();
                } else {
                    this.#waiting.push(resolve);
                }
            });
        } while (this.#running >= CONCURRENT);
        // What was waited for may not be needed or allowed anymore.
        if (session !== this.#session || !this.isAllowed(url)) {
            this.#waiting.shift()?.();
            if (session === this.#session) {
                this.#pending.delete(url);
            }
            return;
        }

        const running: Running = { requested: [], controller: new AbortController() };
        this.#running += 1;
        this.#active.add(running);
        let download: Download;
        try {
            download = await this.#download(url, running);
        } finally {
            this.#running -= 1;
            this.#active.delete(running);
            this.#waiting.shift()?.();
        }
        if (session !== this.#session) {
            return;
        }
        this.#pending.delete(url);
        // What was stopped is downloaded again if it is allowed again.
        if (!running.controller.signal.aborted) {
            this.#downloads.set(url, download);
        }
    }

    async #download(url: string, { requested, controller }: Running): Promise<Download> {
        const timeout = AbortSignal.timeout(this.#options.timeout);
        const signal = AbortSignal.any([timeout, controller.signal]);
        let next = url;
        try {
            while (requested.length <= MAX_REDIRECTS) {
                const target = parse(next);
                // It may have been allowed when the first request was made, but not anymore.
                if (target === undefined || !this.isAllowed(target.href)) {
                    return { ...failed("not-allowed", requested), blocked: next };
                }
                requested.push(next);
                const response = await this.#fetch(target.href, {
                    method: "GET",
                    // Redirects are followed here, so that each one is checked first.
                    redirect: "manual",
                    credentials: "omit",
                    headers: this.#headers,
                    signal,
                });
                // In a browser, following it is the only way to find out where it leads.
                if (response.type === "opaqueredirect") {
                    const reason = "it redirects, and a browser does not say where to";
                    return failed("not-found", requested, reason);
                }
                // Each layer costs time to remove, and no server needs more than one.
                if (response.headers.get("content-encoding")?.includes(",")) {
                    await response.body?.cancel();
                    return failed("not-found", requested, "it is compressed more than once");
                }
                if (response.ok) {
                    return await this.#readBody(response, url, requested);
                }
                await response.body?.cancel();
                const location = response.headers.get("location");
                if (!REDIRECTS.has(response.status) || location === null) {
                    const reason = `the server responded with ${response.status}`;
                    return failed("not-found", requested, reason);
                }
                const redirected = parse(location, target.href);
                if (redirected === undefined) {
                    const reason = "it redirects to a URL that is not valid";
                    return failed("not-found", requested, reason);
                }
                next = redirected.href;
            }
            return failed("not-found", requested, "it redirects too often");
        } catch (error) {
            const reason = timeout.aborted ? "the request timed out" : describeError(error);
            return failed("not-found", requested, reason);
        }
    }

    /** Reads the bytes of a response, and stops as soon as it is too large. */
    async #readBody(
        response: Response,
        url: string,
        requested: readonly string[],
    ): Promise<Download> {
        const { maxSize } = this.#options;
        const chunks: Uint8Array[] = [];
        let size = 0;
        // Not every browser can go through a body with a loop.
        const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader();
        for (;;) {
            const chunk = (await reader?.read())?.value;
            if (chunk === undefined) {
                break;
            }
            size += chunk.byteLength;
            if (size > maxSize) {
                await reader?.cancel();
                const reason = `it is larger than ${maxSize / 1_000_000} MB`;
                return failed("not-allowed", requested, reason);
            }
            chunks.push(chunk);
        }
        const source = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
            source.set(chunk, offset);
            offset += chunk.byteLength;
        }
        const result: FileResult = {
            status: "loaded",
            source,
            // The same URL can be written in several ways, which is not a redirect.
            ...(requested.length > 1 && { file: requested.at(-1) ?? url }),
        };
        return { result, requested };
    }

    #areAllowed(urls: readonly string[]): boolean {
        return urls.every((url) => this.isAllowed(url));
    }
}

function failed(
    status: "not-found" | "not-allowed",
    requested: readonly string[],
    reason?: string,
): Download {
    return { result: { status }, requested, ...(reason !== undefined && { reason }) };
}

/** `fetch` only says that it failed, and has why in the cause. */
function describeError(error: unknown): string {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    // Trying several addresses fails with a code and no message.
    const { message, code } = (cause ?? {}) as { message?: string; code?: string };
    return message || code || "the request failed";
}
