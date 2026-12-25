import {expect, it, vi} from "vitest";
import {maskPatterns} from "../electron/workflows/mask.ts";
import {WorkflowRunner} from "../electron/workflows/runner.ts";
import {leavesComputer, pageInput, parseWorkflow, requestInput, type Workflow, type WorkflowStep} from "../shared/workflow.ts";
import type {ModelReply, ModelRequest} from "../electron/agent/providers/types.ts";
import type {ProviderId} from "../shared/types.ts";

const image = {data: "QUJD", mediaType: "image/jpeg", width: 1, height: 1} as const;
const step = (id: string, provider: ProviderId, inputs: string[], more: Partial<WorkflowStep> = {}): WorkflowStep => ({
    id, name: id, kind: "read", provider, model: "m", instructions: `Do ${id}`, inputs, review: false, mask: false, options: {}, ...more
});
const workflow = (...steps: WorkflowStep[]): Workflow => ({id: "w", name: "W", steps});

function create(reply: (provider: ProviderId, request: ModelRequest) => Promise<Partial<ModelReply>> | Partial<ModelReply>) {
    const sent: Array<{provider: ProviderId, text: string}> = [];
    const runner = new WorkflowRunner({
        createClientFor: (provider) => ({
            reply: async (request) => {
                sent.push({provider, text: JSON.stringify(request)});
                return {role: "assistant", text: "", calls: [], ...await reply(provider, request)};
            }
        }),
        coordinatesFor: () => "pixels",
        approval: "risky",
        typingMistakes: true
    }, async () => image, () => undefined);
    return {runner, sent};
}
const statuses = (runner: WorkflowRunner) => runner.describe()!.steps.map(({status}) => status);

it("never shows a step anything but its own inputs", async () => {
    const secret = "Zoë Quill, zoe@quill.example";
    const {runner, sent} = create((provider) => ({text: provider === "downloaded" ? "[NAME_1] wants a refund. zoe@quill.example" : "Refund [NAME_1]"}));
    await runner.run(workflow(step("clean", "downloaded", [requestInput], {mask: true}), step("work", "anthropic", ["clean"])), secret);

    expect(runner.describe()).toMatchObject({status: "done", steps: [{}, {text: "Refund [NAME_1]"}]});
    expect(sent.map(({provider}) => provider)).toEqual(["downloaded", "anthropic"]);
    expect(sent[0]!.text).toContain("Zoë Quill");
    expect(sent[1]!.text).toContain("[NAME_1] wants a refund. [EMAIL_1]");
    expect(sent[1]!.text).not.toMatch(/Zoë|Quill|zoe@/);
});

it("runs independent steps at the same time, and combines them", async () => {
    let running = 0;
    let most = 0;
    const {runner, sent} = create(async (_provider, {system}) => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running--;
        return {text: `did ${system.match(/Do (\w+)/)![1]}`};
    });
    await runner.run(workflow(step("a", "openai", [requestInput]), step("b", "local", [pageInput]), step("c", "remote", ["a", "b"])), "hello");

    expect(most).toBe(2);
    expect(sent[1]!.text).toContain("QUJD");
    expect(sent[0]!.text).not.toContain("QUJD");
    expect(sent[2]!.text).toMatch(/did a.*did b/);
});

it("waits for a review, and passes on the edited text", async () => {
    const {runner, sent} = create((_provider, {system}) => ({text: system.includes("Do a") ? "draft with Bob" : "final"}));
    const run = runner.run(workflow(step("a", "local", [requestInput], {review: true}), step("b", "anthropic", ["a"])), "x");
    await vi.waitFor(() => expect(statuses(runner)).toEqual(["review", "waiting"]));
    expect(sent).toHaveLength(1);

    runner.approve("a", "draft with [NAME_1]");
    await run;
    expect(sent[1]!.text).toContain("draft with [NAME_1]");
    expect(sent[1]!.text).not.toContain("Bob");
});

