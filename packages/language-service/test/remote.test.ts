import type { ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
    MAX_FILE_SIZE,
    RemoteFiles,
    normalizeRemoteUrl,
    type RemoteOptions,
} from "@bconf/language-service/remote";
import { redirect, serve, text, type Site } from "./http.ts";

/** @returns Downloads that have these URLs allowed */
function files(entries: string[], options?: RemoteOptions): RemoteFiles {
    const remote = new RemoteFiles(options);
    remote.allow(entries);
    return remote;
}

function bytes(source: string): Uint8Array {
    return new TextEncoder().encode(source);
}

describe("what an entry allows", () => {
    test("is one URL", () => {
        const remote = files(["https://example.com/a.bconf"]);
        expect(remote.isAllowed("https://example.com/a.bconf")).toBe(true);
        expect(remote.isAllowed("https://EXAMPLE.com:443/a.bconf#part")).toBe(true);
        for (const url of [
            "http://example.com/a.bconf",
            "http://example.com:443/a.bconf",
            "https://example.com/b.bconf",
            "https://example.com/a.bconf?x=1",
            "https://example.com/a.bconf/b",
            "https://example.com:8443/a.bconf",
            "https://example.com./a.bconf",
            "https://sub.example.com/a.bconf",
            "https://example.com.evil.org/a.bconf",
            "https://evil-example.com/a.bconf",
            "https://evil.org/https://example.com/a.bconf",
            "https://example.com@evil.org/a.bconf",
            "https://user@example.com/a.bconf",
            "https://:password@example.com/a.bconf",
            "file://example.com/a.bconf",
            "ftp://example.com/a.bconf",
        ]) {
            expect(remote.isAllowed(url), url).toBe(false);
        }
    });

    test("is never a whole host", () => {
        const url = "https://example.com/a/b.bconf";
        for (const entry of [
            "*",
            "https://*",
            "example.com",
            "https://example.com",
            "https://example.com/*",
            "https://example.com/a/*",
            "https://*.example.com/a/b.bconf",
        ]) {
            expect(files([entry]).isAllowed(url), entry).toBe(false);
        }
    });

    test("can be made from a URL, unless it can never be downloaded", () => {
        expect(normalizeRemoteUrl("HTTPS://Example.com/a.bconf#b")).toBe(
            "https://example.com/a.bconf",
        );
        for (const url of ["https://user@example.com/a", "file://host/a", "./a.bconf"]) {
            expect(normalizeRemoteUrl(url), url).toBeUndefined();
        }
    });
});

