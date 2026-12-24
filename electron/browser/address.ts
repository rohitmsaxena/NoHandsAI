export const homeUrl = "https://www.google.com/";
const searchUrl = "https://www.google.com/search?q=";

export type ParsedAddress = {
    url: string,
    /** The scheme was guessed, so plain http may be tried if https can't connect */
    guessedHttps: boolean
};

/** Only these may be opened in a tab. Notably not file:, javascript: or data: */
export function isWebUrl(url: string) {
    if (url === "about:blank")
        return true;

    try {
        return ["http:", "https:"].includes(new URL(url).protocol);
    } catch {
        return false;
    }
}

/** True for this computer and the local network, where plain http is normal */
export function isPrivateHost(hostname: string) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");

    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1")
        return true;

    if (host.includes(":"))
        return /^f[cd][0-9a-f]{2}:|^fe80:/.test(host);

    const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
    if (ip == null)
        return !host.includes(".");

    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) ||
        (a === 100 && b >= 64 && b <= 127);
}

/** Turns what was typed in the address bar into a web address or a search */
export function parseAddress(input: string): ParsedAddress | null {
    const text = input.trim();
    if (text === "")
        return null;

    if (text === "about:blank" || /^https?:\/\//i.test(text)) {
        const url = URL.canParse(text) ? new URL(text).href : searchUrl + encodeURIComponent(text);
        return {url, guessedHttps: false};
    }

    const host = text.split(/[/?#]/, 1)[0]!;
    const looksLikeHost = !/\s/.test(text) && (
        /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?$/i.test(host) ||
        /^[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)*\.(\p{L}{2,}|xn--[a-z0-9-]+)\.?(:\d+)?$/iu.test(host) ||
        /^[a-z][a-z0-9-]*:\d{2,5}$/i.test(host)
    );

    if (looksLikeHost && URL.canParse(`https://${text}`)) {
        const isPrivate = isPrivateHost(new URL(`https://${text}`).hostname);
        return {url: new URL(`${isPrivate ? "http" : "https"}://${text}`).href, guessedHttps: !isPrivate};
    }

    return {url: searchUrl + encodeURIComponent(text), guessedHttps: false};
}
