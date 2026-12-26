import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {bestCheckpoint, splitExamples, toMessages, Trainer, trainingPlan} from "../electron/teach/trainer.ts";
import type {Example} from "../shared/teach.ts";

/** Stands in for Python with MLX: it makes an environment, "trains" by writing the files MLX writes, and serves a model */
const fakePython = (nodePath: string) => `#!${nodePath}\n${fs.readFileSync(path.join(import.meta.dirname, "..", "e2e", "fake-python.cjs"), "utf8")}`;


const original = {...process.env};
let folder: string;
let trainer: Trainer;
const create = () => new Trainer(path.join(folder, "training"), fetch, () => "mlx-community/Guess-8bit", () => undefined);
const examples = (count: number): Example[] => Array.from({length: count}, (_, index) => ({
    id: String(index), key: "w/s", label: "Replies", instructions: "Reply.", prompt: `Question ${index}`, answer: `Answer ${index}`,
    corrected: false, model: "m", savedAt: index
}));
const idle = () => vi.waitFor(() => expect(trainer.describe().status).toBe("idle"), {timeout: 10_000});

beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "trainer-"));
    fs.writeFileSync(path.join(folder, "python"), fakePython(process.execPath), {mode: 0o755});
    process.env["NOHANDS_PYTHON"] = path.join(folder, "python");
    process.env["NOHANDS_TRAINING"] = "1";
    trainer = create();
});
afterEach(() => {
    trainer.dispose();
    process.env = {...original};
});

it("holds examples back to check the result, and plans a few passes", () => {
    const {train, heldBack} = splitExamples(Array.from({length: 20}, (_, index) => index));
    expect(heldBack).toHaveLength(3);
    expect([...train, ...heldBack].toSorted((a, b) => a - b)).toEqual(Array.from({length: 20}, (_, index) => index));
    expect(splitExamples([1, 2, 3, 4, 5, 6, 7, 8]).heldBack).toHaveLength(2);
    expect(trainingPlan(6)).toEqual({iterations: 24, every: 4});
    expect(trainingPlan(100).iterations).toBe(300);
    expect(trainingPlan(5000).iterations).toBe(600);
    expect(toMessages({instructions: "", prompt: "Q", answer: "A"}).map(({role}) => role)).toEqual(["user", "assistant"]);
});

it("picks the checkpoint that did best on the held-back examples", () => {
    const lines = [{event: "validation", iteration: 10, val_loss: 1.6, val_token_accuracy: 0.6}, {event: "train", iteration: 20},
        {event: "validation", iteration: 20, val_loss: 0.9, val_token_accuracy: 0.76}, {event: "validation", iteration: 30, val_loss: 1.1}];
    expect(bestCheckpoint(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n{"event": "valid`)).toEqual({iteration: 20, loss: 0.9, accuracy: 0.76});
    expect(bestCheckpoint("")).toBeNull();
});

it("sets up, trains an add-on, compares before and after, and serves the trained model", async () => {
    expect(trainer.describe()).toMatchObject({supported: true, setup: "missing", baseModel: "mlx-community/Guess-8bit", addOns: []});
    expect(trainer.start(examples(10))).toMatch(/Set up training first/);
    await trainer.setUp();
    expect(trainer.describe().setup).toBe("ready");
    expect(trainer.start(examples(3))).toMatch(/at least 8 examples.*You have 3/);

    trainer.setBaseModel("mlx-community/Tiny-8bit");
    expect(trainer.start(examples(14))).toBeNull();
    expect(trainer.describe().status).toBe("training");
    expect(trainer.start(examples(14))).toMatch(/already running/);
    await idle();

    const [addOn] = trainer.describe().addOns;
    expect(addOn).toMatchObject({baseModel: "mlx-community/Tiny-8bit", examples: 12, accuracy: 0.8, enabled: true});
    expect(addOn!.id).toMatch(/^Tiny-8bit, taught \d{4}-\d\d-\d\d \d\d:\d\d$/);
    // The held-back examples weren't trained on, and they're the ones compared
    const used = JSON.parse(fs.readFileSync(path.join(folder, "training", "trained-with.json"), "utf8"));
    expect(used.train.trim().split("\n")).toHaveLength(12);
    expect(used.valid.trim().split("\n")).toHaveLength(2);
    expect(addOn!.comparisons).toHaveLength(2);
    for (const comparison of addOn!.comparisons) {
        expect(used.valid).toContain(comparison.prompt);
        expect(used.train).not.toContain(`"${comparison.prompt}"`);
        expect(comparison.before).toBe(`before [mlx-community/Tiny-8bit]: ${comparison.prompt}`);
        // The best checkpoint is kept, not the last one
        expect(comparison.after).toBe(`after (weights at 20) [mlx-community/Tiny-8bit]: ${comparison.prompt}`);
    }

    // It's offered as a model, and answers through its own server under the base model's name
    expect(trainer.list()).toEqual([addOn!.id]);
    const {signal} = new AbortController();
    const reply = await trainer.use(addOn!.id, signal, async (url, _key, serverModel) => {
        const response = await fetch(`${url}/v1/chat/completions`, {method: "POST", body: JSON.stringify({model: serverModel, messages: [{content: "Hi"}]})});
        return (await response.json() as any).choices[0].message.content as string;
    });
    expect(reply).toBe("after (weights at 20) [mlx-community/Tiny-8bit]: Hi");

    // Switched off, it isn't offered. It's still there after a restart, until it's deleted
    trainer.setEnabled(addOn!.id, false);
    expect(trainer.list()).toEqual([]);
    await expect(trainer.use(addOn!.id, signal, async () => "x")).rejects.toThrow(/switched off/);
    trainer.dispose();
    trainer = create();
    expect(trainer.describe()).toMatchObject({setup: "ready", baseModel: "mlx-community/Tiny-8bit", addOns: [{id: addOn!.id, enabled: false}]});
    trainer.remove(addOn!.id);
    expect(create().describe().addOns).toEqual([]);
}, 30_000);

it("explains a model that MLX can't find, a failed install, and a wrong name", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await trainer.setUp();
    trainer.setBaseModel("not a model");
    expect(trainer.start(examples(9))).toMatch(/as it's named on Hugging Face/);
    trainer.setBaseModel("mlx-community/missing");
    expect(trainer.start(examples(9))).toBeNull();
    await vi.waitFor(() => expect(trainer.describe()).toMatchObject({status: "failed", error: expect.stringMatching(/wasn't found/)}));
    expect(trainer.describe().addOns).toEqual([]);

    process.env["FAKE_PIP_FAILS"] = "1";
    const other = new Trainer(path.join(folder, "other"), fetch, () => "", () => undefined);
    await other.setUp();
    expect(other.describe()).toMatchObject({setup: "failed", error: expect.stringMatching(/couldn't be installed/)});
    expect(other.list()).toEqual([]);
});

it("can be stopped while training, and leaves nothing behind", async () => {
    await trainer.setUp();
    // A training run that never ends by itself
    fs.writeFileSync(path.join(folder, "training", "venv", "bin", "python"), `#!${process.execPath}\nsetInterval(() => {}, 1000);`, {mode: 0o755});
    expect(trainer.start(examples(9))).toBeNull();
    trainer.stop();
    await idle();
    expect(trainer.describe()).toMatchObject({status: "idle", error: null, addOns: []});
});
