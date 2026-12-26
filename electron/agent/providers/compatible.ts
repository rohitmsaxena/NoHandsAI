import {randomUUID} from "node:crypto";
import {requestJson} from "./http.ts";
import {parseArguments} from "./openai.ts";
import {type Fetch, type ModelClient, type ModelRequest, ProviderError, type ToolCall, type Turn} from "./types.ts";
import type {Screenshot} from "../page.ts";
import type {ToolDefinition} from "../tools.ts";

const headers = (apiKey: string): Record<string, string> => (apiKey === "" ? {} : {authorization: `Bearer ${apiKey}`});

export async function listCompatibleModels(fetch: Fetch, baseUrl: string, apiKey: string, signal: AbortSignal): Promise<string[]> {
    const response = await requestJson(fetch, `${baseUrl}/models`, {headers: headers(apiKey), signal});
    return (response?.data ?? []).map((model: any) => model?.id).filter((id: unknown) => typeof id === "string");
}

/**
 * For servers that follow OpenAI's Chat Completions API: Ollama, LM Studio, llama.cpp, vLLM, OpenRouter and others.
 * Some models there can't call tools, so those are asked to write each action as JSON instead.
 */
export function createCompatibleClient(fetch: Fetch, baseUrl: string, apiKey: string, model: string): ModelClient {
    let writesJson = false;

    async function send({system, turns, tools, signal, options}: ModelRequest) {
        const response = await requestJson(fetch, `${baseUrl}/chat/completions`, {
            headers: headers(apiKey),
            signal,
            body: {
                model,
                stream: false,
                ...(options?.maxTokens == null ? {} : {"max_tokens": options.maxTokens}),
                ...(options?.temperature == null ? {} : {temperature: options.temperature}),
                messages: [
                    {role: "system", content: writesJson && tools.length > 0 ? system + jsonInstructions(tools) : system},
                    ...turns.flatMap((turn) => toMessages(turn, writesJson))
                ],
                ...(writesJson || tools.length === 0 ? {} : {tools: tools.map((tool) => ({type: "function", function: tool}))})
            }
        });
        return response?.choices?.[0];
    }

    return {
        async reply(request) {
            let choice: any;

            try {
                choice = await send(request);
            } catch (error) {
                const lacksTools = error instanceof ProviderError && error.status != null && error.status >= 400 &&
                    /tool|function/i.test(error.message) && !writesJson;
                if (!lacksTools)
                    throw error;

                writesJson = true;
                choice = await send(request);
            }

            const message = choice?.message;

            const text = (typeof message?.content === "string" ? message.content : "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
            const calls: ToolCall[] = (Array.isArray(message?.tool_calls) ? message.tool_calls : [])
                .filter((call: any) => typeof call?.function?.name === "string")
                .map((call: any) => ({
                    id: call.id || randomUUID(), name: call.function.name, arguments: parseArguments(call.function.arguments)
                }));

            // Small models sometimes write the call as text even when tools are available
            const written = calls.length === 0 ? findWrittenCall(text, request.tools) : null;
            if (written != null)
                return {role: "assistant", text: written.before, calls: [{id: randomUUID(), ...written.call}]};

            return {role: "assistant", text, calls, isCut: choice?.finish_reason === "length"};
        }
    };
}

function jsonInstructions(tools: ToolDefinition[]) {
    return `

How to act
To use a tool, reply with only one JSON object and nothing after it, like {"tool": "click", "arguments": {"x": 100, "y": 200}}. You then \
get the result. To finish, reply in plain text without JSON. The tools:
${tools.map((tool) => `- ${tool.name}: ${tool.description} Arguments: ${JSON.stringify(tool.parameters.properties)}`).join("\n")}`;
}

/** Finds a JSON tool call in a reply, with or without a code block around it */
export function findWrittenCall(text: string, tools: ToolDefinition[]) {
    for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
        const end = endOfObject(text, start);
        if (end === -1)
            continue;

        try {
            const value = JSON.parse(text.slice(start, end));
            const name = value.tool ?? value.name;
            if (tools.some((tool) => tool.name === name))
                return {
                    before: text.slice(0, start).replace(/(```(json)?|<tool_call>)\s*$/, "")
                        .trim(),
                    call: {name: name as string, arguments: value.arguments ?? value.parameters ?? {}}
                };
        } catch {
            // Not JSON after all
        }
    }

    return null;
}

function endOfObject(text: string, start: number) {
    let depth = 0;
    let isInString = false;

    for (let index = start; index < text.length; index++) {
        const character = text[index];
        if (isInString) {
            if (character === "\\")
                index++;
            else if (character === "\"")
                isInString = false;
        } else if (character === "\"")
            isInString = true;
        else if (character === "{")
            depth++;
        else if (character === "}" && --depth === 0)
            return index + 1;
    }

    return -1;
}

function toMessages(turn: Turn, writesJson: boolean): unknown[] {
    if (turn.role === "user")
        return [{role: "user", content: turn.images?.length ? [{type: "text", text: turn.text}, ...turn.images.map(toImage)] : turn.text}];

    if (turn.role === "assistant") {
        if (writesJson)
            return [{
                role: "assistant",
                content: [turn.text, ...turn.calls.map((call) => JSON.stringify({tool: call.name, arguments: call.arguments}))]
                    .filter((part) => part !== "")
                    .join("\n") || "(no reply)"
            }];

        return [{
            role: "assistant",
            content: turn.text,
            ...(turn.calls.length === 0 ? {} : {
                "tool_calls": turn.calls.map((call) => ({
                    id: call.id, type: "function", function: {name: call.name, arguments: JSON.stringify(call.arguments ?? {})}
                }))
            })
        }];
    }

    // This API doesn't take images in tool results, so they follow in a user message
    const images = turn.results.flatMap((result) => [...result.frames ?? [], ...(result.image == null ? [] : [result.image])].map(toImage));

    if (writesJson)
        return [{
            role: "user",
            content: [{type: "text", text: turn.results.map((result) => `Result of ${result.name}: ${result.text}`).join("\n")}, ...images]
        }];

    return [
        ...turn.results.map((result) => ({role: "tool", "tool_call_id": result.callId, content: result.text})),
        ...(images.length === 0 ? [] : [{role: "user", content: [{type: "text", text: "The page now:"}, ...images]}])
    ];
}

function toImage({mediaType, data}: Screenshot) {
    return {type: "image_url", "image_url": {url: `data:${mediaType};base64,${data}`}};
}
