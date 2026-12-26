import {readJson, writeJson} from "../store.ts";
import {isPrivateHost} from "../browser/address.ts";
import {
    type ApprovalMode, type ConnectOptions, type ConnectResult, type CoordinateMode, type ProviderId, providerIds, type SettingsInfo
} from "../../shared/types.ts";
import {type Effort, type ModelOptions, usableOptions} from "../../shared/workflow.ts";
import {createAnthropicClient, listAnthropicEfforts, listAnthropicModels} from "./providers/anthropic.ts";
import {createCompatibleClient, listCompatibleModels} from "./providers/compatible.ts";
import {createOpenAiClient, listOpenAiModels} from "./providers/openai.ts";
import type {Fetch, ModelClient} from "./providers/types.ts";

/** Encrypts with the system keychain. Null results mean it isn't available */
export type KeyVault = {
    encrypt(text: string): Promise<string | null>,
    decrypt(encrypted: string): Promise<string | null>
};

/** Runs the models downloaded in the app */
export type LocalModels = {
    list(): string[],
    isReady(): boolean,
    /** Runs a request with the model loaded. The server may know the model by another name than the app does */
    use<Value>(
        model: string, signal: AbortSignal, request: (url: string, key: string, serverModel?: string) => Promise<Value>
    ): Promise<Value>
};

/** The providers whose models run inside the app, so they need no key or address */
const builtIn = ["downloaded", "trained"] as const;
type BuiltIn = (typeof builtIn)[number];
const isBuiltIn = (id: ProviderId): id is BuiltIn => (builtIn as readonly ProviderId[]).includes(id);
const noModels: LocalModels = {list: () => [], isReady: () => false, use: () => Promise.reject(new Error("There are no such models."))};

type Provider = {
    apiKey: string,
    encryptedKey: string | null,
    baseUrl: string,
    model: string,
    models: string[],
    efforts: Record<string, Effort[]>,
    coordinates: CoordinateMode,
    connected: boolean
};

const defaultUrls: Record<ProviderId, string> = {
    anthropic: "https://api.anthropic.com/v1",
    openai: "https://api.openai.com/v1",
    downloaded: "",
    trained: "",
    local: "http://localhost:11434/v1",
    remote: ""
};

const preferredModel: Partial<Record<ProviderId, RegExp>> = {
    anthropic: /sonnet/,
    openai: /^gpt-/,
    downloaded: /vl|vision|llava|gemma|omni/i,
    local: /vl|vision|llava|gemma|omni/i,
    remote: /vl|vision|llava|gemma|omni/i
};

const connectTimeout = 20_000;

export class AgentSettings {
    private readonly filePath: string;
    private readonly vault: KeyVault;
    private readonly fetch: Fetch;
    private readonly builtInModels: Record<BuiltIn, LocalModels>;
    private readonly onChange: () => void;
    private readonly providers: Record<ProviderId, Provider>;
    private activeProvider: ProviderId | null = null;
    private approvalMode: ApprovalMode = "risky";
    private mistakes = true;

    public constructor(
        filePath: string, vault: KeyVault, fetch: Fetch, localModels: LocalModels, onChange: () => void, trainedModels = noModels
    ) {
        this.filePath = filePath;
        this.vault = vault;
        this.fetch = fetch;
        this.builtInModels = {downloaded: localModels, trained: trainedModels};
        this.onChange = onChange;
        this.providers = Object.fromEntries(providerIds.map((id) => [id, {
            apiKey: "", encryptedKey: null, baseUrl: defaultUrls[id], model: "", models: [], efforts: {}, coordinates: "auto", connected: false
        }])) as unknown as Record<ProviderId, Provider>;
    }

    public get typingMistakes() {
        return this.mistakes;
    }

    public get approval() {
        return this.approvalMode;
    }

    public get coordinates(): CoordinateMode {
        return this.activeProvider == null ? "pixels" : this.coordinatesFor(this.activeProvider, this.providers[this.activeProvider].model);
    }

    /** Qwen3-VL and later point on a grid, including Qwen3.5 and up, which see without "VL" in the name. Most others use pixels */
    public coordinatesFor(id: ProviderId, model: string): CoordinateMode {
        const {coordinates} = this.providers[id];
        if (coordinates !== "auto")
            return coordinates;

        return /qwen-?([3-9](\.\d+)?-?vl|3\.[5-9]|[4-9])/i.test(model) ? "grid1000" : "pixels";
    }

