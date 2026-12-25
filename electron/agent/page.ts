import {type Point, mousePath, scrollTicks, sleep, typingPlan} from "./human.ts";
import {type Key, keyForCharacter, macEditingCommand, type Modifier, modifierBits, modifierKeys, parseKeys} from "./keys.ts";
import type {NativeImage, WebContents} from "electron";

export type Screenshot = {
    /** Base64, without a data URL prefix */
    data: string,
    mediaType: "image/jpeg",
    width: number,
    height: number,
    /** A tiny copy of the picture, to tell whether the page changed. Never sent to a model */
    sample?: Buffer
};

/** True when two pictures of a page show the same thing, allowing for a blinking text cursor and the like */
export function looksTheSame(a: Buffer | undefined, b: Buffer | undefined) {
    if (a == null || b == null || a.length !== b.length || a.length === 0)
        return false;

    let different = 0;
    for (let index = 0; index < a.length; index++) {
        if (Math.abs(a[index]! - b[index]!) > 24)
            different++;
    }

    return different / a.length < 0.002;
}

export type MouseButton = "left" | "right" | "middle";

/** Longest side of a screenshot. Model providers recommend about this size for accurate clicks */
const maxScreenshotSide = 1280;
const commandTimeout = 10_000;

/**
 * Opens dropdowns inside the page instead of as a system menu. A system menu isn't part of the page, so it would be missing
 * from screenshots and out of the mouse's reach.
 */
const dropdownCss = `
    select:not([multiple]):not([size]), select:not([multiple]):not([size])::picker(select) {
        appearance: base-select !important;
    }`;

export class PageBlockedError extends Error {
    public constructor() {
        super("The page isn't responding. It may be showing a system dialog that only the user can close.");
    }
}

/**
 * Sees and uses one tab the way a person does: by looking at a picture of it, moving a mouse and pressing keys.
 * It never reads the page's content or structure.
 */
export class AgentPage {
    public readonly contents: WebContents;
    private readonly onMove: (position: Point) => void;
    private readonly onPress: () => void;
    private readonly isMac = process.platform === "darwin";
    private position: Point;
    private cssKey: string | null = null;
    private isAttached = false;
    private fileChooserOpened = false;

    public constructor(contents: WebContents, start: Point, onMove: (position: Point) => void, onPress: () => void) {
        this.contents = contents;
        this.position = start;
        this.onMove = onMove;
        this.onPress = onPress;
    }

    public get mousePosition() {
        return this.position;
    }

    public async attach() {
        if (this.isAttached)
            return;

        this.isAttached = true;
        this.contents.setBackgroundThrottling(false);
        this.contents.on("dom-ready", this.applyDropdownCss);
        if (!this.contents.debugger.isAttached())
            this.contents.debugger.attach("1.3");

        this.contents.debugger.on("message", this.onDebuggerMessage);

        await this.applyDropdownCss();
        await this.command("Page.enable");
        // Lets typing work while the user is in another window
        await this.command("Emulation.setFocusEmulationEnabled", {enabled: true});
        await this.setFilePickerBlocked(true);
        this.onMove(this.position);
    }

    public async detach() {
        if (!this.isAttached)
            return;

        this.isAttached = false;
        if (this.contents.isDestroyed())
            return;

        this.contents.off("dom-ready", this.applyDropdownCss);
        this.contents.debugger.off("message", this.onDebuggerMessage);
        this.contents.setBackgroundThrottling(true);

        // Detaching also ends focus emulation and hands file pickers back to the user
        if (this.contents.debugger.isAttached())
            this.contents.debugger.detach();

        if (this.cssKey != null) {
            const key = this.cssKey;
            this.cssKey = null;
            await this.contents.removeInsertedCSS(key).catch(() => undefined);
        }
    }

    /** While the user takes a turn in the page, file pickers have to work for them */
    public async setFilePickerBlocked(isBlocked: boolean) {
        if (this.isAttached)
            await this.command("Page.setInterceptFileChooserDialog", {enabled: isBlocked});
    }

    /** True once after the page tried to open a file picker */
    public takeFileChooserNotice() {
        const wasOpened = this.fileChooserOpened;
        this.fileChooserOpened = false;
        return wasOpened;
    }

    public async screenshot(): Promise<Screenshot> {
        const image = await this.capture();
        const {width, height} = image.getSize();
        const scale = Math.min(1, maxScreenshotSide / Math.max(width, height));
        return encode(scale < 1
            ? image.resize({width: Math.round(width * scale), height: Math.round(height * scale), quality: "best"})
            : image);
    }

