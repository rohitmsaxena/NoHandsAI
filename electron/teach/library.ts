import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {readJson, writeJson} from "../store.ts";
import {
    chatKey, type DocumentInfo, type Example, maxDocumentCharacters, maxDocuments, maxExampleCharacters, maxExamples, maxSkills, parseSkill,
    type Passage, type Skill, type TeachInfo
} from "../../shared/teach.ts";
import {rank, splitPassages} from "./search.ts";

type StoredDocument = DocumentInfo & {texts: string[]};

const passagesToGive = 4;
const examplesToGive = 3;

/**
 * What the user has taught: skills, documents to look things up in, and answers they approved or corrected.
 * All of it stays in files on this computer. A model is given a piece of it only when the user turned that on for the job.
 */
export class TeachLibrary {
    private readonly folder: string;
    private readonly onChange: () => void;
    private skills: Skill[];
    private documents: StoredDocument[];
    private examples: Example[];
    private useExamples: boolean;
    private agentLookup: boolean;

    public constructor(folder: string, onChange: () => void) {
        this.folder = folder;
        this.onChange = onChange;

        const saved = readJson(path.join(folder, "teach.json")) as any;
        this.skills = (Array.isArray(saved?.skills) ? saved.skills : []).map(parseSkill).filter((skill: Skill | null) => skill != null);
        this.useExamples = saved?.useExamples !== false;
        this.agentLookup = saved?.agentLookup === true;

        const isText = (text: unknown) => typeof text === "string";
        this.documents = (readJson(path.join(folder, "documents.json")) as any[] | null ?? [])
            .filter((item) => isText(item?.id) && isText(item?.name) && Array.isArray(item?.texts) && item.texts.every(isText))
            .map((item): StoredDocument => (
                {id: item.id, name: item.name, size: Number(item.size) || 0, passages: item.texts.length, texts: item.texts}
            ));
        this.examples = (readJson(path.join(folder, "examples.json")) as any[] | null ?? [])
            .filter((item) => [item?.id, item?.key, item?.label, item?.instructions, item?.prompt, item?.answer, item?.model].every(isText))
            .map((item): Example => ({
                id: item.id, key: item.key, label: item.label, instructions: item.instructions, prompt: item.prompt, answer: item.answer,
                corrected: item.corrected === true, model: item.model, savedAt: Number(item.savedAt) || 0
            }));
    }

    public describe(): Omit<TeachInfo, "training"> {
        return {
            skills: this.skills,
            documents: this.documents.map(({id, name, size, passages}) => ({id, name, size, passages})),
            examples: this.examples,
            useExamples: this.useExamples,
            agentLookup: this.agentLookup
        };
    }

    /** Adds a skill, or replaces the one with the same id */
    public saveSkill(json: string) {
        let skill: Skill | null = null;
        try {
            skill = parseSkill(JSON.parse(json));
        } catch {
            // Not JSON
        }

        const isNew = skill != null && !this.skills.some((other) => other.id === skill.id);
        if (skill == null || (isNew && this.skills.length >= maxSkills))
            return false;

        this.skills = isNew ? [...this.skills, skill] : this.skills.map((other) => (other.id === skill.id ? skill : other));
        this.saveSettings();
        return true;
    }

    public removeSkill(id: string) {
        this.skills = this.skills.filter((skill) => skill.id !== id);
        this.saveSettings();
    }

    public setUseExamples(isOn: boolean) {
        this.useExamples = isOn;
        this.saveSettings();
    }

    public setAgentLookup(isOn: boolean) {
        this.agentLookup = isOn;
        this.saveSettings();
    }

