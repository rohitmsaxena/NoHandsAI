import {type ChildProcess, spawn} from "node:child_process";
import fs from "node:fs";
import {createServer} from "node:net";
import os from "node:os";
import path from "node:path";
import {readJson, writeJson} from "../store.ts";
import {type AddOn, type Comparison, type Example, minExamplesToTrain, type TrainingInfo} from "../../shared/teach.ts";
import type {Fetch} from "../agent/providers/types.ts";

type Server = {addOn: string | null, baseModel: string, process: ChildProcess, url: string, exited: Promise<void>};
type Message = {role: "system" | "user" | "assistant", content: string};

const serverStartTimeout = 10 * 60_000;
const idleTimeout = 10 * 60_000;
const comparisons = 3;
/** Long enough for a few thousand examples on a laptop, short enough that a run that went wrong ends by itself */
const maxTrainingMinutes = 45;

/** One example in the form training tools read: what the model was told and asked, and the answer the user wanted */
export function toMessages(example: Pick<Example, "instructions" | "prompt" | "answer">): Message[] {
    return [
        ...(example.instructions.trim() === "" ? [] : [{role: "system" as const, content: example.instructions}]),
        {role: "user", content: example.prompt},
        {role: "assistant", content: example.answer}
    ];
}

/**
 * Splits the examples into those to learn from and those held back to check the result. Every seventh is held back, at least
 * two, so that a model that only learned its examples by heart is found out.
 */
export function splitExamples<Item>(examples: readonly Item[]) {
    const held = Math.max(2, Math.round(examples.length / 7));
    const every = examples.length / held;
    const heldBack = new Set(Array.from({length: held}, (_, index) => Math.floor((index + 0.5) * every)));
    return {
        train: examples.filter((_, index) => !heldBack.has(index)),
        heldBack: examples.filter((_, index) => heldBack.has(index))
    };
}

/** How long to train: about three passes over the examples. More than that and a small model starts repeating them everywhere */
export function trainingPlan(examples: number) {
    const iterations = Math.min(600, Math.max(24, examples * 3));
    return {iterations, every: Math.max(4, Math.round(iterations / 8))};
}

/** The checkpoint that did best on the held-back examples. Training on past that point only made it worse at them */
export function bestCheckpoint(progress: string) {
    let best: {iteration: number, loss: number, accuracy: number} | null = null;
    for (const line of progress.split("\n")) {
        try {
            const event = JSON.parse(line);
            if (event.event === "validation" && Number.isFinite(event.val_loss) && (best == null || event.val_loss < best.loss))
                best = {iteration: Number(event.iteration), loss: event.val_loss, accuracy: Number(event.val_token_accuracy) || 0};
        } catch {
            // A line that's still being written
        }
    }

    return best;
}

/**
 * Trains a small add-on (LoRA) for a model from the user's saved examples, and runs the model with it. It uses Apple's MLX
 * tools in a Python environment of its own, so it needs a Mac with Apple silicon. The model's own files are never changed.
 */
export class Trainer {
    private readonly folder: string;
    private readonly fetch: Fetch;
    private readonly guessModel: () => string;
    private readonly onChange: () => void;
    private readonly python: string | null;
    private addOns: AddOn[];
    private baseModel: string;
    private setup: TrainingInfo["setup"];
    private status: TrainingInfo["status"] = "idle";
    private progress = 0;
    private error: string | null = null;
    private job: ChildProcess | null = null;
    private abort: AbortController | null = null;
    private server: Server | null = null;
    private queue: Promise<unknown> = Promise.resolve();
    private idleTimer: NodeJS.Timeout | undefined;
    private isDisposed = false;

    public constructor(folder: string, fetch: Fetch, guessModel: () => string, onChange: () => void) {
        this.folder = folder;
        this.fetch = fetch;
        this.guessModel = guessModel;
        this.onChange = onChange;
        this.python = findPython();

        const saved = readJson(path.join(folder, "addons.json")) as any;
        this.baseModel = typeof saved?.baseModel === "string" ? saved.baseModel : "";
        this.addOns = (Array.isArray(saved?.addOns) ? saved.addOns : [])
            .filter((item: any) => typeof item?.id === "string" && typeof item?.baseModel === "string" && fs.existsSync(this.adapterFolder(item.id)))
            .map((item: any): AddOn => ({
                id: item.id, baseModel: item.baseModel, examples: Number(item.examples) || 0, trainedAt: Number(item.trainedAt) || 0,
                accuracy: Number(item.accuracy) || 0, comparisons: Array.isArray(item.comparisons) ? item.comparisons : [],
                enabled: item.enabled !== false
            }));
        this.setup = fs.existsSync(path.join(folder, "ready")) && fs.existsSync(this.venvPython) ? "ready" : "missing";
    }