    /** A closer look at part of the page, at full display resolution. Values are fractions of the page, from 0 to 1 */
    public async zoom(from: Point, to: Point): Promise<Screenshot> {
        const image = await this.capture();
        const full = image.getSize(image.getScaleFactors().at(-1));
        const crop = image.crop({
            x: Math.round(Math.min(from.x, to.x) * full.width),
            y: Math.round(Math.min(from.y, to.y) * full.height),
            width: Math.max(16, Math.round(Math.abs(to.x - from.x) * full.width)),
            height: Math.max(16, Math.round(Math.abs(to.y - from.y) * full.height))
        });
        const {width, height} = crop.getSize();
        const scale = maxScreenshotSide / Math.max(width, height);
        return encode(crop.resize({width: Math.round(width * scale), height: Math.round(height * scale), quality: "best"}));
    }

    public async moveMouse(to: Point, signal: AbortSignal, held?: MouseButton) {
        for (const point of mousePath(this.position, to)) {
            await sleep(point.delay, signal);
            await this.mouse("mouseMoved", point, held ?? "none", {buttons: held == null ? 0 : buttonBits[held]});
            this.position = point;
            this.onMove(point);
        }
    }

    public async click(at: Point, button: MouseButton, count: number, signal: AbortSignal) {
        await this.moveMouse(at, signal);
        await sleep(random(40, 130), signal);

        for (let clickCount = 1; clickCount <= count; clickCount++) {
            this.onPress();
            await this.mouse("mousePressed", at, button, {buttons: buttonBits[button], clickCount});
            try {
                await sleep(random(45, 110), signal);
            } finally {
                await this.mouse("mouseReleased", at, button, {buttons: 0, clickCount});
            }

            if (clickCount < count)
                await sleep(random(60, 120), signal);
        }
    }

    public async drag(from: Point, to: Point, signal: AbortSignal) {
        await this.moveMouse(from, signal);
        await sleep(random(60, 140), signal);
        this.onPress();
        await this.mouse("mousePressed", from, "left", {buttons: 1, clickCount: 1});

        try {
            await sleep(random(80, 160), signal);
            await this.moveMouse(to, signal, "left");
            await sleep(random(80, 160), signal);
        } finally {
            await this.mouse("mouseReleased", this.position, "left", {buttons: 0, clickCount: 1});
        }
    }

    public async scroll(at: Point, deltaX: number, deltaY: number, signal: AbortSignal) {
        await this.moveMouse(at, signal);

        for (const [axis, distance] of [["x", deltaX], ["y", deltaY]] as const) {
            if (distance === 0)
                continue;

            for (const {delta, delay} of scrollTicks(distance)) {
                await this.mouse("mouseWheel", at, "none", {deltaX: axis === "x" ? delta : 0, deltaY: axis === "y" ? delta : 0});
                await sleep(delay, signal);
            }
        }
    }

    /** Types into whatever has focus, one character at a time, correcting the slips a person would make */
    public async type(text: string, signal: AbortSignal, mistakes = true) {
        const backspace = parseKeys("Backspace", this.isMac)!;
        // Nothing is mistyped where a wrong character could do harm or can't be seen: password, code and card fields, and
        // frames, whose fields can't be told apart from here. This looks at what kind of field has focus. Models never get it
        const field = mistakes
            ? await withTimeout(this.contents.executeJavaScript(`(() => {
                const field = document.activeElement;
                return field == null ? "" : field.tagName === "IFRAME" ? "frame"
                    : [field.getAttribute("type"), field.getAttribute("autocomplete"), field.getAttribute("inputmode")].join(" ");
            })()`)).catch(() => "frame")
            : "";
        if (/password|frame|one-time-code|cc-/i.test(String(field)))
            mistakes = false;

        for (const {key: character, delay} of typingPlan(text, {mistakes})) {
            await sleep(delay, signal);
            if (character === "Backspace") {
                await this.pressKey(backspace.key, [], signal);
                continue;
            }

            const press = keyForCharacter(character);
            if (press == null)
                // No key types this character, so it's entered whole, as an input method would
                await this.command("Input.insertText", {text: character});
            else
                await this.pressKey(press.key, press.shift ? ["Shift"] : [], signal);
        }
    }

