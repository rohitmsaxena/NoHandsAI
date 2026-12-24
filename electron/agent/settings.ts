import {readJson, writeJson} from "../store.ts";
import {isPrivateHost} from "../browser/address.ts";
import {
    type ApprovalMode, type ConnectOptions, type ConnectResult, type CoordinateMode, type ProviderId, providerIds, type SettingsInfo
} from "../../shared/types.ts";
import {createAnthropicClient, listAnthropicModels} from "./providers/anthropic.ts";
import {createCompatibleClient, listCompatibleModels} from "./providers/compatible.ts";
import {createOpenAiClient, listOpenAiModels} from "./providers/openai.ts";
import type {Fetch, ModelClient} from "./providers/types.ts";

/** Encrypts with the system keychain. Null results mean it isn't available */
export type KeyVault = {
    encrypt(text: string): Promise<string | null>,
    decrypt(encrypted: string): Promise<string | null>
};

type Provider = {
    apiKey: string,
    encryptedKey: string | null,
    baseUrl: string,
    model: string,
    models: string[],
    coordinates: CoordinateMode,
    connected: boolean
};

const defaultUrls: Record<ProviderId, string> = {
    anthropic: "https://api.anthropic.com/v1",
    openai: "https://api.openai.com/v1",
    local: "http://localhost:11434/v1",
    remote: ""
};

const preferredModel: Partial<Record<ProviderId, RegExp>> = {
    anthropic: /sonnet/,
    openai: /^gpt-/,
    local: /vl|vision|llava|gemma|omni/i,
    remote: /vl|vision|llava|gemma|omni/i
};

const connectTimeout = 20_000;

export class AgentSettings {
    private readonly filePath: string;
    private readonly vault: KeyVault;
    private readonly fetch: Fetch;
    private readonly onChange: () => void;
    private readonly providers: Record<ProviderId, Provider>;
    private activeProvider: ProviderId | null = null;
    private approvalMode: ApprovalMode = "risky";

    public constructor(filePath: string, vault: KeyVault, fetch: Fetch, onChange: () => void) {
        this.filePath = filePath;
        this.vault = vault;
        this.fetch = fetch;
        this.onChange = onChange;
        this.providers = Object.fromEntries(providerIds.map((id) => [id, {
            apiKey: "", encryptedKey: null, baseUrl: defaultUrls[id], model: "", models: [], coordinates: "pixels", connected: false
        }])) as unknown as Record<ProviderId, Provider>;
    }

    public get approval() {
        return this.approvalMode;
    }

    public get coordinates(): CoordinateMode {
        return this.activeProvider == null ? "pixels" : this.providers[this.activeProvider].coordinates;
    }

    /** What the sidebar sees. Keys never leave the main process */
    public describe(): SettingsInfo {
        return {
            activeProvider: this.activeProvider,
            approval: this.approvalMode,
            providers: Object.fromEntries(providerIds.map((id) => {
                const {apiKey, encryptedKey, connected, baseUrl, model, models, coordinates} = this.providers[id];
                return [id, {
                    connected, baseUrl, model, models, coordinates, hasKey: apiKey !== "", keyIsSaved: apiKey === "" || encryptedKey != null
                }];
            })) as SettingsInfo["providers"]
        };
    }

    public async load() {
        const saved = readJson(this.filePath) as any;
        if (saved == null || typeof saved !== "object")
            return;

        for (const id of providerIds) {
            const from = saved.providers?.[id];
            const provider = this.providers[id];
            if (from == null || typeof from !== "object")
                continue;

            if (typeof from.encryptedKey === "string") {
                provider.apiKey = await this.vault.decrypt(from.encryptedKey) ?? "";
                provider.encryptedKey = provider.apiKey === "" ? null : from.encryptedKey;
            }

            if ((id === "local" || id === "remote") && typeof from.baseUrl === "string")
                provider.baseUrl = from.baseUrl;

            provider.model = typeof from.model === "string" ? from.model : "";
            provider.models = Array.isArray(from.models) ? from.models.filter((model: unknown) => typeof model === "string") : [];
            provider.coordinates = from.coordinates === "grid1000" ? "grid1000" : "pixels";
            provider.connected = from.connected === true && (provider.apiKey !== "" || (from.encryptedKey == null && from.hadKey !== true));
        }

        this.approvalMode = saved.approval === "every" ? "every" : "risky";
        if (providerIds.includes(saved.activeProvider) && this.providers[saved.activeProvider as ProviderId].connected)
            this.activeProvider = saved.activeProvider;

        this.onChange();
    }

    /** Checks the key and address by listing the models, and saves them only if that works */
    public async connect(id: ProviderId, {apiKey, baseUrl}: ConnectOptions): Promise<ConnectResult> {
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
                anthropic: listAnthropicModels, openai: listOpenAiModels, local: listCompatibleModels, remote: listCompatibleModels
            }[id];
            const models = await listModels(this.fetch, url, key, AbortSignal.timeout(connectTimeout));
            if (models.length === 0)
                return {ok: false, error: "Connected, but no models are available there. Add one and try again."};

            Object.assign(provider, {
                apiKey: key,
                encryptedKey: key === "" ? null : await this.vault.encrypt(key),
                baseUrl: url,
                models,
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

    public disconnect(id: ProviderId) {
        Object.assign(this.providers[id], {apiKey: "", encryptedKey: null, connected: false, models: [], model: ""} satisfies Partial<Provider>);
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

    public setApproval(mode: ApprovalMode) {
        this.approvalMode = mode;
        this.changed();
    }

    public createClient(): ModelClient | null {
        if (this.activeProvider == null)
            return null;

        const {apiKey, baseUrl, model} = this.providers[this.activeProvider];
        const create = {
            anthropic: createAnthropicClient, openai: createOpenAiClient, local: createCompatibleClient, remote: createCompatibleClient
        }[this.activeProvider];
        return create(this.fetch, baseUrl, apiKey, model);
    }

    private changed() {
        writeJson(this.filePath, {
            activeProvider: this.activeProvider,
            approval: this.approvalMode,
            providers: Object.fromEntries(providerIds.map((id) => {
                const {encryptedKey, baseUrl, model, models, coordinates, connected, apiKey} = this.providers[id];
                return [id, {encryptedKey, hadKey: apiKey !== "", baseUrl, model, models, coordinates, connected}];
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
