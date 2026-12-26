import {expect, it, vi} from "vitest";
import {createAnthropicClient} from "../electron/agent/providers/anthropic.ts";
import {createCompatibleClient, findWrittenCall} from "../electron/agent/providers/compatible.ts";
import {requestJson} from "../electron/agent/providers/http.ts";
import {createOpenAiClient, listOpenAiModels} from "../electron/agent/providers/openai.ts";
import {keepLatestImages} from "../electron/agent/runner.ts";
import {ToolArguments, tools} from "../electron/agent/tools.ts";
import type {Turn} from "../electron/agent/providers/types.ts";

const {signal} = new AbortController();
const image = {data: "QUJD", mediaType: "image/jpeg", width: 10, height: 10} as const;
const turns: Turn[] = [
    {role: "user", text: "Go"},
    {role: "assistant", text: "Looking", calls: [{id: "c1", name: "screenshot", arguments: {}}]},
    {role: "tool", results: [{callId: "c1", name: "screenshot", text: "The page now.", image}]}
];

function fakeFetch(...replies: Array<[status: number, body: unknown]>) {
    return vi.fn(async (_url: string, _options: RequestInit) => {
        const [status, body] = replies.length > 1 ? replies.shift()! : replies[0]!;
        return new Response(JSON.stringify(body), {status});
    });
}
const bodyOf = (fetch: ReturnType<typeof fakeFetch>, call = 0) => JSON.parse(fetch.mock.calls[call]![1].body as string);

