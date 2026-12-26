import {isOpenAiReasoner} from "../../../shared/workflow.ts";
import {requestJson} from "./http.ts";
import type {Fetch, ModelClient, ToolCall, Turn} from "./types.ts";
import type {Screenshot} from "../page.ts";

const headers = (apiKey: string) => ({authorization: `Bearer ${apiKey}`});

/** The list has every OpenAI model, so this drops the ones that can't chat */
const chatModel = /^(gpt-|chatgpt-|o\d)/;
const otherModel = /audio|realtime|transcribe|tts|image|search|instruct|embedding|moderation|gpt-3\.5/;

export async function listOpenAiModels(fetch: Fetch, baseUrl: string, apiKey: string, signal: AbortSignal): Promise<string[]> {
    const response = await requestJson(fetch, `${baseUrl}/models`, {headers: headers(apiKey), signal});
    return (response?.data ?? [])
        .filter((model: any) => typeof model?.id === "string" && chatModel.test(model.id) && !otherModel.test(model.id))
        .sort((a: any, b: any) => (b.created ?? 0) - (a.created ?? 0))
        .map((model: any) => model.id);
}

/** Uses the Responses API, which keeps a model's reasoning between steps */
export function createOpenAiClient(fetch: Fetch, baseUrl: string, apiKey: string, model: string): ModelClient {
    const source = `openai/${model}`;
    const reasons = isOpenAiReasoner(model);

    return {
        async reply({system, turns, tools, signal, options}) {
            const response = await requestJson(fetch, `${baseUrl}/responses`, {
                headers: headers(apiKey),
                signal,
                body: {
                    model,
                    instructions: system,
                    // Screenshots can be private, so nothing is kept on OpenAI's side for later requests
                    store: false,
                    ...(options?.maxTokens == null ? {} : {"max_output_tokens": options.maxTokens}),
                    ...(options?.effort == null || !reasons ? {} : {reasoning: {effort: options.effort}}),
                    ...(options?.temperature == null || reasons ? {} : {temperature: options.temperature}),
                    ...(reasons ? {include: ["reasoning.encrypted_content"]} : {}),
                    ...(tools.length === 0 ? {} : {tools: tools.map((tool) => ({type: "function", strict: false, ...tool}))}),
                    input: turns.flatMap((turn) => toItems(turn, source))
                }
            });
            const output: any[] = Array.isArray(response?.output) ? response.output : [];
            const parts = output.filter((item) => item.type === "message").flatMap((item) => item.content ?? []);

            return {
                role: "assistant",
                text: parts.map((part) => part.text ?? part.refusal ?? "").join("\n")
                    .trim(),
                calls: output
                    .filter((item) => item.type === "function_call")
                    .map((item): ToolCall => ({id: item.call_id, name: item.name, arguments: parseArguments(item.arguments)})),
                raw: output.length > 0 ? {source, content: output} : undefined,
                isCut: response?.status === "incomplete"
            };
        }
    };
}

export function parseArguments(value: unknown): unknown {
    if (typeof value !== "string")
        return value;

    try {
        return JSON.parse(value);
    } catch {
        return {};
    }
}

function toItems(turn: Turn, source: string): unknown[] {
    if (turn.role === "user")
        return [{role: "user", content: [{type: "input_text", text: turn.text}, ...(turn.images ?? []).map(toImage)]}];

    if (turn.role === "assistant") {
        if (turn.raw?.source === source)
            return turn.raw.content as unknown[];

        return [
            ...(turn.text === "" ? [] : [{role: "assistant", content: turn.text}]),
            ...turn.calls.map((call) => ({
                type: "function_call", "call_id": call.id, name: call.name, arguments: JSON.stringify(call.arguments ?? {})
            }))
        ];
    }

    return turn.results.map((result) => ({
        type: "function_call_output",
        "call_id": result.callId,
        output: [
            {type: "input_text", text: result.text},
            ...[...result.frames ?? [], ...(result.image == null ? [] : [result.image])].map(toImage)
        ]
    }));
}

function toImage({mediaType, data}: Screenshot) {
    return {type: "input_image", detail: "high", "image_url": `data:${mediaType};base64,${data}`};
}
