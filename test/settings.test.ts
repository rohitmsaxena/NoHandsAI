import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {beforeEach, expect, it, vi} from "vitest";
import {AgentSettings, type KeyVault, normalizeBaseUrl} from "../electron/agent/settings.ts";
import {isSafeArgument} from "../electron/ipcArguments.ts";

const vault: KeyVault = {
    encrypt: async (text) => Buffer.from(text).toString("hex"),
    decrypt: async (text) => Buffer.from(text, "hex").toString()
};
const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response(JSON.stringify({data: [{id: "a"}, {id: "qwen3-vl"}]})));
let file: string;
const create = (keyVault = vault) => new AgentSettings(file, keyVault, fetch, () => undefined);

beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "settings-")), "settings.json");
    fetch.mockClear();
});

it("saves keys encrypted, and never shows them", async () => {
    const settings = create();
    expect(await settings.connect("anthropic", {apiKey: " sk-secret "})).toEqual({ok: true});
    expect(JSON.stringify(settings.describe())).not.toContain("sk-secret");
    expect(fs.readFileSync(file, "utf8")).not.toContain("sk-secret");

    const again = create();
    await again.load();
    expect(again.describe()).toMatchObject({activeProvider: "anthropic", providers: {anthropic: {hasKey: true, connected: true}}});
});

it("doesn't save a key without secure storage", async () => {
    const settings = create({encrypt: async () => null, decrypt: async () => null});
    await settings.connect("openai", {apiKey: "sk-secret"}).catch(() => undefined);
    await settings.connect("anthropic", {apiKey: "sk-secret"});
    expect(settings.describe().providers.anthropic).toMatchObject({hasKey: true, keyIsSaved: false});
    expect(fs.readFileSync(file, "utf8")).not.toContain("sk-secret");
});

it("doesn't send a saved key to a different server", async () => {
    const settings = create();
    await settings.connect("remote", {baseUrl: "https://one.example.com", apiKey: "sk-one"});
    await settings.connect("remote", {baseUrl: "https://two.example.com"});
    expect(fetch.mock.calls[0]![1].headers).toHaveProperty("authorization", "Bearer sk-one");
    expect(fetch.mock.calls[1]![1].headers).not.toHaveProperty("authorization");
});

it("requires https away from the local network, and prefers a model that can see", async () => {
    const settings = create();
    expect(await settings.connect("remote", {baseUrl: "http://models.example.com"})).toMatchObject({ok: false});
    expect(fetch).not.toHaveBeenCalled();
    expect(await settings.connect("local", {baseUrl: "192.168.1.50:11434"})).toEqual({ok: true});
    expect(settings.describe().providers.local).toMatchObject({baseUrl: "http://192.168.1.50:11434/v1", model: "qwen3-vl"});
});

it("completes server addresses", () => {
    expect(normalizeBaseUrl("localhost:11434")).toBe("http://localhost:11434/v1");
    expect(normalizeBaseUrl("models.example.com")).toBe("https://models.example.com/v1");
    expect(normalizeBaseUrl("https://openrouter.ai/api/v1/")).toBe("https://openrouter.ai/api/v1");
    expect(normalizeBaseUrl("http://localhost:1234/v1/chat/completions")).toBe("http://localhost:1234/v1");
    expect(() => normalizeBaseUrl("")).toThrow();
    expect(() => normalizeBaseUrl("https://user:pass@example.com")).toThrow();
});

it("only accepts simple arguments from the UI", () => {
    expect([undefined, "a", 1, true, {apiKey: "x"}].every(isSafeArgument)).toBe(true);
    expect([null, [], {a: {b: 1}}, () => 1, "x".repeat(300_000)].some(isSafeArgument)).toBe(false);
});