it("talks to Anthropic", async () => {
    const content = [{type: "thinking", thinking: "", signature: "s"}, {type: "text", text: "Hi"}, {type: "tool_use", id: "t1", name: "click", input: {x: 1, y: 2}}];
    const fetch = fakeFetch([200, {content}]);
    const client = createAnthropicClient(fetch, "https://api.anthropic.com/v1", "key", "claude-x");
    const reply = await client.reply({system: "S", turns, tools, signal});

    expect(reply).toMatchObject({text: "Hi", calls: [{id: "t1", name: "click", arguments: {x: 1, y: 2}}]});
    const body = bodyOf(fetch);
    expect(body.messages.map((message: any) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(body.messages[2].content[0]).toMatchObject({type: "tool_result", tool_use_id: "c1", content: [{type: "text"}, {type: "image"}]});
    expect(fetch.mock.calls[0]![1]).toMatchObject({redirect: "error", headers: {"x-api-key": "key"}});

    // Its own turns go back unchanged, which keeps the reasoning
    await client.reply({system: "S", turns: [...turns, reply], tools, signal});
    expect(bodyOf(fetch, 1).messages[3].content).toEqual(content);
});

it("talks to OpenAI, and can take over a chat from another provider", async () => {
    const output = [{type: "reasoning", id: "r"}, {type: "function_call", call_id: "f1", name: "scroll", arguments: "{\"x\":1}"}];
    const fetch = fakeFetch([200, {output}]);
    const client = createOpenAiClient(fetch, "https://api.openai.com/v1", "key", "gpt-6");
    const foreign: Turn = {role: "assistant", text: "", calls: [{id: "t1", name: "click", arguments: {x: 1}}], raw: {source: "anthropic/x", content: []}};
    const reply = await client.reply({system: "S", turns: [turns[0]!, foreign], tools, signal});

    expect(reply.calls).toEqual([{id: "f1", name: "scroll", arguments: {x: 1}}]);
    const body = bodyOf(fetch);
    expect(body).toMatchObject({store: false, include: ["reasoning.encrypted_content"], instructions: "S"});
    expect(body.input[1]).toEqual({type: "function_call", call_id: "t1", name: "click", arguments: "{\"x\":1}"});
});

it("lists only OpenAI models that can chat, newest first", async () => {
    const data = [{id: "gpt-5", created: 1}, {id: "gpt-6", created: 2}, {id: "gpt-image-1", created: 3}, {id: "whisper-1", created: 4}];
    expect(await listOpenAiModels(fakeFetch([200, {data}]), "https://x/v1", "k", signal)).toEqual(["gpt-6", "gpt-5"]);
});

it("sends screenshots after tool results to compatible servers", async () => {
    const fetch = fakeFetch([200, {choices: [{message: {content: "<think>hm</think>Done"}}]}]);
    const reply = await createCompatibleClient(fetch, "http://localhost/v1", "", "m").reply({system: "S", turns, tools, signal});

    expect(reply).toMatchObject({text: "Done", calls: []});
    expect(bodyOf(fetch).messages.map((message: any) => message.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
    expect(fetch.mock.calls[0]![1].headers).not.toHaveProperty("authorization");
});

it("falls back to written actions when a model can't call tools", async () => {
    const written = "I'll click.\n```json\n{\"tool\": \"click\", \"arguments\": {\"x\": 5, \"y\": 6}}\n```";
    const fetch = fakeFetch([400, {error: {message: "model does not support tools"}}], [200, {choices: [{message: {content: written}}]}]);
    const reply = await createCompatibleClient(fetch, "http://localhost/v1", "", "m").reply({system: "S", turns, tools, signal});

    expect(reply).toMatchObject({text: "I'll click.", calls: [{name: "click", arguments: {x: 5, y: 6}}]});
    expect(bodyOf(fetch, 1)).not.toHaveProperty("tools");
});

it("doesn't mistake other JSON for an action", () => {
    expect(findWrittenCall("The answer is {\"name\": \"Bob\"} and {broken", tools)).toBeNull();
    expect(findWrittenCall("{\"tool\":\"type_text\",\"arguments\":{\"text\":\"a } \\\" b\"}}", tools)?.call.arguments).toEqual({text: "a } \" b"});
});

it("retries when a provider is busy, but not when the key is wrong", async () => {
    const busy = fakeFetch([529, {}], [200, {ok: 1}]);
    expect(await requestJson(busy, "https://x/", {headers: {}, signal}, 1)).toEqual({ok: 1});

    const refused = fakeFetch([401, {error: {message: "invalid x-api-key"}}]);
    await expect(requestJson(refused, "https://x/", {headers: {}, signal}, 1)).rejects.toThrow(/didn't accept the API key.*invalid x-api-key/);
    expect(refused).toHaveBeenCalledTimes(1);
});

it("sends only the latest screenshots", () => {
    const many = Array.from({length: 6}, (_, index): Turn => ({role: "tool", results: [{callId: String(index), name: "click", text: "Clicked.", image}]}));
    const kept = keepLatestImages(many).map((turn) => turn.role === "tool" && turn.results[0]!.image != null);
    expect(kept).toEqual([false, false, false, true, true, true]);
});

it("checks what models send", () => {
    const values = new ToolArguments({x: "12.5", y: "", direction: "Down", text: 5});
    expect(values.number("x")).toBe(12.5);
    expect(() => values.number("y")).toThrow();
    expect(values.choice("direction", ["up", "down"])).toBe("down");
    expect(() => values.string("text")).toThrow();
    expect(() => new ToolArguments(null).number("x")).toThrow();
});

it("sends each provider only the settings it takes", async () => {
    const options = {effort: "low", maxTokens: 900, temperature: 0.2} as const;
    const reply = [200, {content: [{type: "text", text: "Hi"}], output: [], choices: [{message: {content: "Hi"}}]}] as [number, unknown];

    const anthropic = fakeFetch(reply);
    await createAnthropicClient(anthropic, "https://api.anthropic.com/v1", "key", "claude-x").reply({system: "S", turns, tools: [], signal, options});
    expect(bodyOf(anthropic)).toMatchObject({max_tokens: 900, output_config: {effort: "low"}});
    // Current Anthropic models refuse a temperature
    expect(bodyOf(anthropic)).not.toHaveProperty("temperature");

    const reasoner = fakeFetch(reply);
    await createOpenAiClient(reasoner, "https://api.openai.com/v1", "key", "gpt-5").reply({system: "S", turns, tools: [], signal, options});
    expect(bodyOf(reasoner)).toMatchObject({max_output_tokens: 900, reasoning: {effort: "low"}});
    expect(bodyOf(reasoner)).not.toHaveProperty("temperature");

    const plain = fakeFetch(reply);
    await createOpenAiClient(plain, "https://api.openai.com/v1", "key", "gpt-4.1").reply({system: "S", turns, tools: [], signal, options});
    expect(bodyOf(plain)).toMatchObject({max_output_tokens: 900, temperature: 0.2});
    expect(bodyOf(plain)).not.toHaveProperty("reasoning");

    const local = fakeFetch(reply);
    await createCompatibleClient(local, "http://localhost:1/v1", "", "m").reply({system: "S", turns, tools: [], signal, options});
    expect(bodyOf(local)).toMatchObject({max_tokens: 900, temperature: 0.2});

    // Without settings, nothing extra is sent
    const untouched = fakeFetch(reply);
    await createCompatibleClient(untouched, "http://localhost:1/v1", "", "m").reply({system: "S", turns, tools: [], signal});
    expect(Object.keys(bodyOf(untouched)).toSorted()).toEqual(["messages", "model", "stream"]);
});
