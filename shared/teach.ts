// Ways for a user to make their own model better at their work, without changing the model itself.

/** Know-how written once and given to any step, or to the agent, that should work that way */
export type Skill = {
    id: string,
    name: string,
    /** When it applies, in a line */
    description: string,
    /** What the model is told */
    text: string,
    /** The agent in the chat uses it too */
    forAgent: boolean
};

/** A text file the user added, to be looked things up in */
export type DocumentInfo = {
    id: string,
    name: string,
    /** In characters */
    size: number,
    passages: number
};

/** A part of a document that fits a question */
export type Passage = {
    document: string,
    text: string
};

/** An answer the user approved or corrected. It shows a model what a good result looks like */
export type Example = {
    id: string,
    /** What the examples belong to: one step of one workflow, or the chat */
    key: string,
    /** A name for the list, such as the step's name */
    label: string,
    /** The instructions the model had, which every example of the same job shares */
    instructions: string,
    /** What the model was asked */
    prompt: string,
    /** The answer as the user wants it */
    answer: string,
    /** Whether the user changed the model's answer, or took it as it was */
    corrected: boolean,
    /** The model that gave the first answer */
    model: string,
    savedAt: number
};

export type TeachInfo = {
    skills: Skill[],
    documents: DocumentInfo[],
    examples: Example[],
    /** Saved examples are shown to the model when it does the same job again */
    useExamples: boolean,
    /** The agent in the chat looks things up in the documents */
    agentLookup: boolean
};

export const chatKey = "chat";
export const maxSkills = 60;
export const maxSkillText = 12_000;
export const maxDocuments = 200;
export const maxDocumentCharacters = 2_000_000;
export const maxExamples = 2000;
export const maxExampleCharacters = 20_000;

/** Checks a skill from the UI or from disk. Returns null when it isn't one */
export function parseSkill(value: any): Skill | null {
    const isText = (text: unknown, max: number) => typeof text === "string" && text.length <= max;
    if (value == null || typeof value !== "object" || !isText(value.id, 100) || value.id === "" || !isText(value.name, 100) ||
        !isText(value.description, 300) || !isText(value.text, maxSkillText))
        return null;

    return {id: value.id, name: value.name, description: value.description, text: value.text, forAgent: value.forAgent === true};
}
