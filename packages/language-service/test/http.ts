// A web server on this computer, which keeps what was requested.

import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Request = { method: string; url: string; headers: IncomingHttpHeaders };

/** Answers a request. Without a handler for its path, the server responds with 404. */
export type Handler = (response: ServerResponse) => void;

export type Site = {
    /** Such as `http://127.0.0.1:1234`. */
    origin: string;
    requests: Request[];
    /** By the path of a request. */
    routes: Map<string, Handler>;
    close(): Promise<void>;
};

export function text(body: string | Uint8Array): Handler {
    return (response) => {
        response.end(body);
    };
}

export function redirect(location: string, status = 302): Handler {
    return (response) => {
        response.writeHead(status, { location, "set-cookie": "session=secret" }).end();
    };
}

export async function serve(): Promise<Site> {
    const requests: Request[] = [];
    const routes = new Map<string, Handler>();
    const server = createServer(({ method = "", url = "", headers }, response) => {
        requests.push({ method, url, headers });
        const handler = routes.get(url);
        if (handler === undefined) {
            response.writeHead(404).end("not = found");
            return;
        }
        handler(response);
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    return {
        origin: `http://127.0.0.1:${port}`,
        requests,
        routes,
        close: () =>
            new Promise((resolve) => {
                server.closeAllConnections();
                server.close(() => {
                    resolve();
                });
            }),
    };
}
