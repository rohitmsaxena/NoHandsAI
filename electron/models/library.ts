import {createHash} from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {readJson, writeJson} from "../store.ts";
import {type Hub, HubError, isRepo, isSafeModelPath, type ModelVersion, type RemoteFile} from "./hub.ts";
import type {KeyVault} from "../agent/settings.ts";
import type {Fetch} from "../agent/providers/types.ts";
import type {Download, HubFile, HubModel, HubSort, InstalledModel, Result, StarredModel} from "../../shared/types.ts";

type Installed = InstalledModel & {
    /** Paths inside the models folder. The first is the one to load */
    files: string[],
    vision: string | null
};

const spareDiskSpace = 2e9;
const maxStars = 200;
const repoOf = (id: string) => id.split("/").slice(0, 2)
    .join("/");

/** Finds models on Hugging Face, downloads them, and keeps track of what's on disk */
export class ModelLibrary {
    private readonly folder: string;
    private readonly fetch: Fetch;
    private readonly vault: KeyVault;
    private readonly onChange: () => void;
    private readonly hub: Hub;
    private readonly listPath: string;
    private readonly versions = new Map<string, ModelVersion>();
    private readonly running = new Map<string, AbortController>();
    private downloads: Download[] = [];
    private items: Installed[] = [];
    private stars: StarredModel[] = [];
    private token = "";
    private lastUpdate = 0;
    /** Downloads run one after another. Versions of a model can share a file, which two downloads would damage */
    private queue: Promise<void> = Promise.resolve();

    public constructor(
        folder: string, fetch: Fetch, vault: KeyVault, onChange: () => void, createHub: (getToken: () => string) => Hub
    ) {
        this.folder = folder;
        this.fetch = fetch;
        this.vault = vault;
        this.onChange = onChange;
        this.listPath = path.join(folder, "models.json");
        this.hub = createHub(() => this.token);
    }

    public get installed(): readonly InstalledModel[] {
        return this.items.map(({id, size, canSee}) => ({id, size, canSee}));
    }

    public describe() {
        return {installed: [...this.installed], starred: this.stars, downloads: this.downloads, hasToken: this.token !== ""};
    }

    public async load() {
        const saved = readJson(this.listPath) as any;
        if (typeof saved?.encryptedToken === "string")
            this.token = await this.vault.decrypt(saved.encryptedToken) ?? "";

        for (const item of Array.isArray(saved?.models) ? saved.models : []) {
            const files = [...(Array.isArray(item?.files) ? item.files : []), ...(item?.vision == null ? [] : [item.vision])];
            const isValid = typeof item?.id === "string" && item.files?.length > 0 &&
                files.every((file) => typeof file === "string" && isSafeModelPath(file));
            // Someone may have deleted the files to free up space
            if (isValid && (await Promise.all(files.map((file) => this.exists(file)))).every(Boolean))
                this.items.push({
                    id: item.id, size: Number(item.size) || 0, canSee: item.vision != null, files: item.files, vision: item.vision ?? null
                });
        }

        this.stars = (Array.isArray(saved?.stars) ? saved.stars : [])
            .filter((star: any) => typeof star?.repo === "string" && isRepo(star.repo))
            .slice(0, maxStars)
            .map((star: any): StarredModel => ({
                repo: star.repo,
                canSee: star.canSee === true,
                versions: (Array.isArray(star.versions) ? star.versions : [])
                    .filter((version: any) => typeof version?.id === "string" && repoOf(version.id) === star.repo)
                    .map((version: any) => ({id: version.id, size: Number(version.size) || 0}))
            }));
        // Models from before there were stars are kept at hand too
        for (const item of this.items)
            this.remember(item.id, item.size, item.canSee);

        this.onChange();
    }

    public async search(query: string, onlyVision: boolean, sort?: HubSort): Promise<Result<HubModel[]>> {
        return await toResult(() => this.hub.search(query, onlyVision, sort));
    }

    /** Stars a model, or takes the star off. Downloaded files stay either way */
    public async star(repo: string, canSee: boolean, isStarred: boolean) {
        if (!isRepo(repo))
            return;

        if (!isStarred)
            this.stars = this.stars.filter((star) => star.repo !== repo);
        else if (!this.stars.some((star) => star.repo === repo) && this.stars.length < maxStars)
            this.stars = [{repo, canSee, versions: []}, ...this.stars];

        await this.save();
        this.onChange();
    }

    public async listFiles(repo: string): Promise<Result<HubFile[]>> {
        return await toResult(async () => {
            const versions = await this.hub.versions(repo, os.totalmem());
            if (versions.length === 0)
                throw new HubError("This has no files that the app can run.");

            for (const version of versions)
                this.versions.set(version.id, version);

            return versions.map(({id, name, size, canSee, fits}) => ({id, name, size, canSee, fits}));
        });
    }