it("skips what depends on a failed step, but not the rest", async () => {
    const {runner, sent} = create((_provider, {system}) => {
        if (system.includes("Do a"))
            throw new Error("No luck");
        return {text: "ok"};
    });
    await runner.run(workflow(step("a", "local", [requestInput]), step("b", "anthropic", ["a"]), step("c", "openai", [requestInput])), "x");
    expect(statuses(runner)).toEqual(["failed", "skipped", "done"]);
    expect(runner.describe()).toMatchObject({status: "failed", steps: [{text: "No luck"}, {}, {}]});
    expect(sent.some(({provider}) => provider === "anthropic")).toBe(false);
});

it("doesn't pass on an answer that was cut short", async () => {
    const {runner} = create(() => ({text: "half an ans", isCut: true}));
    await runner.run(workflow(step("a", "local", [requestInput]), step("b", "anthropic", ["a"])), "x");
    expect(statuses(runner)).toEqual(["failed", "skipped"]);
});

it("can be stopped, during a request and during a review", async () => {
    const {runner} = create((_provider, {signal}) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
    }));
    const run = runner.run(workflow(step("a", "local", [requestInput]), step("b", "local", ["a"])), "x");
    await vi.waitFor(() => expect(statuses(runner)[0]).toBe("running"));
    runner.stop();
    await run;
    expect(runner.describe()!.status).toBe("stopped");

    const {runner: second} = create(() => ({text: "x"}));
    const review = second.run(workflow(step("a", "local", [requestInput], {review: true})), "x");
    await vi.waitFor(() => expect(statuses(second)[0]).toBe("review"));
    second.stop();
    await review;
    expect(second.isBusy).toBe(false);
});

it("masks details that have a fixed form", () => {
    expect(maskPatterns("Mail a.b@c.example or a.b@c.example, not x@y.example")).toBe("Mail [EMAIL_1] or [EMAIL_1], not [EMAIL_2]");
    expect(maskPatterns("Card 4111 1111 1111 1111, SSN 123-45-6789")).toBe("Card [CARD_1], SSN [SSN_1]");
    expect(maskPatterns("Call (303) 555-0142 or +1 303-555-0143 or +13035550144")).toBe("Call [PHONE_1] or [PHONE_2] or [PHONE_3]");
    expect(maskPatterns("[EMAIL_1] and new@c.example at 10.0.0.12")).toBe("[EMAIL_1] and [EMAIL_2] at [IP_1]");
    const plain = "On 2026-12-24 we sold 1,250 items for $19.99 (order 20261224), version 1.2.3.";
    expect(maskPatterns(plain)).toBe(plain);
});

it("checks workflows, and drops connections to later steps", () => {
    const good = workflow(step("a", "local", [requestInput, "b"]), step("b", "openai", ["a", "a", "gone"]));
    const providers = ["local", "openai"];
    expect(parseWorkflow(good, providers)!.steps.map(({inputs}) => inputs)).toEqual([[requestInput], ["a"]]);
    expect(parseWorkflow(workflow(step("a", "nope" as ProviderId, [])), providers)!.steps[0]!.provider).toBeNull();
    for (const bad of [null, {}, {...good, steps: []}, workflow(step("a", "local", []), step("a", "local", [])), workflow(step(requestInput, "local", []))])
        expect(parseWorkflow(bad, providers)).toBeNull();
});

it("knows which models send data away", () => {
    expect(leavesComputer("downloaded", "", "x")).toBe(false);
    expect(leavesComputer("local", "http://localhost:11434/v1", "qwen3-vl")).toBe(false);
    expect(leavesComputer("local", "http://localhost:11434/v1", "gpt-oss:120b-cloud")).toBe(true);
    expect(leavesComputer("local", "http://192.168.1.50:11434/v1", "qwen3-vl")).toBe(true);
    expect(leavesComputer("anthropic", "https://api.anthropic.com/v1", "claude")).toBe(true);
});
