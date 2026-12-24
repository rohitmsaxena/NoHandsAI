import {type BaseWindow, dialog, type Session, shell} from "electron";

/** Harmless in a browser, and expected to work without a prompt */
const allowed = new Set(["fullscreen", "pointerLock", "clipboard-sanitized-write", "screen-wake-lock", "mediaKeySystem"]);

/** Worth asking about. Anything not listed here or above is refused */
const askable: Record<string, string> = {
    geolocation: "know your location",
    "geolocation-approximate": "know your approximate location",
    media: "use your camera or microphone",
    notifications: "show notifications",
    "clipboard-read": "read your clipboard",
    midi: "use your MIDI devices"
};

/** Links that may be handed to another app, after asking */
const externalSchemes = new Set(["mailto:", "tel:", "sms:", "facetime:"]);

function originOf(url: string) {
    try {
        return new URL(url).origin;
    } catch {
        return "";
    }
}

/** Electron approves every permission by default. This makes websites ask, and remembers the answer until the app quits */
export function setupPermissions(session: Session, getWindow: () => BaseWindow | null) {
    const answers = new Map<string, boolean>();

    async function ask(message: string, detail?: string) {
        const window = getWindow();
        if (window == null)
            return false;

        const {response} = await dialog.showMessageBox(window, {
            type: "question",
            buttons: ["Allow", "Don't Allow"],
            defaultId: 1,
            cancelId: 1,
            message,
            detail
        });
        return response === 0;
    }

    session.setPermissionRequestHandler((_contents, permission, callback, details) => {
        if (permission === "openExternal") {
            // Handled here in full, so Electron never opens the link itself
            callback(false);
            if ("externalURL" in details && details.externalURL != null)
                void openExternal(details.externalURL, ask);

            return;
        }

        if (allowed.has(permission))
            return callback(true);

        const origin = originOf(details.requestingUrl);
        const action = askable[permission];
        if (action == null || origin === "")
            return callback(false);

        const key = `${origin} ${permission}`;
        const known = answers.get(key);
        if (known != null)
            return callback(known);

        ask(`${origin} wants to ${action}`)
            .then((isAllowed) => {
                answers.set(key, isAllowed);
                callback(isAllowed);
            })
            .catch((error) => {
                console.error("Permission prompt failed", error);
                callback(false);
            });
    });

    session.setPermissionCheckHandler((_contents, permission, requestingOrigin) => (
        allowed.has(permission) || answers.get(`${originOf(requestingOrigin)} ${permission}`) === true
    ));

    return {
        openExternal: (url: string) => openExternal(url, ask)
    };
}

async function openExternal(url: string, ask: (message: string, detail?: string) => Promise<boolean>) {
    try {
        if (!externalSchemes.has(new URL(url).protocol))
            return;

        if (await ask("Open this link in another app?", url.slice(0, 300)))
            await shell.openExternal(url);
    } catch (error) {
        console.error("Could not open an external link", error);
    }
}
