// How long the service takes for ordinary documents. Compare the numbers before and after a change,
// on the same machine. `speed.test.ts` has the documents that could take forever.

import { test } from "vitest";
import {
    Workspace,
    findSyntaxProblems,
    type FileHost,
    type Problem,
} from "@bconf/language-service";
import { APP, createHost } from "./helpers.ts";

const SERVICES = Array.from(
    { length: 40 },
    (_, i) => `
$port${i} = ${3000 + i}
services.api${i} = {
    name = "api-${i}"
    image = "registry.example.com/team/api-${i}:\${$version}"
    replicas = (eq($env, "production") => 4 | 1)
    ports = [$port${i}, 9090]
    env = {
        ...$defaults
        DATABASE_URL = "postgres://\${$db.host}:\${$db.port}/api${i}"
        LOG_LEVEL ?= "info"
        FEATURES = ["a", "b", "\${$env}-only"]
    }
    limits.cpu = 0.5
    health = { path = "/healthz"; interval = 30; port = ref("ports.api") }
}
services.api${i}.labels."app.kubernetes.io/name" = "api-${i}"
`,
);

const CONFIG = `@bconf { version = "0.7" }
$env = env("APP_ENV", "development")
$version = "1.4.2"
$db = { host = "db.internal"; port = 5432 }
$defaults = { TZ = "UTC"; NODE_ENV = $env }
ports.api = 80
${SERVICES.join("")}`;

const SHARED = '$region = "eu"\n@export { $region }\nname = "shared"';
const FILES: Record<string, string> = { "shared.bconf": SHARED };
for (let i = 0; i < 20; i += 1) {
    FILES[`m${i}.bconf`] =
        `$shared = @import "./shared.bconf"\n${SERVICES.slice(0, 3).join("")}\n@export { $shared; $out = { id = ${i} } }`;
}
const PROJECT = Object.keys(FILES)
    .map((file, i) => `$m${i} = @import "./${file}"\nmodules.m${i} = { ...$m${i}; id = ${i} }`)
    .join("\n");

/** Different every time, so that nothing which was kept from the last run fits. */
let edit = 0;

/** What happens each time that somebody types. */
async function findProblems(workspace: Workspace): Promise<readonly Problem[] | undefined> {
    return (await workspace.analyze(APP))?.problems;
}

function openProject(host = createHost(FILES)): Workspace {
    const workspace = new Workspace(host);
    workspace.open(APP, PROJECT);
    return workspace;
}

test(`a document with ${CONFIG.split("\n").length} lines`, async ({ bench }) => {
    const workspace = new Workspace(createHost({}));
    workspace.open(APP, CONFIG);
    const analysis = (await workspace.analyze(APP))!;

    await bench.compare(
        bench("find syntax errors", () => {
            findSyntaxProblems(CONFIG);
        }),
        bench("analyze after an edit", async () => {
            workspace.open(APP, `${CONFIG}\nedit = ${(edit += 1)}`);
            await findProblems(workspace);
        }),
        bench("list the variables for a completion", () => {
            analysis.variablesAt(CONFIG.length / 2);
        }),
        bench("read the definition and value of every name", () => {
            analysis.occurrences.map(({ definition, entry }) => [definition, entry]);
        }),
    );
});

const TYPED = `$port = @type int : { min = 1; max = 65535; desc = "A port" }
$service = @type {
    name = @type string : { min = 1 }
    image = @type string
    replicas ?= @type int : { default = 1 }
    ports = @type array :: $port
    env = @type block :: (@type string | @type array)
    limits ?= { cpu = @type number }
    health ?= { path = @type string; interval = @type int; port = $port }
    labels ?= @type block :: string
}
@schema {
    services = @type block :: $service
    ports = @type block :: $port
    edit ?= @type int
}
${CONFIG}`;

test("a document with a schema", async ({ bench }) => {
    const workspace = new Workspace(createHost({}));
    workspace.open(APP, TYPED);
    const analysis = (await workspace.analyze(APP))!;
    const offset = TYPED.indexOf("LOG_LEVEL");

    await bench.compare(
        bench("analyze after an edit", async () => {
            workspace.open(APP, `${TYPED}\nedit = ${(edit += 1)}`);
            await workspace.analyze(APP);
        }),
        bench("find the types at a position", () => {
            analysis.blockTypesAt(offset);
            analysis.valueTypesAt(offset);
        }),
    );
});

test(`a project with ${Object.keys(FILES).length + 1} files`, async ({ bench }) => {
    const host = createHost(FILES);
    const slowHost: FileHost = { read: async (file) => host.read(file) };
    const kept = openProject();
    await kept.analyze(APP);

    await bench.compare(
        bench("open", async () => {
            await findProblems(openProject());
        }),
        bench("open with a host that is async", async () => {
            await findProblems(openProject(slowHost));
        }),
        bench("edit the file that all others import", async () => {
            kept.open("file:///shared.bconf", `${SHARED}\nedit = ${(edit += 1)}`);
            await findProblems(kept);
        }),
        bench("save without a change", async () => {
            kept.refresh();
            await findProblems(kept);
        }),
    );
});