    public get isSupported() {
        return (process.platform === "darwin" && process.arch === "arm64") || process.env["NOHANDS_TRAINING"] === "1";
    }

    public describe(): TrainingInfo {
        return {
            supported: this.isSupported, setup: this.setup, baseModel: this.baseModel || this.guessModel(), status: this.status,
            progress: this.progress, error: this.error, addOns: this.addOns
        };
    }

    /** The trained models that can be used right now, by the names they have among the models to pick from */
    public list() {
        return this.setup === "ready" ? this.addOns.filter((addOn) => addOn.enabled).map((addOn) => addOn.id) : [];
    }

    public setBaseModel(model: string) {
        this.baseModel = model.trim().slice(0, 200);
        this.save();
    }

    /** Makes a Python environment for the training tools and installs them. This downloads about a gigabyte */
    public async setUp() {
        if (this.setup === "installing" || !this.isSupported)
            return;
        if (this.python == null) {
            this.fail("Training needs Python 3.10 or later. Install it, for example with: brew install python");
            this.setup = "failed";
            return this.onChange();
        }

        this.setup = "installing";
        this.error = null;
        this.onChange();
        try {
            fs.mkdirSync(this.folder, {recursive: true});
            await this.run(this.python, ["-m", "venv", path.join(this.folder, "venv")]);
            // The installer that comes with Python can be too old to read newer packages, so it's brought up to date first
            await this.run(this.venvPython, ["-m", "pip", "install", "--quiet", "--upgrade", "pip"]);
            await this.run(this.venvPython, ["-m", "pip", "install", "--quiet", "mlx-vlm"]);
            fs.writeFileSync(path.join(this.folder, "ready"), "");
            this.setup = "ready";
        } catch (error) {
            console.error("Could not set up training", (error as Error).message);
            this.setup = "failed";
            this.error = this.isDisposed ? null : "The training tools couldn't be installed. Check your connection and try again.";
        }

        this.onChange();
    }

    /** Trains an add-on from the examples. The answer says right away whether it could start */
    public start(examples: readonly Example[]): string | null {
        const model = this.baseModel || this.guessModel();
        if (this.setup !== "ready")
            return "Set up training first.";
        if (this.status === "training" || this.status === "comparing")
            return "Training is already running.";
        if (examples.length < minExamplesToTrain)
            return `Save at least ${minExamplesToTrain} examples first. You have ${examples.length}.`;
        if (!/^[\w.-]+\/[\w.-]+$/.test(model))
            return "Enter the model to train as it's named on Hugging Face, such as mlx-community/Qwen3-VL-2B-Instruct-8bit.";

        this.status = "training";
        this.progress = 0;
        this.error = null;
        this.abort = new AbortController();
        this.onChange();
        void this.train(model, examples, this.abort.signal)
            .catch((error: Error) => {
                if (!this.abort?.signal.aborted) {
                    console.error("Training failed", error.message);
                    this.fail(/not found|404|Repository/i.test(error.message)
                        ? "That model wasn't found in the form MLX reads. Check its name on Hugging Face."
                        : "Training didn't finish. There may not be enough memory free for this model.");
                } else
                    this.status = "idle";
            })
            .finally(() => {
                this.job = null;
                this.abort = null;
                this.onChange();
            });
        return null;
    }

    public stop() {
        this.abort?.abort(new Error("Stopped"));
        this.job?.kill("SIGKILL");
    }

    public setEnabled(id: string, isEnabled: boolean) {
        this.addOns = this.addOns.map((addOn) => (addOn.id === id ? {...addOn, enabled: isEnabled} : addOn));
        if (!isEnabled && this.server?.addOn === id)
            this.stopServer();

        this.save();
    }

    public remove(id: string) {
        if (this.server?.addOn === id)
            this.stopServer();

        this.addOns = this.addOns.filter((addOn) => addOn.id !== id);
        fs.rmSync(this.adapterFolder(id), {recursive: true, force: true});
        this.save();
    }

    /** Runs a request with a trained model loaded, once earlier requests are done */
    public async use<Value>(
        id: string, signal: AbortSignal, request: (url: string, key: string, serverModel?: string) => Promise<Value>
    ): Promise<Value> {
        const addOn = this.addOns.find((other) => other.id === id && other.enabled);
        if (addOn == null)
            throw new Error("That trained model was removed or switched off.");

        return await this.withServer(addOn.id, addOn.baseModel, signal, (url) => request(url, "", addOn.baseModel));
    }

    public dispose() {
        this.isDisposed = true;
        this.stop();
        this.stopServer();
    }

