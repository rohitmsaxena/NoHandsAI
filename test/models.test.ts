import {createHash} from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {groupVersions, Hub, isRepo, isSafeModelPath, type Probe} from "../electron/models/hub.ts";
import {ModelLibrary} from "../electron/models/library.ts";
import type {AddressInfo} from "node:net";

const content = Buffer.from("x".repeat(300_000) + "end");
const sha256 = createHash("sha256").update(content)
    .digest("hex");
const repo = "owner/tiny-GGUF";
const id = `${repo}/tiny-Q4.gguf`;
let folder: string;
let hubServer: http.Server;
let storage: http.Server;
let entries: unknown[];
let isCutShort: boolean;
let body: Buffer;
const storageRequests: http.IncomingHttpHeaders[] = [];
const hubRequests: http.IncomingHttpHeaders[] = [];

const listen = async (server: http.Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
};
const probe: Probe = async (url, headers) => {
    const response = await fetch(url, {headers, redirect: "manual"});
    return {status: response.status, location: response.headers.get("location")};
};
const vault = {encrypt: async (text: string) => `sealed:${text.length}`, decrypt: async () => null};
let library: ModelLibrary;

beforeEach(async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "models-"));
    [isCutShort, body] = [false, content];
    storageRequests.length = 0;
    hubRequests.length = 0;
    entries = [{type: "file", path: "tiny-Q4.gguf", size: content.length, lfs: {oid: sha256, size: content.length}}, {type: "file", path: "README.md", size: 5}];

    storage = http.createServer((request, response) => {
        storageRequests.push(request.headers);
        const start = Number(request.headers.range?.match(/bytes=(\d+)-/)?.[1] ?? 0);
        response.statusCode = start > 0 ? 206 : 200;
        if (isCutShort) {
            response.setHeader("content-length", body.length - start);
            response.write(body.subarray(start, start + 100_000), () => setTimeout(() => response.destroy(), 30));
        } else
            response.end(body.subarray(start));
    });
    const storagePort = await listen(storage);
    hubServer = http.createServer((request, response) => {
        hubRequests.push(request.headers);
        if (request.url!.startsWith("/api/models/"))
            response.end(JSON.stringify(entries));
        else if (request.url!.startsWith("/api/whoami")) {
            response.statusCode = request.headers.authorization === "Bearer hf_good" ? 200 : 401;
            response.end("{}");
        } else {
            response.statusCode = 302;
            response.setHeader("location", `http://localhost:${storagePort}/file`);
            response.end();
        }
    });
    const base = `http://127.0.0.1:${await listen(hubServer)}`;
    library = new ModelLibrary(folder, fetch, vault, () => undefined, (getToken) => new Hub(base, fetch, probe, getToken));
});
afterEach(() => {
    hubServer.close();
    storage.close();
});

it("downloads a model, checks it, and finds it again after a restart", async () => {
    await library.listFiles(repo);
    await library.download(id);
    expect(library.installed).toEqual([{id, size: content.length, canSee: false}]);
    expect(fs.readFileSync(library.locate(id)!.model)).toEqual(content);

    const again = new ModelLibrary(folder, fetch, vault, () => undefined, () => null as never);
    await again.load();
    expect(again.installed).toHaveLength(1);

    await library.remove(id);
    expect(library.installed).toEqual([]);
    expect(fs.existsSync(path.join(folder, id))).toBe(false);
});

it("continues a broken download", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    isCutShort = true;
    await library.download(id);
    expect(library.describe().downloads[0]).toMatchObject({status: "failed"});

    isCutShort = false;
    await library.download(id);
    expect(storageRequests.at(-1)!.range).toMatch(/^bytes=[1-9]\d+-$/);
    expect(fs.readFileSync(library.locate(id)!.model)).toEqual(content);
});

