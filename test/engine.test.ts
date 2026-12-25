import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {LocalEngine} from "../electron/models/engine.ts";

const {signal} = new AbortController();
const originalPath = process.env.PATH;
let folder: string;
let engine: LocalEngine;

/** Processes of the stand-in server that are still running */
const running = () => {
    try {
        return execFileSync("pgrep", ["-f", path.join(folder, "llama-server")]).toString()
            .trim()
            .split("\n").length;
    } catch {
        return 0;
    }
};

beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "engine-"));
    fs.writeFileSync(path.join(folder, "llama-server"), `#!${process.execPath}
        const args = process.argv;
        const model = args[args.indexOf("--model") + 1];
        require("node:fs").appendFileSync(${JSON.stringify(path.join(folder, "log"))}, "start " + model + "\\n");
        if (model === "broken") process.exit(1);
        require("node:http").createServer((request, response) => response.end(model)).listen(args[args.indexOf("--port") + 1], "127.0.0.1");
    `, {mode: 0o755});
    process.env.PATH = `${folder}${path.delimiter}${originalPath}`;
    engine = create(100);
});
/** Every model in these tests needs 46 units of memory, so two fit in 100 and three don't */
const create = (memory: number) => new LocalEngine((id) => ({model: id, vision: null, size: 40}), fetch, () => undefined, memory);
afterEach(() => {
    engine.dispose();
    process.env.PATH = originalPath;
});

const ask = (id: string) => engine.use(id, signal, async (url) => await (await fetch(url)).text());

it("keeps models loaded side by side while they fit, and reuses them", async () => {
    expect(await Promise.all([ask("a"), ask("a"), ask("b")])).toEqual(["a", "a", "b"]);
    expect(fs.readFileSync(path.join(folder, "log"), "utf8").split("\n")
        .filter(Boolean)
        .toSorted()).toEqual(["start a", "start b"]);
    expect(engine.loadedModels.toSorted()).toEqual(["a", "b"]);
    expect(running()).toBe(2);
});

it("unloads the model that went unused longest when the next one doesn't fit", async () => {
    expect([await ask("a"), await ask("b"), await ask("a"), await ask("c")]).toEqual(["a", "b", "a", "c"]);
    expect(engine.loadedModels.toSorted()).toEqual(["a", "c"]);
    expect(running()).toBe(2);
});

it("waits for a busy model to finish before unloading it", async () => {
    engine.dispose();
    engine = create(50);
    let finish = () => {};
    const first = engine.use("a", signal, () => new Promise<string>((resolve) => {
        finish = () => resolve("a done");
    }));
    const second = ask("b");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(engine.loadedModels).toEqual(["a"]);
    finish();
    expect([await first, await second]).toEqual(["a done", "b"]);
    expect(engine.loadedModels).toEqual(["b"]);
    expect(running()).toBe(1);
});

it("loads a model that's larger than the limit when nothing else is loaded", async () => {
    engine.dispose();
    engine = create(10);
    expect(await ask("a")).toBe("a");
});

it("explains a model that can't be loaded, and carries on with the next", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(ask("broken")).rejects.toThrow(/couldn't be loaded/);
    expect(await ask("a")).toBe("a");
});

it("lets a waiting request be stopped without disturbing the others", async () => {
    let finish = () => {};
    const first = engine.use("a", signal, () => new Promise<void>((resolve) => {
        finish = resolve;
    }));
    const abort = new AbortController();
    const second = engine.use("a", abort.signal, async () => "never");
    const third = ask("a");
    abort.abort(new Error("stopped"));
    await expect(second).rejects.toThrow("stopped");
    await vi.waitFor(() => expect(engine.loadedModels).toEqual(["a"]));
    await new Promise((resolve) => setTimeout(resolve, 400));
    finish();
    await first;
    expect(await third).toBe("a");
});

it("leaves nothing running when the app closes while a model is starting", async () => {
    const request = ask("a");
    engine.dispose();
    await expect(request).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(running()).toBe(0);
});