    private get venvPython() {
        return path.join(this.folder, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    }

    private adapterFolder(id: string) {
        return path.join(this.folder, "addons", id.replace(/[^\w.-]+/g, "_"));
    }

    private async train(model: string, examples: readonly Example[], signal: AbortSignal) {
        const run = path.join(this.folder, "run");
        fs.rmSync(run, {recursive: true, force: true});
        fs.mkdirSync(path.join(run, "data"), {recursive: true});

        const {train, heldBack} = splitExamples(examples);
        const lines = (items: readonly Example[]) => `${items.map((item) => JSON.stringify({messages: toMessages(item)})).join("\n")}\n`;
        fs.writeFileSync(path.join(run, "data", "train.jsonl"), lines(train));
        fs.writeFileSync(path.join(run, "data", "valid.jsonl"), lines(heldBack));

        const {iterations, every} = trainingPlan(train.length);
        const progressFile = path.join(run, "progress.jsonl");
        const watcher = setInterval(() => {
            const events = fs.existsSync(progressFile) ? fs.readFileSync(progressFile, "utf8").trim()
                .split("\n") : [];
            const last = events.findLast((line) => line.includes("\"progress\""));
            try {
                // The last tenth of the bar is for comparing before and after
                this.progress = Math.min(0.9, Number(JSON.parse(last ?? "{}").progress ?? 0) * 0.9);
                this.onChange();
            } catch {
                // A line that's still being written
            }
        }, 500);

        try {
            await this.run(this.venvPython, [
                "-m", "mlx_vlm.train", "--model", model, "--data", path.join(run, "data"), "--train-type", "lora",
                "--iters", String(iterations), "--batch-size", "1", "--learning-rate", "5e-5",
                "--steps-per-report", String(every), "--steps-per-eval", String(every), "--steps-per-save", String(every),
                "--output-path", path.join(run, "adapter"), "--progress-file", progressFile, "--max-minutes", String(maxTrainingMinutes)
            ], signal);
        } finally {
            clearInterval(watcher);
        }

        const best = bestCheckpoint(fs.readFileSync(progressFile, "utf8"));
        const checkpoint = best == null ? null : path.join(run, "adapter", `${String(best.iteration).padStart(7, "0")}_adapters.safetensors`);
        const id = `${model.split("/").at(-1)}, taught ${new Date().toISOString()
            .slice(0, 16)
            .replace("T", " ")}`;
        const folder = this.adapterFolder(id);
        fs.mkdirSync(folder, {recursive: true});
        fs.copyFileSync(path.join(run, "adapter", "adapter_config.json"), path.join(folder, "adapter_config.json"));
        fs.copyFileSync(
            checkpoint != null && fs.existsSync(checkpoint) ? checkpoint : path.join(run, "adapter", "adapters.safetensors"),
            path.join(folder, "adapters.safetensors")
        );
        fs.rmSync(run, {recursive: true, force: true});

        this.status = "comparing";
        this.progress = 0.9;
        this.onChange();
        const addOn: AddOn = {
            id, baseModel: model, examples: train.length, trainedAt: Date.now(), accuracy: best?.accuracy ?? 0, comparisons: [],
            enabled: true
        };
        this.addOns = [...this.addOns, addOn];
        try {
            const asked = heldBack.slice(0, comparisons);
            const before = await this.answers(null, model, asked, signal);
            const after = await this.answers(id, model, asked, signal);
            addOn.comparisons = asked.map((example, index): Comparison => (
                {prompt: example.prompt, wanted: example.answer, before: before[index] ?? "", after: after[index] ?? ""}
            ));
        } catch (error) {
            // The add-on is made either way. Only the side-by-side answers are missing
            if (!signal.aborted)
                console.error("Could not compare before and after", (error as Error).message);
        }

        this.status = "idle";
        this.progress = 1;
        this.save();
    }

    /** What the model answers to held-back questions, with an add-on or without */
    private async answers(addOn: string | null, model: string, examples: readonly Example[], signal: AbortSignal) {
        return await this.withServer(addOn, model, signal, async (url) => {
            const replies: string[] = [];
            for (const example of examples) {
                const response = await this.fetch(`${url}/v1/chat/completions`, {
                    method: "POST",
                    headers: {"content-type": "application/json"},
                    body: JSON.stringify({model, messages: toMessages(example).slice(0, -1), "max_tokens": 300, temperature: 0, stream: false}),
                    signal
                });
                if (!response.ok)
                    throw new Error(`The model's server answered ${response.status}`);

                const body = await response.json() as any;
                replies.push(String(body?.choices?.[0]?.message?.content ?? "").trim());
            }

            return replies;
        });
    }

    private async withServer<Value>(addOn: string | null, model: string, signal: AbortSignal, request: (url: string) => Promise<Value>) {
        const previous = this.queue;
        let release = () => {};
        this.queue = new Promise<void>((resolve) => {
            release = resolve;
        });

        try {
            await previous.catch(() => undefined);
            signal.throwIfAborted();
            clearTimeout(this.idleTimer);
            if (this.server?.addOn !== addOn || this.server.baseModel !== model) {
                const exited = this.server?.exited;
                this.stopServer();
                await exited;
                await this.startServer(addOn, model, signal);
            }

            return await request(this.server!.url);
        } finally {
            this.idleTimer = setTimeout(() => this.stopServer(), idleTimeout);
            this.idleTimer.unref();
            release();
        }
    }

    private async startServer(addOn: string | null, model: string, signal: AbortSignal) {
        const port = await findFreePort();
        if (this.isDisposed)
            throw new Error("The app is closing.");

        // It listens on this computer only. MLX's server has no key, so the port is a random one
        const child = spawn(this.venvPython, [
            "-m", "mlx_vlm.server", "--model", model, "--host", "127.0.0.1", "--port", String(port),
            ...(addOn == null ? [] : ["--adapter-path", this.adapterFolder(addOn)])
        ], {stdio: ["ignore", "ignore", "pipe"]});
        let output = "";
        child.stderr.on("data", (data) => {
            output = (output + String(data)).slice(-3000);
        });
        const exited = new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            child.once("error", () => resolve());
        });
        const server: Server = {addOn, baseModel: model, process: child, url: `http://127.0.0.1:${port}`, exited};
        this.server = server;
        void exited.then(() => {
            if (this.server === server)
                this.server = null;
        });