it("rejects and deletes a file with the wrong content", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    body = Buffer.from(content);
    body[5] = 0;
    await library.download(id);
    expect(library.installed).toEqual([]);
    expect(library.describe().downloads[0]!.error).toMatch(/damaged/);
    expect(fs.existsSync(path.join(folder, `${id}.part`))).toBe(false);
});

it("sends the token to Hugging Face but not to the storage server", async () => {
    expect(await library.setToken("hf_bad")).toMatchObject({ok: false});
    expect(await library.setToken("hf_good")).toMatchObject({ok: true});
    await library.download(id);
    expect(hubRequests.at(-1)!.authorization).toBe("Bearer hf_good");
    expect(storageRequests).toHaveLength(1);
    expect(storageRequests[0]).not.toHaveProperty("authorization");
    expect(fs.readFileSync(path.join(folder, "models.json"), "utf8")).not.toContain("hf_good");
});

it("finds a model that was renamed, without telling another server the token", async () => {
    await library.setToken("hf_good");
    const [original] = hubServer.listeners("request") as [http.RequestListener];
    hubServer.removeAllListeners("request");
    hubServer.on("request", (request, response) => {
        if (request.url!.startsWith("/api/models/old/")) {
            response.statusCode = 307;
            response.setHeader("location", request.url!.replace("/old/name/", `/${repo}/`));
            response.end();
        } else if (request.url!.startsWith("/api/models/evil/")) {
            response.statusCode = 307;
            response.setHeader("location", `http://localhost:${(storage.address() as AddressInfo).port}/x`);
            response.end();
        } else
            original(request, response);
    });
    expect(await library.listFiles("old/name")).toMatchObject({ok: true, value: [{name: "tiny-Q4"}]});
    expect(await library.listFiles("evil/name")).toMatchObject({ok: false});
    expect(storageRequests).toHaveLength(0);
});

it("can be cancelled", async () => {
    const download = library.download(id);
    library.cancel(id);
    await download;
    expect(library.describe()).toMatchObject({installed: [], downloads: []});
});

it("keeps downloads inside the models folder", () => {
    expect(["a.gguf", "Q4/a-00001-of-00002.gguf"].every(isSafeModelPath)).toBe(true);
    expect(["../a.gguf", "a/../../b.gguf", "/etc/a.gguf", "a\\..\\b.gguf", "C:a.gguf", "a.bin", "a//b.gguf"].some(isSafeModelPath)).toBe(false);
    expect(isRepo("Qwen/Qwen3-VL-4B-Instruct-GGUF")).toBe(true);
    expect(["../x", "a/..", "a/b/c", "a", "a/b?x"].some(isRepo)).toBe(false);
});

it("groups the files that Hugging Face lists", () => {
    const file = (name: string, size: number) => ({path: name, size, sha256: null});
    const versions = groupVersions("Qwen/Qwen3-VL-4B-Instruct-GGUF", [
        file("Qwen3VL-4B-Instruct-F16.gguf", 8_051_286_144), file("Qwen3VL-4B-Instruct-Q4_K_M.gguf", 2_497_281_664),
        file("mmproj-Qwen3VL-4B-Instruct-F16.gguf", 836_180_256), file("mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf", 453_974_304),
        file("big/Big-00002-of-00002.gguf", 5), file("big/Big-00001-of-00002.gguf", 5), file("Broken-00001-of-00003.gguf", 5)
    ], 8e9);

    expect(versions.map(({name, fits}) => [name, fits])).toEqual([
        ["Big", true], ["Qwen3VL-4B-Instruct-Q4_K_M", true], ["Qwen3VL-4B-Instruct-F16", false]
    ]);
    expect(versions[0]!.files.map(({path: name}) => name)).toEqual(["big/Big-00001-of-00002.gguf", "big/Big-00002-of-00002.gguf"]);
    expect(versions[1]).toMatchObject({canSee: true, size: 2_497_281_664 + 836_180_256, vision: {path: "mmproj-Qwen3VL-4B-Instruct-F16.gguf"}});
});