describe("downloading", () => {
    let site: Site;
    let other: Site;

    beforeEach(async () => {
        [site, other] = await Promise.all([serve(), serve()]);
        site.routes.set("/a.bconf", text("a = 1"));
        other.routes.set("/b.bconf", text("b = 2"));
    });

    afterEach(async () => {
        await Promise.all([site.close(), other.close()]);
    });

    test("makes no request at all without permission", async () => {
        const request = vi.fn<typeof fetch>();
        const remote = files(["https://example.com/a.bconf", `${site.origin}/other.bconf`], {
            fetch: request,
        });
        const urls = [
            `${site.origin}/a.bconf`,
            "http://example.com/a.bconf",
            "https://example.com.evil.org/a.bconf",
            "https://evil-example.com/a.bconf",
            "https://user@example.com/a.bconf",
        ];
        const results = await Promise.all(urls.map(async (url) => remote.read(url)));
        expect(results).toEqual(urls.map(() => ({ status: "not-allowed" })));
        expect(request).not.toHaveBeenCalled();
        expect(site.requests).toEqual([]);
    });

    test("only sends a plain GET request", async () => {
        site.routes.set("/moved", redirect("/a.bconf", 307));
        const remote = files([`${site.origin}/moved`, `${site.origin}/a.bconf`]);
        expect(await remote.read(`${site.origin}/moved`)).toEqual({
            status: "loaded",
            source: bytes("a = 1"),
            file: `${site.origin}/a.bconf`,
        });
        expect(site.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
            "GET /moved",
            "GET /a.bconf",
        ]);
        // The first response sets a cookie.
        for (const { headers } of site.requests) {
            expect(headers.cookie).toBeUndefined();
            expect(headers.authorization).toBeUndefined();
            expect(headers.referer).toBeUndefined();
        }
    });

    test("downloads a file once, until it is loaded again", async () => {
        const url = `${site.origin}/a.bconf`;
        const remote = files([url]);
        await Promise.all([remote.read(url), remote.read(url)]);
        expect(await remote.read(url)).toEqual({ status: "loaded", source: bytes("a = 1") });
        expect(site.requests).toHaveLength(1);

        site.routes.set("/a.bconf", text("a = 2"));
        remote.reload();
        expect(await remote.read(url)).toEqual({ status: "loaded", source: bytes("a = 2") });
        expect(site.requests).toHaveLength(2);
    });

    test("stops using what was downloaded when its permission is removed", async () => {
        const url = `${site.origin}/a.bconf`;
        const remote = files([url]);
        await remote.read(url);
        remote.allow([]);
        expect(await remote.read(url)).toEqual({ status: "not-allowed" });
        expect(site.requests).toHaveLength(1);

        // It was forgotten, and not only hidden.
        remote.allow([url]);
        await remote.read(url);
        expect(site.requests).toHaveLength(2);
    });

    test("does not use a download whose permission was removed while it ran", async () => {
        const url = `${site.origin}/slow`;
        const responses: ServerResponse[] = [];
        site.routes.set("/slow", (response) => {
            responses.push(response);
        });
        const remote = files([url]);
        const result = remote.read(url);
        await expect.poll(() => responses).toHaveLength(1);
        remote.allow([]);
        responses[0]!.end("a = 1");
        expect(await result).toEqual({ status: "not-allowed" });
    });

    test("checks a redirect before it follows it", async () => {
        const target = `${other.origin}/b.bconf`;
        site.routes.set("/away", redirect(target));
        const url = `${site.origin}/away`;
        const remote = files([url]);
        expect(await remote.read(url)).toEqual({ status: "not-allowed" });
        expect(remote.explain(url)).toEqual({ blocked: target });
        expect(other.requests).toEqual([]);

        remote.allow([url, target]);
        expect(await remote.read(url)).toEqual({
            status: "loaded",
            source: bytes("b = 2"),
            file: target,
        });

        // Every URL on the way has to stay allowed.
        remote.allow([target]);
        expect(await remote.read(url)).toEqual({ status: "not-allowed" });
        remote.allow([url]);
        expect(await remote.read(url)).toEqual({ status: "not-allowed" });
        expect(other.requests).toHaveLength(1);
    });

    test.each([
        "file:///etc/passwd",
        "file://host/share/a.bconf",
        "ftp://127.0.0.1/a.bconf",
        "http://user:password@127.0.0.1/a.bconf",
    ])("never follows a redirect to %s", async (location) => {
        site.routes.set("/away", redirect(location));
        const request = vi.fn<typeof fetch>(fetch);
        const url = `${site.origin}/away`;
        const remote = files([url, location], { fetch: request });
        expect(await remote.read(url)).toMatchObject({
            status: expect.stringMatching(/^not-/) as unknown,
        });
        expect(request).toHaveBeenCalledOnce();
    });

    test("gives up on redirects that go on", async () => {
        site.routes.set("/loop", redirect("/loop"));
        const url = `${site.origin}/loop`;
        const remote = files([url]);
        expect(await remote.read(url)).toEqual({ status: "not-found" });
        expect(remote.explain(url).reason).toBe("it redirects too often");
        expect(site.requests).toHaveLength(6);
    });

    test("never uses the body of an error", async () => {
        const url = `${site.origin}/missing`;
        const remote = files([url]);
        expect(await remote.read(url)).toEqual({ status: "not-found" });
        expect(remote.explain(url).reason).toBe("the server responded with 404");
    });

    test("gives up after a while", async () => {
        // It never finishes the body.
        site.routes.set("/slow", (response) => {
            response.write("a = 1");
        });
        site.routes.set("/silent", () => {});
        const paths = ["/slow", "/silent"];
        const remote = files(
            paths.map((path) => `${site.origin}${path}`),
            { timeout: 100 },
        );
        const results = await Promise.all(
            paths.map(async (path) => {
                const url = `${site.origin}${path}`;
                const { status } = await remote.read(url);
                return `${status}: ${remote.explain(url).reason}`;
            }),
        );
        expect(results).toEqual(paths.map(() => "not-found: the request timed out"));
    });

    test("stops reading a file that is too large", async () => {
        let isStopped = false;
        // Without a length, and without an end.
        site.routes.set("/endless", (response) => {
            const chunk = "a = 1\n".repeat(1000);
            const timer = setInterval(() => response.write(chunk), 1);
            response.on("close", () => {
                clearInterval(timer);
                isStopped = true;
            });
        });
        const url = `${site.origin}/endless`;
        const remote = files([url], { maxSize: 100_000 });
        expect(await remote.read(url)).toEqual({ status: "not-allowed" });
        expect(remote.explain(url).reason).toBe("it is larger than 0.1 MB");
        await expect.poll(() => isStopped).toBe(true);
    });

    test("has a timeout and a size limit without being asked", async () => {
        const timeout = vi.spyOn(AbortSignal, "timeout");
        const request = vi.fn<typeof fetch>(
            async () => new Response("a".repeat(MAX_FILE_SIZE + 1)),
        );
        const url = "https://example.com/a.bconf";
        const remote = files([url], { fetch: request });
        expect(await remote.read(url)).toEqual({ status: "not-allowed" });
        expect(remote.explain(url).reason).toBe(
            `it is larger than ${MAX_FILE_SIZE / 1_000_000} MB`,
        );
        expect(timeout).toHaveBeenCalledWith(10_000);
        timeout.mockRestore();
    });

    test("downloads a few files at a time, and not what was removed while it waited", async () => {
        const responses: ServerResponse[] = [];
        const urls = ["1", "2", "3", "4", "5", "6"].map((name) => {
            site.routes.set(`/${name}`, (response) => {
                responses.push(response);
            });
            return `${site.origin}/${name}`;
        });
        const remote = files(urls);
        const results = urls.map(async (url) => remote.read(url));
        await expect.poll(() => responses).toHaveLength(4);
        await new Promise((resolve) => {
            setTimeout(resolve, 100);
        });
        expect(responses).toHaveLength(4);

        remote.allow(urls.filter((url) => url !== urls[4]));
        responses[0]!.end("a = 1");
        // The one after the removed one gets its turn.
        await expect.poll(() => responses).toHaveLength(5);
        for (const response of responses) {
            response.end("a = 1");
        }
        expect(await results[4]).toEqual({ status: "not-allowed" });
        await Promise.all(results);
        expect(site.requests.map(({ url }) => url)).not.toContain("/5");
    });

    test.each([
        ["its permission is removed", (remote: RemoteFiles): void => remote.allow([])],
        ["everything is loaded again", (remote: RemoteFiles): void => remote.reload()],
    ])("stops a download when %s", async (_, stop) => {
        let requests = 0;
        let stopped = 0;
        site.routes.set("/slow", (response) => {
            requests += 1;
            response.on("close", () => {
                stopped += 1;
            });
        });
        const url = `${site.origin}/slow`;
        const remote = files([url], { timeout: 1000 });
        const result = remote.read(url);
        await expect.poll(() => requests).toBe(1);
        stop(remote);
        await expect.poll(() => stopped, { timeout: 500 }).toBe(1);
        // Nothing of it is kept.
        remote.allow([]);
        expect(await result).toEqual({ status: "not-allowed" });
        expect(remote.explain(url)).toEqual({});
    });

    test("does not remove several layers of compression", async () => {
        site.routes.set("/packed", (response) => {
            response.setHeader("content-encoding", "gzip, gzip");
            response.end(gzipSync(gzipSync("a = 1")));
        });
        const url = `${site.origin}/packed`;
        const remote = files([url]);
        expect(await remote.read(url)).toEqual({ status: "not-found" });
        expect(remote.explain(url).reason).toBe("it is compressed more than once");
    });

    test("says why a request failed, also without a message", async () => {
        const cause = Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });
        const url = "https://example.com/a.bconf";
        const remote = files([url], {
            fetch: async () => Promise.reject(new TypeError("fetch failed", { cause })),
        });
        await remote.read(url);
        expect(remote.explain(url).reason).toBe("ECONNREFUSED");
    });

    test("only names itself if it is told to", async () => {
        const url = `${site.origin}/a.bconf`;
        await files([url]).read(url);
        await files([url], { userAgent: "my-tool" }).read(url);
        expect(site.requests.map(({ headers }) => headers["user-agent"])).toEqual([
            "node",
            "my-tool",
        ]);
    });

    test("calls fetch the way that browsers need", async () => {
        const url = "https://example.com/a.bconf";
        const calls: unknown[] = [];
        const remote = files([url], {
            async fetch(this: unknown, _url, init) {
                calls.push(this, init?.headers);
                return new Response("a = 1");
            },
        });
        expect(await remote.read(url)).toMatchObject({ status: "loaded" });
        // Another header can need the permission of the server.
        expect(calls).toEqual([undefined, {}]);
    });

    test("does not follow a redirect that a browser says nothing about", async () => {
        const url = "https://example.com/a.bconf";
        const request = vi.fn<typeof fetch>(async () =>
            Object.defineProperties(new Response(null), {
                type: { value: "opaqueredirect" },
                status: { value: 0 },
                ok: { value: false },
            }),
        );
        const remote = files([url], { fetch: request });
        expect(await remote.read(url)).toEqual({ status: "not-found" });
        expect(remote.explain(url).reason).toBe(
            "it redirects, and a browser does not say where to",
        );
        expect(request).toHaveBeenCalledOnce();
    });
});
