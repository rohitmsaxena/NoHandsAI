import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {beforeEach, expect, it} from "vitest";
import {TeachLibrary} from "../electron/teach/library.ts";
import {rank, splitPassages, words} from "../electron/teach/search.ts";
import {WorkflowRunner} from "../electron/workflows/runner.ts";
import {chatKey} from "../shared/teach.ts";
import type {ModelRequest} from "../electron/agent/providers/types.ts";
import type {Workflow, WorkflowStep} from "../shared/workflow.ts";

let folder: string;
const create = () => new TeachLibrary(folder, () => undefined);

beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "teach-"));
});

const handbook = `Refunds

A customer may return a kettle within 30 days of delivery. The refund goes back to the card that was used, within five working days.

Shipping

Orders leave the warehouse on weekdays. Delivery to the islands takes two days longer.

Warranty

Every kettle has a two year warranty. It covers the heating element, and it doesn't cover limescale.`;

it("finds the passages that fit a question, by the words they share", () => {
    expect(words("The Refund is for the kettle's 30 days!")).toEqual(["refund", "kettle", "30", "days"]);
    const passages = splitPassages(handbook, 200);
    expect(passages).toHaveLength(3);
    expect(rank("How long does a refund take?", passages, (text) => text, 2)[0]).toContain("five working days");
    expect(rank("Is limescale covered by the warranty?", passages, (text) => text, 1)[0]).toContain("two year warranty");
    expect(rank("What's the weather like?", passages, (text) => text, 3)).toEqual([]);
    // A very long paragraph is cut up, and nothing is lost
    const long = splitPassages("word ".repeat(1000), 300);
    expect(long.length).toBeGreaterThan(10);
    expect(long.join(" ").split(/\s+/).length).toBe(1000);
});

it("keeps skills, documents and examples between launches", () => {
    const library = create();
    expect(library.saveSkill(JSON.stringify({id: "tone", name: "Our tone", description: "Customer replies", text: "Be warm and brief.", forAgent: true}))).toBe(true);
    expect(library.saveSkill("{}")).toBe(false);
    library.addDocument("handbook.txt", handbook);
    library.saveExample({key: "w/s", label: "Replies", instructions: "Reply.", prompt: "Kettle broke", answer: "Sorry! A refund is on its way.", corrected: true, model: "m"});

    const again = create();
    expect(again.describe()).toMatchObject({
        skills: [{name: "Our tone", forAgent: true}], documents: [{name: "handbook.txt"}],
        examples: [{answer: "Sorry! A refund is on its way.", corrected: true}], useExamples: true
    });
    expect(again.skillsText(["tone"])).toContain("## Our tone (Customer replies)\nBe warm and brief.");
    expect(again.skillsText(["other"])).toBe("");
    expect(again.agentSkills).toEqual(["tone"]);
    expect(again.lookUp("warranty limescale")[0]).toMatchObject({document: "handbook.txt"});

    again.removeSkill("tone");
    again.removeDocument(again.describe().documents[0]!.id);
    again.removeExample(again.describe().examples[0]!.id);
    expect(create().describe()).toMatchObject({skills: [], documents: [], examples: []});
});

it("gives the closest saved examples of the same job, and none when turned off", () => {
    const library = create();
    const save = (key: string, prompt: string, answer: string) => library.saveExample({key, label: "L", instructions: "", prompt, answer, corrected: false, model: "m"});
    save("w/s", "The kettle arrived broken", "Refund reply");
    save("w/s", "Where is my parcel?", "Shipping reply");
    save("w/other", "The kettle arrived broken", "Another step's reply");
    save(chatKey, "What is our refund rule?", "30 days");

    expect(library.examplesFor("w/s", "My kettle is broken").map(({answer}) => answer)).toEqual(["Refund reply"]);
    // The same question isn't shown as its own example, and a newer answer to it replaces the old one
    expect(library.examplesFor("w/s", "Where is my parcel?").map(({answer}) => answer)).not.toContain("Shipping reply");
    save("w/s", "Where is my parcel?", "Better shipping reply");
    expect(library.describe().examples.filter(({key}) => key === "w/s").map(({answer}) => answer)).toEqual(["Refund reply", "Better shipping reply"]);
    expect(library.examplesFor(chatKey, "Tell me a joke")).toEqual([]);

    expect(library.exportExamples().split("\n")
        .map((line) => JSON.parse(line).messages.at(-1).content)).toContain("30 days");
    library.setUseExamples(false);
    expect(library.examplesFor("w/s", "My kettle is broken")).toEqual([]);
});

it("gives a workflow step its skills, lookups and examples, and no other step's", async () => {
    const library = create();
    library.saveSkill(JSON.stringify({id: "tone", name: "Our tone", description: "", text: "Sign off with: Warmly, the kettle team.", forAgent: false}));
    library.addDocument("handbook.txt", handbook);
    const step = (id: string, more: Partial<WorkflowStep>): WorkflowStep => ({
        id, name: id, kind: "read", provider: "local", model: "m", instructions: `Do ${id}`, inputs: ["request"], review: false, mask: false,
        options: {}, conditions: {}, skills: [], lookup: false, ...more
    });
    const workflow: Workflow = {id: "w", name: "W", steps: [step("taught", {skills: ["tone"], lookup: true}), step("plain", {})]};
    library.saveExample({key: "w/taught", label: "W: taught", instructions: "", prompt: "A refund question", answer: "An approved reply", corrected: false, model: "m"});

    const sent: ModelRequest[] = [];
    const runner = new WorkflowRunner({
        createClientFor: () => ({
            reply: async (request) => {
                sent.push(request);
                return {role: "assistant", text: "Draft reply", calls: []};
            }
        }),
        coordinatesFor: () => "pixels", approval: "risky", typingMistakes: true
    }, async () => ({data: "", mediaType: "image/jpeg", width: 1, height: 1}), () => undefined, library);
    await runner.run(workflow, "Can I get a refund for my kettle?");

    const [taught, plain] = ["Do taught", "Do plain"].map((mark) => JSON.stringify(sent.find((request) => request.system.includes(mark))));
    expect(taught).toContain("Warmly, the kettle team");
    expect(taught).toContain("within 30 days of delivery");
    expect(taught).toContain("An approved reply");
    for (const taughtOnly of ["Warmly", "30 days", "approved reply"])
        expect(plain).not.toContain(taughtOnly);

    // A finished step's answer can be kept, as it is or corrected
    expect(runner.exampleOf("taught")).toMatchObject({key: "w/taught", label: "W: taught", answer: "Draft reply", instructions: "Do taught"});
    expect(runner.exampleOf("taught")!.prompt).toContain("Can I get a refund for my kettle?");
    expect(runner.exampleOf("taught")!.prompt).not.toContain("30 days");
    expect(runner.exampleOf("nope")).toBeNull();
});
