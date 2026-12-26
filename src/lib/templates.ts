import {leavesComputer, pageInput, requestInput, type Workflow, type WorkflowStep} from "../../shared/workflow.ts";
import {type ProviderId, providerIds, type SettingsInfo} from "../../shared/types.ts";

type ModelChoice = Pick<WorkflowStep, "provider" | "model">;

const none: ModelChoice = {provider: null, model: ""};

/** The first connected model that stays on this computer, or the first that doesn't */
function pickModel(settings: SettingsInfo, isPrivate: boolean): ModelChoice {
    const order: ProviderId[] = settings.activeProvider == null ? [...providerIds] : [settings.activeProvider, ...providerIds];
    const provider = order.find((id) => {
        const {connected, baseUrl, model} = settings.providers[id];
        return connected && leavesComputer(id, baseUrl, model) !== isPrivate;
    });
    return provider == null ? none : {provider, model: settings.providers[provider].model};
}

export function newStep(settings: SettingsInfo, inputs: string[], details: Partial<WorkflowStep> = {}): WorkflowStep {
    const active = settings.activeProvider;
    return {
        id: crypto.randomUUID(), name: "", kind: "read", instructions: "", inputs, review: false, mask: false, options: {}, conditions: {}, skills: [], lookup: false,
        ...(active == null ? none : {provider: active, model: settings.providers[active].model}),
        ...details
    };
}

export const templates: Array<{name: string, description: string, create(settings: SettingsInfo): Workflow}> = [{
    name: "Remove personal details first",
    description: "A model on this computer removes them, then a stronger hosted one does the work.",
    create: (settings) => {
        const clean = newStep(settings, [requestInput], {
            ...pickModel(settings, true),
            name: "Remove personal details",
            instructions: `Copy the text word for word, but replace every detail that could identify a person: names, addresses, \
dates of birth, employers, phone numbers, emails, usernames, and account or ID numbers.

Use labels such as [NAME_1], [ADDRESS_1] and [DATE_1], and the same label each time the same detail appears. Don't summarize, shorten or \
answer anything in the text.`,
            review: true,
            mask: true
        });
        const work = newStep(settings, [clean.id], {
            ...pickModel(settings, false),
            name: "Do the work",
            instructions: "Summarize the main points and list any follow-ups. Labels such as [NAME_1] stand for removed details. Keep them as they are."
        });
        return {id: crypto.randomUUID(), name: "Remove personal details first", steps: [clean, work]};
    }
}, {
    name: "Two readers, one result",
    description: "Two models look for different things at the same time, and a third combines what they found.",
    create: (settings) => {
        const facts = newStep(settings, [requestInput], {name: "Find facts", instructions: "List every date, amount, name and deadline."});
        const risks = newStep(settings, [requestInput], {name: "Find problems", instructions: "List anything unclear, risky or missing."});
        const combined = newStep(settings, [facts.id, risks.id], {
            name: "Combine", instructions: "Combine both lists into one short report. Point out where they disagree."
        });
        return {id: crypto.randomUUID(), name: "Two readers, one result", steps: [facts, risks, combined]};
    }
}, {
    name: "Read the page, then act",
    description: "One model reads the open page, and another uses the browser with what it found.",
    create: (settings) => {
        const reader = newStep(settings, [requestInput, pageInput], {name: "Read the page", instructions: "Find what the user asks about in the page."});
        const actor = newStep(settings, [requestInput, reader.id], {name: "Use the browser", kind: "browse", instructions: "Do what the user asks."});
        return {id: crypto.randomUUID(), name: "Read the page, then act", steps: [reader, actor]};
    }
}, {
    name: "Start empty",
    description: "Add your own steps.",
    create: (settings) => ({id: crypto.randomUUID(), name: "New workflow", steps: [newStep(settings, [requestInput])]})
}];
