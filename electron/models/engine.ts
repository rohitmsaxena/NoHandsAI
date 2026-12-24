import {type ChildProcess, spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import fs from "node:fs";
import {createServer} from "node:net";
import os from "node:os";
import path from "node:path";
import {sleep} from "../agent/human.ts";
import type {Fetch} from "../agent/providers/types.ts";

type ModelFiles = {model: string, vision: string | null};
type Server = {id: string, process: ChildProcess, exited: Promise<void>, url: string, key: string, output: string};

const contextSize = 16_384;
const startTimeout = 5 * 60_000;
/** Models take gigabytes of memory, so an unused one is unloaded after a while */
const idleTimeout = 10 * 60_000;

/** Runs downloaded models with llama.cpp's server. Only one is in memory at a time, and requests wait their turn */
export class LocalEngine {
    private readonly locate: (id: string) => ModelFiles | null;
    private readonly fetch: Fetch;
    private readonly onChange: () => void;
    private server: Server | null = null;
    private queue: Promise<unknown> = Promise.resolve();
    private idleTimer: NodeJS.Timeout | undefined;
    private executable: string | null;
    private isDisposed = false;

    public constructor(locate: (id: string) => ModelFiles | null, fetch: Fetch, onChange: () => void) {
        this.locate = locate;
        this.fetch = fetch;
        this.onChange = onChange;
        this.executable = findExecutable();
    }

    public get isInstalled() {
        return this.executable != null;
    }

    public get loadedModel() {
        return this.server?.id ?? null;
    }

    /** Looks again, after the user installed llama.cpp */
    public check() {
        this.executable = findExecutable();
        this.onChange();
    }

    /** Runs a request with a model loaded, once earlier requests are done */
    public async use<Value>(id: string, signal: AbortSignal, request: (url: string, key: string) => Promise<Value>): Promise<Value> {
        const previous = this.queue;
        let release = () => {};
        this.queue = new Promise<void>((resolve) => {
            release = resolve;
        });

        try {
            await Promise.race([previous, rejectOnAbort(signal)]);
        } catch (error) {
            // Keeps the order for those behind, who still have to wait for the request in front
            void previous.finally(release);
            throw error;
        }

        clearTimeout(this.idleTimer);
        try {
            if (this.server?.id !== id) {
                // Waits for the old model's memory to be free before loading the next
                const exited = this.server?.exited;
                this.stop();
                await exited;
                await this.start(id, signal);
            }

            return await request(this.server!.url, this.server!.key);
        } finally {
            this.idleTimer = setTimeout(() => this.stop(), idleTimeout);
            this.idleTimer.unref();
            release();
        }
    }

    public stop() {
        clearTimeout(this.idleTimer);
        const server = this.server;
        this.server = null;
        if (server != null) {
            server.process.kill("SIGKILL");
            this.onChange();
        }
    }

    /** Stops for good, also when a model is about to start */
    public dispose() {
        this.isDisposed = true;
        this.stop();
    }

    private async start(id: string, signal: AbortSignal) {
        if (this.executable == null)
            throw new Error("Downloaded models need llama.cpp. See how to install it under Models.");

        const files = this.locate(id);
        if (files == null)
            throw new Error("That model isn't downloaded any more.");

        const port = await findFreePort();
        signal.throwIfAborted();
        if (this.isDisposed)
            throw new Error("The app is closing.");

        // Keeps websites and other programs from using the server
        const key = randomBytes(24).toString("hex");
        const child = spawn(this.executable, [
            "--model", files.model,
            ...(files.vision == null ? [] : ["--mmproj", files.vision]),
            "--host", "127.0.0.1", "--port", String(port), "--ctx-size", String(contextSize), "--parallel", "1", "--jinja", "--no-webui", "--offline"
        ], {env: {...process.env, "LLAMA_API_KEY": key}, stdio: ["ignore", "ignore", "pipe"]});
        const exited = new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            child.once("error", () => resolve());
        });
        const server: Server = {id, process: child, exited, url: `http://127.0.0.1:${port}`, key, output: ""};
        this.server = server;
        this.onChange();

        child.stderr.on("data", (data) => {
            server.output = (server.output + String(data)).slice(-4000);
        });
        const ended = () => {
            if (this.server === server) {
                this.server = null;
                this.onChange();
            }
        };
        child.on("exit", ended);
        child.on("error", (error) => {
            console.error("Could not start llama.cpp", error);
            ended();
        });

        const deadline = Date.now() + startTimeout;
        try {
            while (Date.now() < deadline) {
                await sleep(200, signal);
                if (this.server !== server) {
                    console.error("llama.cpp stopped while loading a model", server.output);
                    throw new Error("The model couldn't be loaded. It may need more memory, or a newer version of llama.cpp.");
                }

                const response = await this.fetch(`${server.url}/health`, {signal: AbortSignal.timeout(2000)}).catch(() => null);
                if (response?.ok)
                    return;
            }

            throw new Error("The model took too long to load. Try a smaller one.");
        } catch (error) {
            this.stop();
            throw error;
        }
    }
}

function findExecutable() {
    const name = process.platform === "win32" ? "llama-server.exe" : "llama-server";
    // Apps opened from the Dock don't get the terminal's PATH, so the usual places are listed too
    const folders = [
        ...(process.env.PATH ?? "").split(path.delimiter), "/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin",
        path.join(os.homedir(), ".local/bin")
    ];

    return folders
        .filter((folder) => path.isAbsolute(folder))
        .map((folder) => path.join(folder, name))
        .find((file) => {
            try {
                fs.accessSync(file, fs.constants.X_OK);
                return fs.statSync(file).isFile();
            } catch {
                return false;
            }
        }) ?? null;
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

function rejectOnAbort(signal: AbortSignal) {
    return new Promise<never>((_resolve, reject) => {
        if (signal.aborted)
            reject(signal.reason);

        signal.addEventListener("abort", () => reject(signal.reason), {once: true});
    });
}
