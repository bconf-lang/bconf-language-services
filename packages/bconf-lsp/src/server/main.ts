#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { ProposedFeatures, createConnection } from "vscode-languageserver/node";
import { startServer } from "./server.ts";

const { version } = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string };

const TRANSPORT = /^--(?:stdio|node-ipc|socket|pipe)(?:=|$)/;

if (process.argv.includes("--version")) {
    process.stdout.write(`${version}\n`);
} else {
    // Editors can choose how to talk to the server. Most use stdio, and some don't say so.
    if (!process.argv.some((arg) => TRANSPORT.test(arg))) {
        process.argv.push("--stdio");
    }
    startServer(createConnection(ProposedFeatures.all), { version });
}