    /** Presses a key or combination such as "Enter" or "ctrl+a". Returns false when it isn't one */
    public async press(combination: string, signal: AbortSignal) {
        const parsed = parseKeys(combination, this.isMac);
        if (parsed == null)
            return false;

        await this.pressKey(parsed.key, parsed.modifiers, signal);
        return true;
    }

    /** Waits for loading to finish, and then a moment for the page to draw */
    /** Pictures of the page over a few seconds, for things that move. The last one is the page as it is now */
    public async watch(seconds: number, count: number, signal: AbortSignal) {
        const frames = [await this.screenshot()];
        for (let frame = 1; frame < count; frame++) {
            await sleep((seconds * 1000) / (count - 1), signal);
            frames.push(await this.screenshot());
        }

        return frames;
    }

    public async settle(signal: AbortSignal) {
        await sleep(350, signal);
        const deadline = Date.now() + 10_000;
        while (!this.contents.isDestroyed() && this.contents.isLoadingMainFrame() && Date.now() < deadline)
            await sleep(100, signal);

        await sleep(250, signal);
    }

    private async capture() {
        const image = await withTimeout(this.contents.capturePage());
        if (image.isEmpty())
            throw new Error("The page can't be seen right now. The window may be minimized.");

        return image;
    }

    private async pressKey(key: Key, held: readonly Modifier[], signal: AbortSignal) {
        let modifiers = 0;
        for (const modifier of held) {
            modifiers |= modifierBits[modifier];
            await this.key("rawKeyDown", modifierKeys[modifier], modifiers);
        }

        // With a shortcut held, a key press doesn't type its character
        const isShortcut = held.some((modifier) => modifier !== "Shift");
        const text = isShortcut ? undefined : key.text;
        const command = this.isMac ? macEditingCommand(key, held) : undefined;

        await this.key(text == null ? "rawKeyDown" : "keyDown", key, modifiers, {
            text,
            unmodifiedText: text,
            commands: command == null ? undefined : [command]
        });

        try {
            await sleep(random(18, 55), signal);
        } finally {
            await this.key("keyUp", key, modifiers);
            for (const modifier of held.toReversed()) {
                modifiers &= ~modifierBits[modifier];
                await this.key("keyUp", modifierKeys[modifier], modifiers);
            }
        }
    }

    private key(type: "keyDown" | "rawKeyDown" | "keyUp", key: Key, modifiers: number, extra: Record<string, unknown> = {}) {
        return this.command("Input.dispatchKeyEvent", {
            type,
            key: key.key,
            code: key.code,
            windowsVirtualKeyCode: key.keyCode,
            nativeVirtualKeyCode: key.keyCode,
            modifiers,
            ...extra
        });
    }

    private mouse(type: string, at: Point, button: MouseButton | "none", extra: Record<string, unknown>) {
        // Positions are in the view, but this command counts in the page's own pixels, which differ once the user zooms
        const zoom = this.contents.getZoomFactor();
        return this.command("Input.dispatchMouseEvent", {type, x: at.x / zoom, y: at.y / zoom, button, pointerType: "mouse", ...extra});
    }

    private command(method: string, parameters: Record<string, unknown> = {}): Promise<unknown> {
        if (this.contents.isDestroyed())
            throw new Error("The tab was closed.");

        // Reattaches if something else, such as the developer tools, ended the connection
        if (!this.contents.debugger.isAttached())
            this.contents.debugger.attach("1.3");

        return withTimeout(this.contents.debugger.sendCommand(method, JSON.parse(JSON.stringify(parameters))));
    }

    private readonly applyDropdownCss = async () => {
        try {
            this.cssKey = await this.contents.insertCSS(dropdownCss, {cssOrigin: "user"});
        } catch {
            // The page is being replaced. The next one gets the style when it's ready
        }
    };

    private readonly onDebuggerMessage = (_event: unknown, method: string) => {
        if (method === "Page.fileChooserOpened")
            this.fileChooserOpened = true;
    };
}

const buttonBits: Record<MouseButton, number> = {left: 1, right: 2, middle: 4};

function random(min: number, max: number) {
    return min + (Math.random() * (max - min));
}

function encode(image: NativeImage): Screenshot {
    const {width, height} = image.getSize();
    const sample = image.resize({width: 96, quality: "good"}).toBitmap();
    return {data: image.toJPEG(82).toString("base64"), mediaType: "image/jpeg", width, height, sample};
}

function withTimeout<T>(promise: Promise<T>) {
    let timer: NodeJS.Timeout;
    return Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new PageBlockedError()), commandTimeout);
        })
    ]).finally(() => clearTimeout(timer));
}
