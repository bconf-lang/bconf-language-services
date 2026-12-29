import { expect, test } from "vitest";
import { DISK } from "../src/files.ts";

test("never reads a file on another computer", async () => {
    expect(await DISK.read("file://host/share/a.bconf")).toEqual({ status: "not-allowed" });
});
