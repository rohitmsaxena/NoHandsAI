import {type FormEvent, useState} from "react";
import classNames from "classnames";
import {type CoordinateMode, type ProviderId, providerIds, type ProviderInfo, type SettingsInfo, type SidebarApi} from "../../shared/types.ts";
import type {Remote} from "../lib/ui.ts";

type Api = Remote<SidebarApi>;

type Description = {name: string, hint: string, needsUrl: boolean, key: "required" | "optional" | "none", keyPage?: string};

const descriptions: Record<ProviderId, Description> = {
    anthropic: {
        name: "Anthropic", hint: "Use an API key from the Claude Console. The key is checked before it's saved.", needsUrl: false, key: "required",
        keyPage: "https://platform.claude.com/settings/keys"
    },
    openai: {
        name: "OpenAI", hint: "Use an API key from the OpenAI platform. The key is checked before it's saved.", needsUrl: false, key: "required",
        keyPage: "https://platform.openai.com/api-keys"
    },
    downloaded: {name: "Downloaded models", hint: "Get models under Models. They run inside the app.", needsUrl: false, key: "none"},
    trained: {name: "Trained by you", hint: "Models you improved with your examples, under Teach.", needsUrl: false, key: "none"},
    local: {
        name: "On this computer", needsUrl: true, key: "none",
        hint: "Models from Ollama, LM Studio or llama.cpp's server. The agent needs one that can see images."
    },
    remote: {
        name: "Your own server", needsUrl: true, key: "optional",
        hint: "Any server with an OpenAI-style API, such as vLLM, Ollama or OpenRouter."
    }
};

export function Settings({settings, api, open, onConnected}: {
    settings: SettingsInfo, api: Api, open?: ProviderId, onConnected: () => void
}) {
    const [openId, setOpenId] = useState<ProviderId | null>(open ?? settings.activeProvider ?? "anthropic");

    return <div className="settings">
        <h2>Model</h2>
        {providerIds.map((id) => {
            const provider = settings.providers[id];
            const isActive = settings.activeProvider === id;

            return <section key={id} className={classNames("provider", openId === id && "open")}>
                <button className="providerHeader" aria-expanded={openId === id} onClick={() => setOpenId(openId === id ? null : id)}>
                    <span>{descriptions[id].name}</span>
                    {provider.connected && <small className={classNames(isActive && "active")}>{isActive ? "In use" : "Connected"}</small>}
                </button>
                {openId === id && <ProviderForm id={id} provider={provider} isActive={isActive} api={api} onConnected={onConnected} />}
            </section>;
        })}

        <h2>When to ask me</h2>
        <label className="choice">
            <input type="radio" name="approval" checked={settings.approval === "risky"} onChange={() => void api.setApproval("risky")} />
            <span>
                Before risky steps
                <small>Such as paying, sending or deleting. The model decides what counts, so keep an eye on it.</small>
            </span>
        </label>
        <label className="choice">
            <input type="radio" name="approval" checked={settings.approval === "every"} onChange={() => void api.setApproval("every")} />
            <span>Before every action<small>Each click, key press and new address waits for you.</small></span>
        </label>

        <h2>How it types</h2>
        <label className="choice">
            <input
                type="checkbox"
                checked={settings.typingMistakes}
                onChange={(event) => void api.setTypingMistakes(event.target.checked)}
            />
            <span>
                With the slips a person makes
                <small>
                    Now and then it hits a wrong key, swaps two letters or leaves one out, notices, and corrects it. The page ends up
                    with the exact text either way. Passwords and codes are always typed without slips.
                </small>
            </span>
        </label>
    </div>;
}

function ProviderForm({id, provider, isActive, api, onConnected}: {
    id: ProviderId, provider: ProviderInfo, isActive: boolean, api: Api, onConnected: () => void
}) {
    const {hint, needsUrl, key, keyPage} = descriptions[id];
    const [apiKey, setApiKey] = useState("");
    const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
    const [isConnecting, setIsConnecting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const connect = async (event: FormEvent) => {
        event.preventDefault();
        setIsConnecting(true);
        setError(null);

        try {
            const result = await api.connect(id, {apiKey, baseUrl});
            if (result.ok) {
                setApiKey("");
                onConnected();
            } else
                setError(result.error);
        } catch {
            setError("Something went wrong. Try again.");
        } finally {
            setIsConnecting(false);
        }
    };

    return <form className="providerForm" onSubmit={connect}>
        <p>
            {hint}
            {keyPage != null && <> <button type="button" className="linkButton" onClick={() => void api.openLink(keyPage)}>Get a key</button></>}
        </p>
        {needsUrl && <label>
            Address
            <input
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                spellCheck={false}
                placeholder="https://models.example.com/v1"
            />
        </label>}
        {key !== "none" && <label>
            {key === "optional" ? "API key (if it needs one)" : "API key"}
            <input
                type="password"
                value={apiKey}
                autoComplete="off"
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={provider.hasKey ? "Saved. Enter a new one to replace it" : ""}
            />
        </label>}
        {provider.connected && <label>
            Positions the model gives
            <select value={provider.coordinates} onChange={(event) => void api.setCoordinates(id, event.target.value as CoordinateMode)}>
                <option value="auto">Automatic</option>
                <option value="pixels">Pixels</option>
                <option value="grid1000">0 to 1000 grid</option>
            </select>
        </label>}
        {error != null && <p className="formError" role="alert">{error}</p>}
        {provider.hasKey && !provider.keyIsSaved && <p className="formNote">
            This computer has no secure storage, so the key is forgotten when you quit.
        </p>}
        <div className="formButtons">
            {id !== "downloaded" && id !== "trained" && <button className="primary" disabled={isConnecting}>
                {isConnecting ? "Connecting…" : provider.connected ? "Reconnect" : "Connect"}
            </button>}
            {provider.connected && !isActive && <button type="button" className="secondary" onClick={() => void api.selectProvider(id)}>Use this</button>}
            {provider.connected && id !== "downloaded" && id !== "trained" && <button type="button" className="secondary" onClick={() => void api.disconnect(id)}>Disconnect</button>}
        </div>
    </form>;
}