    /** The text of the chosen skills, to add to what a model is told. Empty when there are none */
    public skillsText(ids: readonly string[]) {
        const chosen = this.skills.filter((skill) => ids.includes(skill.id) && skill.text.trim() !== "");
        return chosen.length === 0
            ? ""
            : `\n\nThe user taught you how they want this kind of work done. Follow it:\n${chosen
                .map((skill) => `\n## ${skill.name}${skill.description.trim() === "" ? "" : ` (${skill.description.trim()})`}\n${skill.text.trim()}`)
                .join("\n")}`;
    }

    public get agentSkills() {
        return this.skills.filter((skill) => skill.forAgent).map((skill) => skill.id);
    }

    public get agentLooksThingsUp() {
        return this.agentLookup && this.documents.length > 0;
    }

    public addDocument(name: string, text: string) {
        if (this.documents.length >= maxDocuments)
            throw new Error(`There's room for ${maxDocuments} documents. Remove one first.`);
        if (text.length > maxDocumentCharacters)
            throw new Error(`That file is too long. The limit is ${maxDocumentCharacters.toLocaleString("en")} characters.`);

        const texts = splitPassages(text);
        if (texts.length === 0)
            throw new Error("That file has no text in it.");

        const document = {id: randomUUID(), name: name.slice(0, 200), size: text.length, passages: texts.length, texts};
        this.documents = [...this.documents, document];
        this.saveDocuments();
    }

    public removeDocument(id: string) {
        this.documents = this.documents.filter((document) => document.id !== id);
        this.saveDocuments();
    }

    /** The parts of the user's documents that fit a question best */
    public lookUp(question: string): Passage[] {
        const all = this.documents.flatMap((document) => document.texts.map((text) => ({document: document.name, text})));
        return rank(question, all, (passage) => passage.text, passagesToGive);
    }

    /** Keeps an answer the user approved or corrected. One that was saved before for the same question is replaced */
    public saveExample(example: Omit<Example, "id" | "savedAt">) {
        const kept = this.examples.filter((other) => other.key !== example.key || other.prompt !== example.prompt);
        this.examples = [...kept, {
            ...example, id: randomUUID(), savedAt: Date.now(),
            prompt: example.prompt.slice(0, maxExampleCharacters), answer: example.answer.slice(0, maxExampleCharacters)
        }].slice(-maxExamples);
        this.saveExamples();
    }

    public get allExamples(): readonly Example[] {
        return this.examples;
    }

    public removeExample(id: string) {
        this.examples = this.examples.filter((example) => example.id !== id);
        this.saveExamples();
    }

    /** Saved examples of the same job that are closest to what's asked now. None when the user turned examples off */
    public examplesFor(key: string, prompt: string) {
        if (!this.useExamples)
            return [];

        const same = this.examples.filter((example) => example.key === key && example.prompt !== prompt);
        const closest = rank(prompt, same, (example) => example.prompt, examplesToGive);
        // A step's examples are all about the same job, so the newest ones do when none stands out
        return closest.length > 0 || key === chatKey ? closest : same.slice(-examplesToGive);
    }

    /** The examples as lines of JSON, the form that training tools read */
    public exportExamples() {
        return this.examples
            .map((example) => JSON.stringify({messages: [
                ...(example.instructions.trim() === "" ? [] : [{role: "system", content: example.instructions}]),
                {role: "user", content: example.prompt},
                {role: "assistant", content: example.answer}
            ]}))
            .join("\n");
    }

    private saveSettings() {
        writeJson(path.join(this.folder, "teach.json"), {skills: this.skills, useExamples: this.useExamples, agentLookup: this.agentLookup});
        this.onChange();
    }

    private saveDocuments() {
        fs.mkdirSync(this.folder, {recursive: true});
        writeJson(path.join(this.folder, "documents.json"), this.documents);
        this.onChange();
    }

    private saveExamples() {
        writeJson(path.join(this.folder, "examples.json"), this.examples);
        this.onChange();
    }
}

/** How passages and examples are put in front of a model */
export function formatPassages(passages: readonly Passage[]) {
    return passages.map((passage) => `[${passage.document}]\n${passage.text}`).join("\n\n");
}

export function formatExamples(examples: readonly Example[]) {
    return examples.map((example, index) => `Example ${index + 1}\nAsked:\n${example.prompt}\nGood answer:\n${example.answer}`).join("\n\n");
}
