import {
    Workspace,
    type Analysis,
    type FileHost,
    type FileResult,
    type Segment,
    type Value,
} from "@bconf/language-service";

export const APP = "file:///app.bconf";

/** Reads a path such as `servers.0.$port`. */
export function readPath(path: string): Segment[] {
    return path.split(".").map((name): Segment => {
        if (/^-?\d+$/.test(name)) {
            return { type: "index", index: Number(name) };
        }
        return { type: name.startsWith("$") ? "variable" : "key", name };
    });
}

/** Has the files in the root directory. Remote files need permission. */
export function createHost(files: Record<string, string | Uint8Array>): FileHost {
    return {
        read: (file): FileResult => {
            if (!file.startsWith("file:///")) {
                return { status: "not-allowed" };
            }
            const source = files[file.slice("file:///".length)];
            return source === undefined ? { status: "not-found" } : { status: "loaded", source };
        },
    };
}

/** Analyzes a document that can import other files. */
export async function analyze(
    source: string,
    files: Record<string, string | Uint8Array> = {},
): Promise<Analysis> {
    const workspace = new Workspace(createHost(files));
    workspace.open(APP, source);
    return (await workspace.analyze(APP))!;
}

/**
 * Writes what is known about a value as JSON. What is not known is `?`, a key that may not exist
 * ends with `?`, and `...` stands for other keys or items.
 */
export function show(value: Value): unknown {
    switch (value.kind) {
        case "unknown":
            return "?";
        case "float":
            return value.value.toString();
        case "block": {
            const entries = [
                ...value.keys().map((name) => ({ type: "key" as const, name })),
                ...value.variables().map((name) => ({ type: "variable" as const, name })),
            ].map((segment) => {
                const { exists, value: entry } = value.get(segment);
                return [`${segment.name}${exists === "yes" ? "" : "?"}`, show(entry)];
            });
            return Object.fromEntries(value.isComplete ? entries : [...entries, ["...", "?"]]);
        }
        case "array": {
            if (value.length === undefined) {
                return ["..."];
            }
            return Array.from({ length: value.length }, (_, index) => show(value.get(index).value));
        }
        default:
            return value.value;
    }
}

/**
 * The problems as `severity code marked text`, with a `?` after the severity of a conditional
 * error.
 */
export function listProblems({ problems, source }: Analysis): string[] {
    return problems.map(
        ({ severity, isConditional, code, range }) =>
            `${severity}${isConditional ? "?" : ""} ${code} ${source.slice(range.from, range.to)}`,
    );
}

/** Parts of an ordinary document, to measure how long something takes. */
export const SERVICES = Array.from(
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

export const CONFIG = `@bconf { version = "0.7" }
$env = env("APP_ENV", "development")
$version = "1.4.2"
$db = { host = "db.internal"; port = 5432 }
$defaults = { TZ = "UTC"; NODE_ENV = $env }
ports.api = 80
${SERVICES.join("")}`;