    /** Continues where an earlier attempt stopped */
    public async download(id: string) {
        if (this.running.has(id) || this.items.some((item) => item.id === id))
            return;

        const abort = new AbortController();
        this.running.set(id, abort);
        this.update(id, {id, received: 0, total: this.versions.get(id)?.size ?? 0, status: "waiting"});
        const previous = this.queue;
        let release = () => {};
        this.queue = new Promise((resolve) => {
            release = resolve;
        });

        try {
            await previous;
            abort.signal.throwIfAborted();
            const version = await this.findVersion(id);
            const files = [...version.files, ...(version.vision == null ? [] : [version.vision])];
            await this.checkSpace(version, files);

            let finished = 0;
            for (const file of files) {
                await this.downloadFile(version.repo, file, abort.signal, (received, status) => {
                    this.update(id, {id, received: finished + received, total: version.size, status}, status === "downloading");
                });
                finished += file.size;
            }

            const local = (file: RemoteFile) => `${version.repo}/${file.path}`;
            this.items = [...this.items, {
                id, size: version.size, canSee: version.canSee, files: version.files.map(local),
                vision: version.vision == null ? null : local(version.vision)
            }];
            // A downloaded model is starred, so it stays listed and can be fetched again after its files are deleted
            this.remember(id, version.size, version.canSee);
            await this.save();
            this.downloads = this.downloads.filter((download) => download.id !== id);
        } catch (error) {
            // A cancelled download was already taken off the list, and may even have been started again
            if (!abort.signal.aborted) {
                console.error("A download failed", (error as Error).message);
                const current = this.downloads.find((download) => download.id === id)!;
                this.update(id, {...current, status: "failed", error: describeError(error)});
            }
        } finally {
            if (this.running.get(id) === abort)
                this.running.delete(id);

            release();
            this.onChange();
        }
    }

    /** Stops a download, or clears one that failed. What has arrived stays, so it can continue later */
    public cancel(id: string) {
        this.running.get(id)?.abort();
        this.running.delete(id);
        this.downloads = this.downloads.filter((download) => download.id !== id);
        this.onChange();
    }

    public stopAll() {
        for (const abort of this.running.values())
            abort.abort();
    }

    public async remove(id: string) {
        const item = this.items.find((other) => other.id === id);
        if (item == null)
            return;

        this.items = this.items.filter((other) => other !== item);
        await this.save();

        // Versions of the same model share the file that reads images
        const stillUsed = new Set(this.items.flatMap((other) => [...other.files, other.vision]));
        const repo = repoOf(id);
        if ([...this.running.keys()].some((other) => other.startsWith(`${repo}/`)))
            stillUsed.add(item.vision);

        for (const file of [...item.files, ...(item.vision == null ? [] : [item.vision])]) {
            if (!stillUsed.has(file))
                await fs.rm(this.resolve(file), {force: true}).catch((error) => console.error("Could not delete a model file", error));
        }

        this.onChange();
    }

    /** Full paths of an installed model's files */
    public locate(id: string) {
        const item = this.items.find((other) => other.id === id);
        return item == null
            ? null
            : {model: this.resolve(item.files[0]!), vision: item.vision == null ? null : this.resolve(item.vision), size: item.size};
    }

    public async setToken(token: string): Promise<Result<null>> {
        const text = token.trim();
        return await toResult(async () => {
            if (text !== "") {
                if (!/^[\x21-\x7e]+$/.test(text))
                    throw new HubError("That token has characters that tokens don't use. Copy it again.");

                await this.hub.checkToken(text).catch((error: Error) => {
                    throw new HubError(/terms/.test(error.message) ? "Hugging Face didn't accept that token." : error.message);
                });
            }

            this.token = text;
            await this.save();
            this.onChange();
            return null;
        });
    }

    private async findVersion(id: string) {
        const known = this.versions.get(id);
        if (known != null)
            return known;

        const repo = repoOf(id);
        const version = isRepo(repo) ? (await this.hub.versions(repo, os.totalmem())).find((item) => item.id === id) : undefined;
        if (version == null)
            throw new HubError("That model isn't on Hugging Face any more.");

        return version;
    }

