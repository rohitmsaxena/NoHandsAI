import type {ProviderId, SettingsInfo} from "./types.ts";

/** What a step can be given: the user's text and files, a picture of the open page, or the result of an earlier step */
export const requestInput = "request";
export const pageInput = "page";

export const effortLevels = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof effortLevels)[number];

/** How a step's model should work. Anything left out is the model's own default */
export type ModelOptions = {
    /** How much the model thinks before answering */
    effort?: Effort,
    /** The longest answer it may give, in tokens */
    maxTokens?: number,
    /** How varied its wording is, from 0 to 2 */
    temperature?: number
};

export const maxAnswerTokens = 16_000;

export type WorkflowStep = {
    id: string,
    name: string,
    /** "read" sends its inputs to the model once and keeps the answer. "browse" lets the model use the browser */
    kind: "read" | "browse",
    provider: ProviderId | null,
    model: string,
    instructions: string,
    /** Everything this step sees. Nothing else is ever sent to its model */
    inputs: string[],
    /** Pause so the user can check and edit the result before later steps get it */
    review: boolean,
    /** Also mask emails, phone numbers, card numbers and similar in the result, without relying on the model */
    mask: boolean,
    options: ModelOptions,
    /**
     * For an arrow from an earlier step to this one, when to follow it, in the user's words. The key is the earlier step.
     * An arrow without a condition is always followed
     */
    conditions: Record<string, string>,
    /** Where the step sits on the canvas */
    position?: {x: number, y: number},
    /** The skills this step works by. Their text is added to its instructions */
    skills: string[],
    /** Passages from the user's documents that fit this step's inputs are added to what it gets */
    lookup: boolean
};

export const maxCondition = 1000;

export type Workflow = {
    id: string,
    name: string,
    steps: WorkflowStep[]
};

export const maxSteps = 20;
const maxInstructions = 20_000;

/** Checks a workflow from the UI or from disk. Returns null when it isn't one */
export function parseWorkflow(value: any, providers: readonly string[]): Workflow | null {
    const isText = (text: unknown, max = 200) => typeof text === "string" && text.length <= max;
    if (value == null || typeof value !== "object" || !isText(value.id) || !isText(value.name) || !Array.isArray(value.steps) ||
        value.steps.length === 0 || value.steps.length > maxSteps)
        return null;

    const earlier = new Set<string>([requestInput, pageInput]);
    const steps: WorkflowStep[] = [];
    for (const step of value.steps) {
        if (step == null || typeof step !== "object" || !isText(step.id) || step.id === "" || earlier.has(step.id) || !isText(step.name) ||
            !isText(step.model, 500) || !isText(step.instructions, maxInstructions) || !["read", "browse"].includes(step.kind) ||
            !Array.isArray(step.inputs))
            return null;

        steps.push({
            id: step.id,
            name: step.name,
            kind: step.kind,
            provider: providers.includes(step.provider) ? step.provider : null,
            model: step.model,
            instructions: step.instructions,
            // A step can only use what comes before it
            inputs: [...new Set<string>(step.inputs)].filter((input) => earlier.has(input)),
            review: step.review === true,
            mask: step.mask === true,
            options: parseOptions(step.options),
            // A condition belongs to an arrow from another step, so the others are dropped
            conditions: Object.fromEntries(Object.entries(step.conditions != null && typeof step.conditions === "object" ? step.conditions : {})
                .filter(([from, text]) => from !== requestInput && from !== pageInput && earlier.has(from) && step.inputs.includes(from) &&
                    typeof text === "string" && text.trim() !== "")
                .map(([from, text]) => [from, (text as string).slice(0, maxCondition)])),
            skills: (Array.isArray(step.skills) ? step.skills : []).filter((skill: unknown) => isText(skill, 100)).slice(0, 20),
            lookup: step.lookup === true,
            ...(Number.isFinite(step.position?.x) && Number.isFinite(step.position?.y)
                ? {position: {x: Math.max(0, Math.round(step.position.x)), y: Math.max(0, Math.round(step.position.y))}}
                : {})
        });
        earlier.add(step.id);
    }

    return {id: value.id, name: value.name, steps};
}

