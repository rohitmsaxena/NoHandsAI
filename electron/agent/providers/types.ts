import type {Screenshot} from "../page.ts";
import type {ToolDefinition} from "../tools.ts";
import type {ModelOptions} from "../../../shared/workflow.ts";

export type ToolCall = {
    id: string,
    name: string,
    arguments: unknown
};

export type ToolResult = {
    callId: string,
    name: string,
    text: string,
    image?: Screenshot,
    /** Earlier pictures of something that moves, oldest first. The image above is the latest */
    frames?: Screenshot[],
    isError?: boolean
};

/** The conversation in a form that no provider owns, so the user can switch models halfway */
export type Turn =
    | {role: "user", text: string, images?: Screenshot[]}
    | {
        role: "assistant",
        text: string,
        calls: ToolCall[],
        /** The provider's own version of this turn, which keeps its reasoning. Only replayed to the same model */
        raw?: {source: string, content: unknown},
        /** The reply hit its length limit, so the end is missing */
        isCut?: boolean
    }
    | {role: "tool", results: ToolResult[]};

export type ModelReply = Extract<Turn, {role: "assistant"}>;

export type ModelRequest = {
    system: string,
    turns: Turn[],
    tools: ToolDefinition[],
    signal: AbortSignal,
    /** Settings for this request. Only ones the model takes may be given */
    options?: ModelOptions
};

export type Fetch = (url: string, options: RequestInit) => Promise<Response>;

export type ModelClient = {
    reply(request: ModelRequest): Promise<ModelReply>
};

export class ProviderError extends Error {
    public readonly status: number | null;

    public constructor(message: string, status: number | null = null) {
        super(message);
        this.status = status;
    }
}