    /** What the sidebar sees. Keys never leave the main process */
    public describe(): SettingsInfo {
        return {
            activeProvider: this.activeProvider,
            approval: this.approvalMode,
            typingMistakes: this.mistakes,
            providers: Object.fromEntries(providerIds.map((id) => {
                const {apiKey, encryptedKey, connected, baseUrl, model, models, efforts, coordinates} = this.providers[id];
                return [id, {
                    connected, baseUrl, model, models, efforts, coordinates, hasKey: apiKey !== "", keyIsSaved: apiKey === "" || encryptedKey != null
                }];
            })) as SettingsInfo["providers"]
        };
    }

    public async load() {
        const saved = readJson(this.filePath) as any;
        if (saved == null || typeof saved !== "object")
            return;

        this.syncDownloaded();
        for (const id of providerIds) {
            const from = saved.providers?.[id];
            const provider = this.providers[id];
            if (from == null || typeof from !== "object")
                continue;

            if (isBuiltIn(id)) {
                if (provider.models.includes(from.model))
                    provider.model = from.model;

                continue;
            }

            if (typeof from.encryptedKey === "string") {
                provider.apiKey = await this.vault.decrypt(from.encryptedKey) ?? "";
                provider.encryptedKey = provider.apiKey === "" ? null : from.encryptedKey;
            }

            if ((id === "local" || id === "remote") && typeof from.baseUrl === "string")
                provider.baseUrl = from.baseUrl;

            provider.model = typeof from.model === "string" ? from.model : "";
            provider.models = Array.isArray(from.models) ? from.models.filter((model: unknown) => typeof model === "string") : [];
            provider.efforts = from.efforts != null && typeof from.efforts === "object" ? from.efforts : {};
            provider.coordinates = ["pixels", "grid1000"].includes(from.coordinates) ? from.coordinates : "auto";
            provider.connected = from.connected === true && (provider.apiKey !== "" || (from.encryptedKey == null && from.hadKey !== true));
        }

        this.approvalMode = saved.approval === "every" ? "every" : "risky";
        this.mistakes = saved.typingMistakes !== false;
        if (providerIds.includes(saved.activeProvider) && this.providers[saved.activeProvider as ProviderId].connected)
            this.activeProvider = saved.activeProvider;

        this.onChange();
    }

    /** Checks the key and address by listing the models, and saves them only if that works */
    public async connect(id: ProviderId, {apiKey, baseUrl}: ConnectOptions): Promise<ConnectResult> {
        if (isBuiltIn(id))
            return {ok: false, error: id === "trained" ? "Train a model under Teach." : "Get models under Models."};

        const provider = this.providers[id];
        const isHosted = id === "anthropic" || id === "openai";

        try {
            const url = isHosted ? defaultUrls[id] : normalizeBaseUrl(baseUrl ?? provider.baseUrl);
            const typedKey = apiKey?.trim() ?? "";
            // A saved key is only reused for the server it was given for
            const isSameServer = provider.baseUrl !== "" && new URL(url).origin === new URL(provider.baseUrl).origin;
            const key = typedKey !== "" ? typedKey : (isSameServer ? provider.apiKey : "");

            if (isHosted && key === "")
                return {ok: false, error: "Enter an API key."};
            if (!/^[\x21-\x7e]*$/.test(key))
                return {ok: false, error: "That key has spaces or characters that keys don't use. Copy it again."};
            if (new URL(url).protocol === "http:" && !isPrivateHost(new URL(url).hostname))
                return {ok: false, error: "Use an https address. Over http, others could see your screenshots and key."};

            const listModels = {
                anthropic: listAnthropicModels, openai: listOpenAiModels, trained: listCompatibleModels, local: listCompatibleModels,
                remote: listCompatibleModels
            }[id];
            const models = await listModels(this.fetch, url, key, AbortSignal.timeout(connectTimeout));
            if (models.length === 0)
                return {ok: false, error: "Connected, but no models are available there. Add one and try again."};

            // Which settings each model takes. Without the answer, none are offered
            const efforts = id === "anthropic"
                ? await listAnthropicEfforts(this.fetch, url, key, AbortSignal.timeout(connectTimeout)).catch(() => ({}))
                : {};

            Object.assign(provider, {
                apiKey: key,
                encryptedKey: key === "" ? null : await this.vault.encrypt(key),
                baseUrl: url,
                models,
                efforts,
                model: models.includes(provider.model)
                    ? provider.model
                    : models.find((model) => preferredModel[id]?.test(model)) ?? models[0]!,
                connected: true
            } satisfies Partial<Provider>);
            this.activeProvider = id;
            this.changed();
            return {ok: true};
        } catch (error) {
            const isTimeout = error instanceof DOMException && error.name === "TimeoutError";
            return {ok: false, error: isTimeout ? "The server took too long to answer." : (error as Error).message};
        }
    }