        const deadline = Date.now() + serverStartTimeout;
        while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            if (signal.aborted || this.server !== server) {
                this.stopServer();
                if (!signal.aborted)
                    console.error("The trained model's server stopped", output);

                throw signal.aborted
                    ? signal.reason
                    : new Error("The trained model couldn't be loaded. There may not be enough memory free.");
            }

            // The server answers before it has the model in memory, and turns requests away until then
            const response = await this.fetch(`${server.url}/v1/models`, {signal: AbortSignal.timeout(2000)}).catch(() => null);
            const models = response?.ok ? await response.json().catch(() => null) as any : null;
            if (Array.isArray(models?.data) ? models.data.some((item: any) => item?.loaded !== false) : response?.ok === true)
                return;
        }

        this.stopServer();
        throw new Error("The trained model took too long to load.");
    }

    private stopServer() {
        clearTimeout(this.idleTimer);
        const server = this.server;
        this.server = null;
        server?.process.kill("SIGKILL");
    }

    /** Runs a program to its end. Rejects with the end of what it printed when it fails */
    private run(command: string, args: string[], signal?: AbortSignal) {
        return new Promise<void>((resolve, reject) => {
            if (this.isDisposed)
                return reject(new Error("The app is closing."));

            const child = spawn(command, args, {stdio: ["ignore", "ignore", "pipe"]});
            this.job = child;
            let output = "";
            child.stderr.on("data", (data) => {
                output = (output + String(data)).slice(-3000);
            });
            signal?.addEventListener("abort", () => child.kill("SIGKILL"), {once: true});
            child.once("error", reject);
            child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(output || `It ended with code ${code}`))));
        });
    }

    private fail(message: string) {
        this.status = "failed";
        this.error = message;
    }

    private save() {
        writeJson(path.join(this.folder, "addons.json"), {baseModel: this.baseModel, addOns: this.addOns});
        this.onChange();
    }
}

/** A Python that's new enough for MLX. Tests name their own */
function findPython() {
    if (process.env["NOHANDS_PYTHON"] != null)
        return process.env["NOHANDS_PYTHON"];

    const folders = [...(process.env.PATH ?? "").split(path.delimiter), "/opt/homebrew/bin", "/usr/local/bin", path.join(os.homedir(), ".local/bin")];
    for (const name of ["python3.13", "python3.12", "python3.11", "python3.14", "python3.10", "python3"]) {
        for (const folder of folders) {
            const file = path.join(folder, name);
            try {
                if (path.isAbsolute(folder) && fs.statSync(file).isFile()) {
                    fs.accessSync(file, fs.constants.X_OK);
                    return file;
                }
            } catch {
                // Not there
            }
        }
    }

    return null;
}

async function findFreePort() {
    return await new Promise<number>((resolve, reject) => {
        const probe = createServer();
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            probe.close(() => resolve(typeof address === "object" && address != null ? address.port : 0));
        });
    });
}
