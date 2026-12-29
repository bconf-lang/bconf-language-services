// Checks what is published, because everything else here uses the TypeScript files.

import { execFileSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

type Manifest = {
    version: string;
    bin: Record<string, string>;
    dependencies: Record<string, string>;
};

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));

/** A project that has the server and the language service installed. */
let project: string;
let installed: string;
let manifest: Manifest;

beforeAll(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), "bconf-lsp-")));
    const modules = join(project, "node_modules");
    for (const folder of ["language-service", "lsp"]) {
        const cwd = join(PACKAGES, folder);
        const tarball = join(project, `${folder}.tgz`);
        execFileSync("pnpm", ["pack", "--out", tarball], { cwd, stdio: "pipe" });
        execFileSync("tar", ["-xf", tarball, "-C", project]);
        installed = join(modules, "@bconf", folder);
        cpSync(join(project, "package"), installed, { recursive: true });
        rmSync(join(project, "package"), { recursive: true });
        manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as Manifest;
        for (const name of Object.keys(manifest.dependencies)) {
            const link = join(modules, name);
            if (!existsSync(link)) {
                symlinkSync(realpathSync(join(cwd, "node_modules", name)), link, "junction");
            }
        }
    }
}, 60_000);

afterAll(() => {
    rmSync(project, { recursive: true, force: true });
});

test("the command runs", () => {
    const main = join(installed, manifest.bin["bconf-lsp"] ?? "");
    const output = execFileSync(process.execPath, [main, "--version"], { encoding: "utf8" });
    expect(output).toBe(`${manifest.version}\n`);
});