function parseOptions(value: any): ModelOptions {
    const number = (given: unknown, min: number, max: number) => (
        typeof given === "number" && Number.isFinite(given) ? Math.min(max, Math.max(min, given)) : undefined
    );
    const maxTokens = number(value?.maxTokens, 16, maxAnswerTokens);
    const temperature = number(value?.temperature, 0, 2);

    return {
        ...(effortLevels.includes(value?.effort) ? {effort: value.effort as Effort} : {}),
        ...(maxTokens == null ? {} : {maxTokens: Math.round(maxTokens)}),
        ...(temperature == null ? {} : {temperature})
    };
}

/** OpenAI's models that think before answering. They take an effort, and no temperature */
export function isOpenAiReasoner(model: string) {
    return /^(o\d|gpt-([5-9]|\d\d))/.test(model);
}

/** Which settings a model takes. The rest aren't offered, and aren't sent */
export function supportedOptions(provider: ProviderId, model: string, settings: SettingsInfo): {efforts: Effort[], temperature: boolean} {
    if (provider === "anthropic")
        return {efforts: settings.providers.anthropic.efforts[model] ?? [], temperature: false};
    if (provider === "openai" && isOpenAiReasoner(model))
        return {efforts: ["low", "medium", "high"], temperature: false};

    return {efforts: [], temperature: true};
}

/** A step's settings without the ones its model doesn't take */
export function usableOptions(options: ModelOptions, provider: ProviderId, model: string, settings: SettingsInfo): ModelOptions {
    const supported = supportedOptions(provider, model, settings);
    return {
        ...(options.effort != null && supported.efforts.includes(options.effort) ? {effort: options.effort} : {}),
        ...(options.maxTokens == null ? {} : {maxTokens: options.maxTokens}),
        ...(options.temperature != null && supported.temperature ? {temperature: options.temperature} : {})
    };
}

/** Whether a value is the id of a step, and not the user's text or the page */
export const isStepInput = (input: string) => input !== requestInput && input !== pageInput;

/**
 * Puts steps in an order where each comes after the steps its arrows come from, keeping the given order where it can.
 * Returns null when the arrows go round in a circle.
 */
export function sortSteps(steps: WorkflowStep[]): WorkflowStep[] | null {
    const sorted: WorkflowStep[] = [];
    const left = [...steps];
    const ids = new Set(steps.map((step) => step.id));

    while (left.length > 0) {
        const index = left.findIndex((step) => step.inputs.every((input) => !ids.has(input) || sorted.some((done) => done.id === input)));
        if (index === -1)
            return null;

        sorted.push(...left.splice(index, 1));
    }

    return sorted;
}

/** What's missing before a workflow can run, or null when it's ready */
export function findProblem(workflow: Workflow, settings: SettingsInfo) {
    for (const [index, step] of workflow.steps.entries()) {
        const name = step.name || `Step ${index + 1}`;
        if (step.provider == null || !settings.providers[step.provider].models.includes(step.model))
            return `Pick a model for “${name}”.`;
        if (step.instructions.trim() === "")
            return `Write instructions for “${name}”.`;
        if (step.inputs.length === 0 && step.kind === "read")
            return `Draw an arrow to “${name}”, so it gets something to work on.`;
    }

    return null;
}

/** Whether using this model sends data to another computer */
export function leavesComputer(provider: ProviderId, baseUrl: string, model: string) {
    if (provider === "downloaded" || provider === "trained")
        return false;
    // Ollama also offers hosted models, through the same local address
    if (/[-:]cloud$/.test(model))
        return true;

    try {
        return !["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname);
    } catch {
        return true;
    }
}
