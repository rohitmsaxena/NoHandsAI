import {sleep} from "../human.ts";
import {type Fetch, ProviderError} from "./types.ts";

const attempts = 4;

/** Sends a request and reads JSON, retrying when the provider is busy. Redirects are refused, since they could carry the key elsewhere */
export async function requestJson(
    fetch: Fetch, url: string, {headers, body, signal}: {headers: Record<string, string>, body?: unknown, signal: AbortSignal},
    retryDelay = 1500
): Promise<any> {
    for (let attempt = 1; ; attempt++) {
        let response: Response;

        try {
            response = await fetch(url, {
                method: body == null ? "GET" : "POST",
                headers: {accept: "application/json", ...(body == null ? {} : {"content-type": "application/json"}), ...headers},
                body: body == null ? undefined : JSON.stringify(body),
                redirect: "error",
                credentials: "omit",
                signal
            });
        } catch (error) {
            if (signal.aborted)
                throw signal.reason;

            throw new ProviderError(`Couldn't reach ${new URL(url).host}. Check that it's running and that the address is right.`, null);
        }

        if (response.ok) {
            try {
                return await response.json();
            } catch {
                throw new ProviderError(`${new URL(url).host} sent a reply that isn't JSON. Check the address.`, response.status);
            }
        }

        const isBusy = response.status === 429 || response.status >= 500;
        if (isBusy && attempt < attempts) {
            const requested = Number(response.headers.get("retry-after")) * 1000;
            await sleep(Math.min(requested > 0 ? requested : retryDelay * (2 ** (attempt - 1)), 30_000), signal);
            continue;
        }

        throw new ProviderError(describeFailure(response.status, await response.text().catch(() => "")), response.status);
    }
}

function describeFailure(status: number, body: string) {
    let detail = "";
    try {
        const parsed = JSON.parse(body);
        detail = [parsed?.error?.message, parsed?.message, parsed?.error].find((value) => typeof value === "string") ?? "";
    } catch {
        // Not JSON, so there's nothing readable to add
    }

    const summary = status === 401 || status === 403
        ? "The provider didn't accept the API key."
        : status === 404
            ? "The provider couldn't find that model or address."
            : status === 429
                ? "The provider is limiting requests, or the account is out of credit."
                : `The provider returned an error (${status}).`;

    return detail === "" ? summary : `${summary} It said: ${detail.slice(0, 400)}`;
}
