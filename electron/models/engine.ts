import {type ChildProcess, spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import fs from "node:fs";
import {createServer} from "node:net";
import os from "node:os";
import path from "node:path";
import type {Fetch} from "../agent/providers/types.ts";

/** Where a model's files are, and how large they are together */
type ModelFiles = {model: string, vision: string | null, size?: number};
type Server = {
    id: string,
    process: ChildProcess | null,
    exited: Promise<void>,
    url: string,
    key: string,
    output: string,
    /** Memory set aside for it, in bytes */
    need: number,
    /** Requests that are using it or waiting for it */
    users: number,
    lastUsed: number,
    /** Settles when the model has loaded, or failed to */
    ready: Promise<void>,
    isReady: boolean,
    /** Requests to one model take turns, because it answers one at a time */
    queue: Promise<unknown>,
    idleTimer?: NodeJS.Timeout
};

const contextSize = 16_384;
const startTimeout = 5 * 60_000;
/** Models take gigabytes of memory, so an unused one is unloaded after a while */
const idleTimeout = 10 * 60_000;
/** A loaded model takes a little more memory than its files, for the conversation it holds */
const memoryPerByte = 1.15;
/** The share of the computer's memory that models may fill. The rest is for the system and the browser */
export const memoryShare = 0.7;

/**
 * Runs downloaded models with llama.cpp's server, one process for each. As many stay in memory as fit. When the next one
 * doesn't fit, the ones that have gone unused longest are unloaded first, and a model that's busy is waited for.
 */
export class LocalEngine {
    private readonly locate: (id: string) => ModelFiles | null;
    private readonly fetch: Fetch;
    private readonly onChange: () => void;
    private readonly memory: number;
    private readonly servers = new Map<string, Server>();
    /** Decisions about what to load and unload are made one at a time */
    private arranging: Promise<unknown> = Promise.resolve();
    /** Those waiting for a busy model to finish, so that it can make room */
    private waiting: Array<() => void> = [];
    private executable: string | null;
    private isDisposed = false;

    public constructor(
        locate: (id: string) => ModelFiles | null, fetch: Fetch, onChange: () => void, memory = os.totalmem() * memoryShare
    ) {
        this.locate = locate;
        this.fetch = fetch;
        this.onChange = onChange;
        this.memory = memory;
        this.executable = findExecutable();
    }

    public get isInstalled() {
        return this.executable != null;
    }

    /** The models that are loaded and ready to answer */
    public get loadedModels() {
        return [...this.servers.values()].filter((server) => server.isReady).map((server) => server.id);
    }

    /** Looks again, after the user installed llama.cpp */
    public check() {
        this.executable = findExecutable();
        this.onChange();
    }

    /** Runs a request with a model loaded. Requests to the same model take turns; different models answer at the same time */
    public async use<Value>(id: string, signal: AbortSignal, request: (url: string, key: string) => Promise<Value>): Promise<Value> {
        const server = await this.acquire(id, signal);
        const previous = server.queue;
        let release = () => {};
        server.queue = new Promise<void>((resolve) => {
            release = resolve;
        });

        try {
            try {
                await Promise.race([previous, rejectOnAbort(signal)]);
            } catch (error) {
                // Keeps the order for those behind, who still have to wait for the request in front
                void previous.finally(release);
                throw error;
            }

            try {
                await Promise.race([server.ready, rejectOnAbort(signal)]);
                return await request(server.url, server.key);
            } finally {
                release();
            }
        } finally {
            this.release(server);
        }
    }

    /** Unloads one model, or all of them */
    public stop(id?: string) {
        for (const server of [...this.servers.values()]) {
            if (id == null || server.id === id)
                this.remove(server);
        }
    }

    /** Stops for good, also when a model is about to start */
    public dispose() {
        this.isDisposed = true;
        this.stop();
    }

    /** Finds the model in memory or loads it, making room first when it's needed */
    private async acquire(id: string, signal: AbortSignal) {
        const loaded = this.servers.get(id);
        if (loaded != null)
            return this.hold(loaded);

        const previous = this.arranging;
        let done = () => {};
        this.arranging = new Promise<void>((resolve) => {
            done = resolve;
        });

        try {
            await Promise.race([previous, rejectOnAbort(signal)]);
        } catch (error) {
            void previous.finally(done);
            throw error;
        }

        try {
            for (;;) {
                signal.throwIfAborted();
                const existing = this.servers.get(id);
                if (existing != null)
                    return this.hold(existing);

                const need = this.needOf(id);
                const used = [...this.servers.values()].reduce((total, server) => total + server.need, 0);
                // A model that's larger than the limit by itself is still tried, with nothing else loaded
                if (used + need <= this.memory || this.servers.size === 0)
                    return this.hold(this.start(id, need));

                const idle = [...this.servers.values()]
                    .filter((server) => server.users === 0)
                    .toSorted((a, b) => a.lastUsed - b.lastUsed)[0];
                if (idle != null) {
                    // Waits for the old model's memory to be free before loading the next
                    this.remove(idle);
                    await idle.exited;
                } else
                    await Promise.race([new Promise<void>((resolve) => this.waiting.push(resolve)), rejectOnAbort(signal)]);
            }
        } finally {
            done();
        }
    }

    private hold(server: Server) {
        clearTimeout(server.idleTimer);
        server.users++;
        return server;
    }

    private release(server: Server) {
        server.users--;
        server.lastUsed = Date.now();
        if (server.users === 0 && this.servers.get(server.id) === server) {
            server.idleTimer = setTimeout(() => {
                if (server.users === 0)
                    this.remove(server);
            }, idleTimeout);
            server.idleTimer.unref();
        }

        this.wake();
    }

    private wake() {
        const waiting = this.waiting;
        this.waiting = [];
        for (const resume of waiting)
            resume();
    }

    private remove(server: Server) {
        clearTimeout(server.idleTimer);
        if (this.servers.get(server.id) !== server)
            return;

        this.servers.delete(server.id);
        server.process?.kill("SIGKILL");
        this.onChange();
        this.wake();
    }

    private needOf(id: string) {
        if (this.executable == null)
            throw new Error("Downloaded models need llama.cpp. See how to install it under Models.");

        const files = this.locate(id);
        if (files == null)
            throw new Error("That model isn't downloaded any more.");

        return (files.size ?? sizeOf(files.model) + (files.vision == null ? 0 : sizeOf(files.vision))) * memoryPerByte;
    }

    private start(id: string, need: number): Server {
        let exit = () => {};
        const server: Server = {
            id, need, process: null, url: "", key: randomBytes(24).toString("hex"), output: "", users: 0, lastUsed: Date.now(),
            exited: new Promise<void>((resolve) => {
                exit = resolve;
            }),
            ready: Promise.resolve(),
            isReady: false,
            queue: Promise.resolve()
        };
        server.ready = this.load(server, exit);
        // Whoever asked for it hears about a failure. Nobody else needs to
        server.ready.catch(() => undefined);
        this.servers.set(id, server);
        this.onChange();
        return server;
    }

    private async load(server: Server, exit: () => void) {
        try {
            const files = this.locate(server.id);
            const port = await findFreePort();
            if (this.isDisposed || this.servers.get(server.id) !== server || files == null || this.executable == null)
                throw new Error(this.isDisposed ? "The app is closing." : "The model was unloaded before it was ready.");

            // The key keeps websites and other programs from using the server
            const child = spawn(this.executable, [
                "--model", files.model,
                ...(files.vision == null ? [] : ["--mmproj", files.vision]),
                "--host", "127.0.0.1", "--port", String(port), "--ctx-size", String(contextSize), "--parallel", "1", "--jinja", "--no-webui",
                "--offline"
            ], {env: {...process.env, "LLAMA_API_KEY": server.key}, stdio: ["ignore", "ignore", "pipe"]});
            server.process = child;
            server.url = `http://127.0.0.1:${port}`;

            child.stderr.on("data", (data) => {
                server.output = (server.output + String(data)).slice(-4000);
            });
            const ended = () => {
                exit();
                this.remove(server);
            };
            child.once("exit", ended);
            child.once("error", (error) => {
                console.error("Could not start llama.cpp", error);
                ended();
            });

            const deadline = Date.now() + startTimeout;
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 200));
                if (this.servers.get(server.id) !== server) {
                    if (!this.isDisposed)
                        console.error("llama.cpp stopped while loading a model", server.output);

                    throw new Error("The model couldn't be loaded. It may need more memory, or a newer version of llama.cpp.");
                }

                const response = await this.fetch(`${server.url}/health`, {signal: AbortSignal.timeout(2000)}).catch(() => null);
                if (response?.ok) {
                    server.isReady = true;
                    this.onChange();
                    return;
                }
            }

            throw new Error("The model took too long to load. Try a smaller one.");
        } catch (error) {
            this.remove(server);
            // Nothing was started, so there's nothing to wait for
            if (server.process == null)
                exit();

            throw error;
        }
    }
}

function sizeOf(file: string) {
    try {
        return fs.statSync(file).size;
    } catch {
        return 0;
    }
}

function findExecutable() {
    const name = process.platform === "win32" ? "llama-server.exe" : "llama-server";
    // Apps opened from the Dock don't get the terminal's PATH, so the usual places are listed too.
    // Tests name the only folder to look in, so a llama.cpp installed on the computer doesn't get in their way
    const folders = process.env["NOHANDS_ENGINE_FOLDER"] != null
        ? [process.env["NOHANDS_ENGINE_FOLDER"]]
        : [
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
