import {type HubFile, type HubModel, type HubSort, hubSorts} from "../../shared/types.ts";
import type {Fetch} from "../agent/providers/types.ts";

/** Follows one step of a request without following redirects, which Electron's fetch can't do safely */
export type Probe = (url: string, headers: Record<string, string>) => Promise<{status: number, location: string | null}>;

export type RemoteFile = {
    path: string,
    size: number,
    /** Checksum of the content. Large files on Hugging Face always have one */
    sha256: string | null
};

/** Everything to download for one version of a model */
export type ModelVersion = HubFile & {
    repo: string,
    files: RemoteFile[],
    /** The separate file that lets the model read images */
    vision: RemoteFile | null
};

const repoPattern = /^[\w.-]+\/[\w.-]+$/;

export function isRepo(repo: string) {
    return repoPattern.test(repo) && !repo.split("/").some((part) => /^\.+$/.test(part));
}

/** Rejects paths that could end up outside the models folder */
export function isSafeModelPath(path: string) {
    return /^[^\\:*?"<>|\0]+\.gguf$/i.test(path) && path.split("/").every((part) => part !== "" && !/^\.+$/.test(part));
}

export class HubError extends Error {}

export class Hub {
    private readonly baseUrl: string;
    private readonly fetch: Fetch;
    private readonly probe: Probe;
    private readonly getToken: () => string;

    public constructor(baseUrl: string, fetch: Fetch, probe: Probe, getToken: () => string) {
        this.baseUrl = baseUrl;
        this.fetch = fetch;
        this.probe = probe;
        this.getToken = getToken;
    }

    /** Models in GGUF, the format llama.cpp runs, with the most downloaded first unless another order is asked for */
    public async search(query: string, onlyVision: boolean, sort: HubSort = "downloads"): Promise<HubModel[]> {
        const order = hubSorts.includes(sort) ? sort : "downloads";
        const parameters = new URLSearchParams({search: query.trim(), filter: "gguf", sort: order, direction: "-1", limit: "40"});
        if (onlyVision)
            parameters.set("pipeline_tag", "image-text-to-text");

        const models = await this.getJson(`/api/models?${parameters}`);
        return (Array.isArray(models) ? models : [])
            .filter((model) => typeof model?.id === "string" && isRepo(model.id))
            .map((model) => ({
                repo: model.id,
                downloads: Number(model.downloads) || 0,
                likes: Number(model.likes) || 0,
                canSee: Array.isArray(model.tags) && model.tags.includes("image-text-to-text")
            }));
    }

    public async versions(repo: string, memory: number): Promise<ModelVersion[]> {
        if (!isRepo(repo))
            throw new HubError("That isn't a Hugging Face model.");

        const entries = await this.getJson(`/api/models/${repo}/tree/main?recursive=true`);
        const files: RemoteFile[] = (Array.isArray(entries) ? entries : [])
            .filter((entry) => entry?.type === "file" && typeof entry.path === "string" && isSafeModelPath(entry.path))
            .map((entry) => ({
                path: entry.path,
                size: Number(entry.lfs?.size ?? entry.size) || 0,
                sha256: typeof entry.lfs?.oid === "string" && /^[0-9a-f]{64}$/.test(entry.lfs.oid) ? entry.lfs.oid : null
            }));
        return groupVersions(repo, files, memory);
    }

    /** Where a file's content is. The access token is only sent to Hugging Face, never to the storage server it points to */
    public async locate(repo: string, path: string): Promise<{url: string, headers: Record<string, string>}> {
        let url = `${this.baseUrl}/${repo}/resolve/main/${path.split("/").map(encodeURIComponent)
            .join("/")}`;

        for (let step = 0; step < 5; step++) {
            const headers = this.headers();
            const {status, location} = await this.probe(url, headers).catch(() => {
                throw new HubError("Couldn't reach Hugging Face. Check your connection.");
            });
            if (status === 200 || status === 206)
                return {url, headers};
            if (status < 300 || status >= 400 || location == null)
                throw new HubError(describeStatus(status));

            const next = new URL(location, url);
            const isHub = next.origin === new URL(this.baseUrl).origin;
            if (!isHub && next.protocol !== "https:" && !this.baseUrl.startsWith("http:"))
                throw new HubError("Hugging Face pointed to an address that isn't secure.");
            if (!isHub)
                return {url: next.href, headers: {}};

            url = next.href;
        }

        throw new HubError("Hugging Face redirected too many times.");
    }

    /** Checks a token by asking who it belongs to */
    public async checkToken(token: string) {
        await this.getJson("/api/whoami-v2", {authorization: `Bearer ${token}`});
    }

    private headers(): Record<string, string> {
        const token = this.getToken();
        return token === "" ? {} : {authorization: `Bearer ${token}`};
    }

    private async getJson(path: string, headers = this.headers()): Promise<any> {
        const request = (url: string) => (
            this.fetch(url, {headers, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(20_000)})
        );
        let response: Response;
        try {
            response = await request(this.baseUrl + path)
                .catch(async () => {
                    // Renamed models point to their new address, which has to be on Hugging Face too
                    const {location} = await this.probe(this.baseUrl + path, headers);
                    const next = location == null ? null : new URL(location, this.baseUrl);
                    if (next?.origin !== new URL(this.baseUrl).origin)
                        throw new Error("No usable redirect");

                    return await request(next.href);
                });
        } catch {
            throw new HubError("Couldn't reach Hugging Face. Check your connection.");
        }

        if (!response.ok)
            throw new HubError(describeStatus(response.status));

        return await response.json();
    }
}

function describeStatus(status: number) {
    if (status === 401 || status === 403)
        return "Hugging Face wants you to accept this model's terms first. Open its page, accept them, and add an access token under Models.";
    if (status === 404)
        return "Hugging Face doesn't have that model, or it's private.";
    if (status === 429)
        return "Hugging Face is limiting requests. Wait a few minutes.";

    return `Hugging Face returned an error (${status}).`;
}

/** Joins split files into versions, and pairs them with the file that reads images */
export function groupVersions(repo: string, files: RemoteFile[], memory: number): ModelVersion[] {
    const isVision = ({path}: RemoteFile) => /mmproj/i.test(path.split("/").at(-1)!);
    const visions = files.filter(isVision);
    // F16 keeps small text readable, and is small next to the model itself
    const vision = visions.find(({path}) => /f16/i.test(path) && !/bf16/i.test(path)) ?? visions[0] ?? null;

    const groups = new Map<string, RemoteFile[]>();
    for (const file of files.filter((item) => !isVision(item))) {
        const key = file.path.replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, "");
        groups.set(key, [...groups.get(key) ?? [], file]);
    }

    return [...groups]
        .flatMap(([key, parts]) => {
            const sorted = parts.toSorted((a, b) => a.path.localeCompare(b.path));
            const expected = Number(sorted[0]!.path.match(/-of-(\d{5})\.gguf$/i)?.[1] ?? 1);
            if (sorted.length !== expected)
                return [];

            const size = [...sorted, ...(vision == null ? [] : [vision])].reduce((total, file) => total + file.size, 0);
            return [{
                id: `${repo}/${sorted[0]!.path}`,
                repo,
                name: key.split("/").at(-1)!.replace(/\.gguf$/i, ""),
                size,
                canSee: vision != null,
                // Leaves room for the conversation, the system and the browser
                fits: size * 1.15 < memory * 0.7,
                files: sorted,
                vision
            }];
        })
        .toSorted((a, b) => a.size - b.size);
}