    private async checkSpace(version: ModelVersion, files: RemoteFile[]) {
        await fs.mkdir(this.folder, {recursive: true});
        const {bavail, bsize} = await fs.statfs(this.folder);
        const existing = await Promise.all(files.map(async (file) => {
            const target = this.resolve(`${version.repo}/${file.path}`);
            return await sizeOf(target) || await sizeOf(`${target}.part`);
        }));
        const needed = version.size - existing.reduce((total, size) => total + size, 0);
        if (needed + spareDiskSpace > bavail * bsize)
            throw new HubError(`There isn't enough disk space. This needs ${Math.ceil(needed / 1e9)} GB plus some room to spare.`);
    }

    private async downloadFile(
        repo: string, file: RemoteFile, signal: AbortSignal, onProgress: (received: number, status: "downloading" | "checking") => void
    ) {
        const target = this.resolve(`${repo}/${file.path}`);
        if (await sizeOf(target) === file.size && file.size > 0)
            return;

        const partial = `${target}.part`;
        await fs.mkdir(path.dirname(target), {recursive: true});
        let received = await sizeOf(partial);
        if (received > file.size)
            received = 0;

        if (received < file.size) {
            const {url, headers} = await this.hub.locate(repo, file.path);
            const response = await this.fetch(url, {
                headers: {...headers, ...(received > 0 ? {range: `bytes=${received}-`} : {})}, redirect: "error", credentials: "omit", signal
            });
            if (!response.ok || response.body == null)
                throw new HubError(`The download server returned an error (${response.status}).`);

            // A server that ignores the range starts over from the beginning
            if (received > 0 && response.status !== 206)
                received = 0;

            const output = await fs.open(partial, received > 0 ? "a" : "w");
            try {
                for await (const chunk of response.body) {
                    signal.throwIfAborted();
                    received += chunk.byteLength;
                    if (received > file.size)
                        throw new HubError("The file is larger than Hugging Face said it would be.");

                    await output.writeFile(chunk);
                    onProgress(received, "downloading");
                }
            } finally {
                await output.close();
            }
        }

        if (received !== file.size)
            throw new HubError("The connection dropped. Try again to continue where it stopped.");

        onProgress(received, "checking");
        if (file.sha256 != null && await sha256Of(partial, signal) !== file.sha256) {
            await fs.rm(partial, {force: true});
            throw new HubError("The file arrived damaged, so it was deleted. Try again.");
        }

        await fs.rename(partial, target);
    }

    /** Notes that a version was downloaded, starring its model if it wasn't */
    private remember(id: string, size: number, canSee: boolean) {
        const repo = repoOf(id);
        const star = this.stars.find((other) => other.repo === repo) ?? {repo, canSee, versions: []};
        const updated: StarredModel = {
            ...star, canSee: star.canSee || canSee, versions: [...star.versions.filter((version) => version.id !== id), {id, size}]
        };
        this.stars = this.stars.includes(star)
            ? this.stars.map((other) => (other === star ? updated : other))
            : [updated, ...this.stars].slice(0, maxStars);
    }

    private update(id: string, download: Download, isFrequent = false) {
        const exists = this.downloads.some((item) => item.id === id);
        this.downloads = exists ? this.downloads.map((item) => (item.id === id ? download : item)) : [...this.downloads, download];

        // Chunks arrive hundreds of times a second
        if (isFrequent && Date.now() - this.lastUpdate < 250)
            return;

        this.lastUpdate = Date.now();
        this.onChange();
    }

    private resolve(file: string) {
        const full = path.resolve(this.folder, file);
        if (!full.startsWith(path.resolve(this.folder) + path.sep))
            throw new Error("That file is outside the models folder");

        return full;
    }

    private async exists(file: string) {
        return await sizeOf(this.resolve(file)) > 0;
    }

    private async save() {
        writeJson(this.listPath, {
            encryptedToken: this.token === "" ? null : await this.vault.encrypt(this.token),
            models: this.items,
            stars: this.stars
        });
    }
}

async function sizeOf(file: string) {
    return await fs.stat(file).then(({size}) => size, () => 0);
}

async function sha256Of(file: string, signal: AbortSignal) {
    const hash = createHash("sha256");
    const input = await fs.open(file);
    for await (const chunk of input.createReadStream({highWaterMark: 1 << 20, signal}))
        hash.update(chunk as Buffer);

    return hash.digest("hex");
}

function describeError(error: unknown) {
    if (error instanceof HubError)
        return error.message;

    return (error as NodeJS.ErrnoException).code === "ENOSPC" ? "The disk is full." : "The connection dropped. Try again to continue where it stopped.";
}

async function toResult<Value>(action: () => Promise<Value>): Promise<Result<Value>> {
    try {
        return {ok: true, value: await action()};
    } catch (error) {
        return {ok: false, error: error instanceof HubError ? error.message : "Something went wrong. Try again."};
    }
}
