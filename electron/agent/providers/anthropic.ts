import {type Effort, effortLevels, maxAnswerTokens} from "../../../shared/workflow.ts";
import {requestJson} from "./http.ts";
import type {Fetch, ModelClient, Turn} from "./types.ts";
import type {Screenshot} from "../page.ts";

const headers = (apiKey: string) => ({"x-api-key": apiKey, "anthropic-version": "2026-10-21"});

export async function listAnthropicModels(fetch: Fetch, baseUrl: string, apiKey: string, signal: AbortSignal): Promise<string[]> {
    const response = await requestJson(fetch, `${baseUrl}/models?limit=100`, {headers: headers(apiKey), signal});
    return (response?.data ?? []).map((model: any) => model?.id).filter((id: unknown) => typeof id === "string");
}

/** The models with the effort levels each one takes, as the provider reports them */
export async function listAnthropicEfforts(fetch: Fetch, baseUrl: string, apiKey: string, signal: AbortSignal) {
    const response = await requestJson(fetch, `${baseUrl}/models?limit=100`, {headers: headers(apiKey), signal});
    const efforts: Record<string, Effort[]> = {};
    for (const model of Array.isArray(response?.data) ? response.data : []) {
        const effort = model?.capabilities?.effort;
        if (typeof model?.id === "string" && effort?.supported === true)
            efforts[model.id] = effortLevels.filter((level) => effort[level]?.supported === true);
    }

    return efforts;
}

export function createAnthropicClient(fetch: Fetch, baseUrl: string, apiKey: string, model: string): ModelClient {
    const source = `anthropic/${model}`;

    return {
        async reply({system, turns, tools, signal, options}) {
            const response = await requestJson(fetch, `${baseUrl}/messages`, {
                headers: headers(apiKey),
                signal,
                body: {
                    model,
                    "max_tokens": options?.maxTokens ?? maxAnswerTokens,
                    ...(options?.effort == null ? {} : {"output_config": {effort: options.effort}}),
                    system: [{type: "text", text: system, "cache_control": {type: "ephemeral"}}],
                    ...(tools.length === 0 ? {} : {
                        tools: tools.map(({name, description, parameters}) => ({name, description, "input_schema": parameters}))
                    }),
                    messages: turns.map((turn) => toMessage(turn, source))
                }
            });
            const content: any[] = Array.isArray(response?.content) ? response.content : [];

            return {
                role: "assistant",
                text: content.filter((block) => block.type === "text").map((block) => block.text)
                    .join("\n")
                    .trim(),
                calls: content
                    .filter((block) => block.type === "tool_use")
                    .map((block) => ({id: block.id, name: block.name, arguments: block.input})),
                raw: content.length > 0 ? {source, content} : undefined,
                isCut: response?.stop_reason === "max_tokens"
            };
        }
    };
}

function toMessage(turn: Turn, source: string) {
    if (turn.role === "user")
        return {role: "user", content: [...(turn.images ?? []).map(toImage), {type: "text", text: turn.text}]};

    if (turn.role === "assistant") {
        if (turn.raw?.source === source)
            return {role: "assistant", content: turn.raw.content};

        return {
            role: "assistant",
            content: [
                ...(turn.text === "" && turn.calls.length > 0 ? [] : [{type: "text", text: turn.text || "(no reply)"}]),
                ...turn.calls.map((call) => ({type: "tool_use", id: call.id, name: call.name, input: call.arguments ?? {}}))
            ]
        };
    }

    return {
        role: "user",
        content: turn.results.map((result) => ({
            type: "tool_result",
            "tool_use_id": result.callId,
            "is_error": result.isError ?? false,
            content: [
                {type: "text", text: result.text},
                ...[...result.frames ?? [], ...(result.image == null ? [] : [result.image])].map(toImage)
            ]
        }))
    };
}

function toImage({mediaType, data}: Screenshot) {
    return {type: "image", source: {type: "base64", "media_type": mediaType, data}};
}