    /** Follows what's downloaded and what was trained. These models need no connection, so they're ready once their engine is */
    public syncDownloaded() {
        for (const id of builtIn) {
            const provider = this.providers[id];
            const models = this.builtInModels[id].list();
            const connected = models.length > 0 && this.builtInModels[id].isReady();
            if (connected === provider.connected && models.join("\n") === provider.models.join("\n"))
                continue;

            Object.assign(provider, {
                models,
                connected,
                model: models.includes(provider.model)
                    ? provider.model
                    : models.find((model) => preferredModel.downloaded!.test(model)) ?? models[0] ?? ""
            } satisfies Partial<Provider>);

            if (connected)
                this.activeProvider ??= id;
            else if (this.activeProvider === id)
                this.activeProvider = providerIds.find((other) => this.providers[other].connected) ?? null;

            this.onChange();
        }
    }

    public disconnect(id: ProviderId) {
        if (isBuiltIn(id))
            return;

        Object.assign(this.providers[id], {
            apiKey: "", encryptedKey: null, connected: false, models: [], efforts: {}, model: ""
        } satisfies Partial<Provider>);
        if (this.activeProvider === id)
            this.activeProvider = providerIds.find((other) => this.providers[other].connected) ?? null;

        this.changed();
    }

    public selectProvider(id: ProviderId) {
        if (!this.providers[id].connected)
            return;

        this.activeProvider = id;
        this.changed();
    }

    public selectModel(id: ProviderId, model: string) {
        if (!this.providers[id].models.includes(model))
            return;

        this.providers[id].model = model;
        this.changed();
    }

    public setCoordinates(id: ProviderId, mode: CoordinateMode) {
        this.providers[id].coordinates = mode;
        this.changed();
    }

    public setTypingMistakes(isOn: boolean) {
        this.mistakes = isOn;
        this.changed();
    }

    public setApproval(mode: ApprovalMode) {
        this.approvalMode = mode;
        this.changed();
    }

    public createClient(): ModelClient | null {
        return this.activeProvider == null ? null : this.createClientFor(this.activeProvider, this.providers[this.activeProvider].model);
    }

    /** A client for a specific model, or null when it isn't connected. Settings the model doesn't take are left out */
    public createClientFor(id: ProviderId, model: string, options: ModelOptions = {}): ModelClient | null {
        const client = this.createPlainClient(id, model);
        const usable = usableOptions(options, id, model, this.describe());
        return client == null || Object.keys(usable).length === 0
            ? client
            : {reply: (request) => client.reply({...request, options: usable})};
    }

    private createPlainClient(id: ProviderId, model: string): ModelClient | null {
        const {apiKey, baseUrl, connected, models} = this.providers[id];
        if (!connected || !models.includes(model))
            return null;

        if (isBuiltIn(id))
            return {
                reply: (request) => this.builtInModels[id].use(model, request.signal, (url, key, serverModel) => (
                    createCompatibleClient(this.fetch, `${url}/v1`, key, serverModel ?? model).reply(request)
                ))
            };

        const create = {
            anthropic: createAnthropicClient, openai: createOpenAiClient, trained: createCompatibleClient, local: createCompatibleClient,
            remote: createCompatibleClient
        }[id];
        return create(this.fetch, baseUrl, apiKey, model);
    }

    private changed() {
        writeJson(this.filePath, {
            activeProvider: this.activeProvider,
            approval: this.approvalMode,
            typingMistakes: this.mistakes,
            providers: Object.fromEntries(providerIds.map((id) => {
                const {encryptedKey, baseUrl, model, models, efforts, coordinates, connected, apiKey} = this.providers[id];
                return [id, {encryptedKey, hadKey: apiKey !== "", baseUrl, model, models, efforts, coordinates, connected}];
            }))
        });
        this.onChange();
    }
}

/** Accepts "localhost:11434" or a full address, and adds the /v1 that these servers use */
export function normalizeBaseUrl(input: string) {
    const text = input.trim();
    const withScheme = /^https?:\/\//i.test(text)
        ? text
        : `${URL.canParse(`http://${text}`) && isPrivateHost(new URL(`http://${text}`).hostname) ? "http" : "https"}://${text}`;

    if (text === "" || !URL.canParse(withScheme))
        throw new Error("Enter the server's address, such as http://localhost:11434.");

    const url = new URL(withScheme);
    if (url.username !== "" || url.password !== "")
        throw new Error("Put the key in the key field, not in the address.");

    const path = url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|models)$/, "");
    return url.origin + (path === "" ? "/v1" : path);
}
