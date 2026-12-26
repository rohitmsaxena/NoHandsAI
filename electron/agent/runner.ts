import {sleep, type Point} from "./human.ts";
import {AgentPage, looksTheSame, type Screenshot} from "./page.ts";
import {systemPrompt} from "./prompt.ts";
import {actingTools, ToolArguments, tools} from "./tools.ts";
import type {ModelClient, ToolCall, ToolResult, Turn} from "./providers/types.ts";
import type {Tab} from "../browser/tabs.ts";
import type {AgentState, ApprovalMode, ChatItem, CoordinateMode, PendingRequest} from "../../shared/types.ts";

/** What the agent needs from the browser window */
export type AgentBrowser = {
    /** The tabs the agent may use, in the order the user sees them. Other open tabs aren't mentioned to the model */
    listTabs(): Array<{tab: Tab, title: string, url: string}>,
    /** The tab to start in: the one on screen when the agent may use it, or else another of its tabs */
    activeTab(): Tab | null,
    /** Opens a tab next to the one it's working in */
    openTab(address: string, from: Tab | null): Tab,
    closeTab(tab: Tab): void,
    navigate(tab: Tab, address: string): void,
    goBack(tab: Tab): void,
    /** Marks the tab the agent is in, or none. Follows it on screen when the user was watching the previous one */
    setAgentTab(tab: Tab | null): void,
    pageSize(): {width: number, height: number},
    moveCursor(position: Point): void,
    pressCursor(): void
};

/** Which model the agent uses, and when it asks. Read at each step, so changes apply right away */
export type AgentModel = {
    createClient(): ModelClient | null,
    readonly coordinates: CoordinateMode,
    readonly approval: ApprovalMode,
    /** Whether typing includes the slips a person makes and corrects */
    readonly typingMistakes: boolean,
    /** More to tell the model, such as the skills the user taught it. Read at each step */
    guidance?(): string
};

type Outcome = {text: string, image?: Screenshot, frames?: Screenshot[], look?: boolean};

/** Actions that should change what's on screen. When they don't, the model is told */
const visibleTools = new Set(["click", "drag", "scroll", "type_text", "press_key", "go_to", "go_back"]);
const framesToWatch = 4;

const maxSteps = 80;
/** Older screenshots are dropped from requests, which keeps them small. The model still has its own notes on them */
const screenshotsToKeep = 3;

class StoppedError extends Error {}

export class AgentRunner {
    private readonly settings: AgentModel;
    private readonly browser: AgentBrowser;
    private readonly onChange: () => void;
    private items: ChatItem[] = [];
    private turns: Turn[] = [];
    private nextId = 1;
    private abort: AbortController | null = null;
    private pending: (PendingRequest & {resolve(answer: string): void}) | null = null;
    private allowRest = false;
    private page: AgentPage | null = null;
    private tab: Tab | null = null;
    /** A tab the page just opened. The agent moves there once the current action is over */
    private popup: Tab | null = null;
    /** Size of the latest full screenshot, which the model's positions refer to */
    private view: {width: number, height: number} | null = null;
    /** The latest full screenshot, to notice an action that changed nothing */
    private lastShot: Buffer | null = null;
    /** How many times in a row the same action left the page as it was */
    private repeats = {call: "", count: 0};

    public constructor(settings: AgentModel, browser: AgentBrowser, onChange: () => void) {
        this.settings = settings;
        this.browser = browser;
        this.onChange = onChange;
    }

    public describe(): AgentState {
        const pending = this.pending;
        return {
            status: pending != null ? "waiting" : this.abort != null ? "running" : "idle",
            items: this.items,
            pending: pending == null ? null : {id: pending.id, kind: pending.kind, text: pending.text, canAllowRest: pending.canAllowRest}
        };
    }

    public get isBusy() {
        return this.abort != null;
    }

    /** The last thing the user asked and the answer it got, for saving as an example. Null while working, or before any answer */
    public get lastExchange() {
        const answer = this.items.findLastIndex((item) => item.type === "assistant");
        const question = this.items.slice(0, answer).findLast((item) => item.type === "user");
        return this.abort != null || answer === -1 || question == null ? null : {prompt: question.text, answer: this.items[answer]!.text};
    }

    /** The tab the agent is in while it works */
    public get currentTab() {
        return this.tab;
    }

    /** Works on a request until it's done. Returns the final answer, or null when it stopped before that */
    public async send(text: string, context = ""): Promise<string | null> {
        const message = text.trim();
        if (message === "" || this.abort != null)
            return null;

        const abort = new AbortController();
        this.abort = abort;
        this.allowRest = false;
        this.add({type: "user", text: message});
        // The context is for the model only: what was looked up for this message. The chat shows the message as typed
        this.turns.push({role: "user", text: `${message}${context}\n\n${this.describeTabs()}`});

        try {
            return await this.run(abort.signal);
        } catch (error) {
            if (!abort.signal.aborted) {
                console.error("The agent stopped on an error", (error as Error).message);
                this.add({type: "error", text: (error as Error).message});
            }

            return null;
        } finally {
            await this.leavePage();
            this.abort = null;
            this.pending = null;
            this.onChange();
        }
    }

    public stop() {
        this.abort?.abort(new StoppedError("Stopped"));
    }

    public reset() {
        this.stop();
        this.items = [];
        this.turns = [];
        this.onChange();
    }

    /** Takes the user's answer to a question, or "allow", "allow-all" or "deny" for an approval */
    public respond(requestId: number, answer: string) {
        if (this.pending?.id === requestId)
            this.pending.resolve(answer);
    }

    /** The agent carries on in a tab that its own page opened */
    public followPopup(tab: Tab, opener: Tab) {
        if (this.abort != null && this.tab === opener)
            this.popup = tab;
    }

    public tabClosed(tab: Tab) {
        if (this.popup === tab)
            this.popup = null;

        if (this.tab === tab) {
            this.tab = null;
            this.page = null;
        }
    }

    private async run(signal: AbortSignal): Promise<string | null> {
        const turns = this.turns;

        for (let step = 0; step < maxSteps; step++) {
            const client = this.settings.createClient();
            if (client == null)
                throw new Error("Connect a model in Settings first.");

            const reply = await client.reply({
                system: systemPrompt(this.settings.coordinates) + (this.settings.guidance?.() ?? ""), turns: keepLatestImages(turns), tools, signal
            });
            signal.throwIfAborted();
            turns.push(reply);

            if (reply.text !== "")
                this.add({type: "assistant", text: reply.text});

            if (reply.calls.length === 0) {
                if (reply.text === "")
                    this.add({type: "error", text: "The model sent an empty reply. Try again, or pick another model."});

                return reply.text || null;
            }

            const results: ToolResult[] = [];
            // Added before acting, because every call needs a result even when the user stops halfway
            turns.push({role: "tool", results});
            try {
                for (const [index, call] of reply.calls.entries())
                    results.push(await this.runCall(call, index === reply.calls.length - 1, signal));
            } finally {
                for (const call of reply.calls.slice(results.length))
                    results.push({callId: call.id, name: call.name, text: "Not done. The user stopped the task.", isError: true});
            }
        }

        this.add({type: "assistant", text: `I've paused after ${maxSteps} steps. Send "continue" if you want me to keep going.`});
        return null;
    }

    private async runCall(call: ToolCall, isLast: boolean, signal: AbortSignal): Promise<ToolResult> {
        const result = {callId: call.id, name: call.name};
        const label = describeCall(call);
        let item: ChatItem | null = null;

        try {
            if (this.settings.approval === "every" && !this.allowRest && actingTools.has(call.name)) {
                // Shows the user where the click would go before they decide
                if (call.name === "click" || call.name === "drag") {
                    const [xName, yName] = call.name === "click" ? ["x", "y"] : ["from_x", "from_y"];
                    const page = await this.enterPage();
                    await page.moveMouse(this.position(new ToolArguments(call.arguments), xName, yName), signal);
                }

                const answer = await this.ask("approval", call.name === "click" ? `${label} where the pointer is` : label, signal, true);
                if (answer === "deny")
                    return {...result, text: "The user didn't allow this. Ask what they'd like instead, or try another way.", isError: true};

                this.allowRest = answer === "allow-all";
            }

            if (call.name !== "ask_user" && call.name !== "request_approval")
                item = this.add({type: "action", text: label, status: "running"});

            const before = this.lastShot;
            const outcome = await this.perform(call, signal);
            let notice = this.page?.takeFileChooserNotice()
                ? " The page tried to open a file picker, which you can't use. Ask the user to choose the file themselves."
                : "";
            // The page stands still while it shows a message, so there's nothing new to see until the user answers it
            const isWaiting = this.tab?.dialog != null;
            if (isWaiting)
                notice += " The page opened a message box and waits for an answer, which only the user can give. Use ask_user to ask them.";

            // With several actions in one reply, only the last needs a new look
            const image = outcome.look && isLast && !isWaiting ? await this.look() : outcome.image;
            if (outcome.look && isLast && !isWaiting && visibleTools.has(call.name))
                notice += this.noteIfUnchanged(call, before, image);

            this.update(item, "done");
            return {
                ...result, text: `${outcome.text}${notice}${outcome.look ? `\n${this.describeTabs()}` : ""}`, image, frames: outcome.frames
            };
        } catch (error) {
            this.update(item, "failed");
            signal.throwIfAborted();
            return {...result, text: `That didn't work: ${(error as Error).message}`, isError: true};
        }
    }

    private async perform(call: ToolCall, signal: AbortSignal): Promise<Outcome> {
        const values = new ToolArguments(call.arguments);

        switch (call.name) {
            case "screenshot":
                await this.enterPage();
                return {text: "The page now.", look: true};
            case "zoom": {
                const page = await this.enterPage();
                const [from, to] = [this.fraction(values, "left", "top"), this.fraction(values, "right", "bottom")];
                return {text: "A closer look. Positions still refer to the last full screenshot.", image: await page.zoom(from, to)};
            }
            case "move_mouse": {
                const page = await this.enterPage();
                await page.moveMouse(this.position(values), signal);
                await sleep(400, signal);
                return {text: "Moved the mouse.", look: true};
            }
            case "click": {
                const page = await this.enterPage();
                const button = values.choice("button", ["left", "right", "middle"], "left");
                const count = Math.min(3, Math.max(1, Math.round(values.number("count", 1))));
                await page.click(this.position(values), button, count, signal);
                await this.settle(signal);
                return {text: "Clicked.", look: true};
            }
            case "drag": {
                const page = await this.enterPage();
                await page.drag(this.position(values, "from_x", "from_y"), this.position(values, "to_x", "to_y"), signal);
                await this.settle(signal);
                return {text: "Dragged.", look: true};
            }
            case "scroll": {
                const page = await this.enterPage();
                const direction = values.choice("direction", ["up", "down", "left", "right"]);
                const size = this.browser.pageSize();
                const screens = Math.min(10, Math.max(0.05, Math.abs(values.number("amount", 0.7))));
                const sign = direction === "down" || direction === "right" ? 1 : -1;
                const isVertical = direction === "up" || direction === "down";
                const distance = Math.round(sign * screens * (isVertical ? size.height : size.width));
                await page.scroll(this.position(values), isVertical ? 0 : distance, isVertical ? distance : 0, signal);
                await this.settle(signal);
                return {text: "Scrolled.", look: true};
            }
            case "type_text": {
                const page = await this.enterPage();
                await page.type(values.string("text"), signal, this.settings.typingMistakes);
                if (values.boolean("press_enter")) {
                    await sleep(180, signal);
                    await page.press("Enter", signal);
                }

                await this.settle(signal);
                return {text: "Typed.", look: true};
            }
            case "press_key": {
                const page = await this.enterPage();
                const keys = values.string("keys");
                if (!await page.press(keys, signal))
                    throw new Error(`"${keys}" isn't a key or combination this keyboard has.`);

                await this.settle(signal);
                return {text: `Pressed ${keys}.`, look: true};
            }
            case "wait":
                await this.enterPage();
                await sleep(Math.min(20, Math.max(0, values.number("seconds"))) * 1000, signal);
                return {text: "Waited.", look: true};
            case "watch": {
                const page = await this.enterPage();
                const frames = await page.watch(Math.min(6, Math.max(1, values.number("seconds", 3))), framesToWatch, signal);
                const latest = frames.pop()!;
                this.view = {width: latest.width, height: latest.height};
                this.lastShot = latest.sample ?? null;
                return {text: `${framesToWatch} pictures over that time, oldest first. The last is the page now.`, image: latest, frames};
            }
            case "go_to": {
                await this.enterPage();
                this.browser.navigate(this.tab!, values.string("address"));
                await this.settle(signal);
                return {text: "Opened the address.", look: true};
            }
            case "go_back":
                await this.enterPage();
                this.browser.goBack(this.tab!);
                await this.settle(signal);
                return {text: "Went back.", look: true};
            case "open_tab":
                await this.enterTab(this.browser.openTab(values.string("address"), this.tab));
                await this.settle(signal);
                return {text: "Opened a new tab.", look: true};
            case "switch_tab":
                await this.enterTab(this.tabByNumber(values));
                await this.settle(signal);
                return {text: "Switched tabs.", look: true};
            case "close_tab": {
                const tab = this.tabByNumber(values);
                if (this.browser.listTabs().length === 1)
                    throw new Error("That's the only open tab.");

                this.browser.closeTab(tab);
                await this.enterPage();
                return {text: "Closed the tab.", look: true};
            }
            case "ask_user": {
                const answer = await this.ask("question", values.string("question"), signal);
                this.add({type: "user", text: answer});
                return {text: `The user replied: ${answer}`, look: this.page != null};
            }
            case "request_approval": {
                const answer = await this.ask("approval", values.string("action"), signal);
                return {
                    text: answer === "deny"
                        ? "The user didn't allow it. Don't do it. Ask what they'd like instead."
                        : "The user allowed exactly this step.",
                    look: this.page != null
                };
            }
            default:
                throw new Error(`There's no tool called "${call.name}".`);
        }
    }

    private async ask(kind: PendingRequest["kind"], text: string, signal: AbortSignal, canAllowRest = false) {
        // Questions may be about a step only the user can do in the page, so it has to work normally for them
        await this.page?.setFilePickerBlocked(false).catch(() => undefined);

        const answer = await new Promise<string>((resolve, reject) => {
            const onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, {once: true});
            this.pending = {
                id: this.nextId++, kind, text, canAllowRest,
                resolve: (value) => {
                    signal.removeEventListener("abort", onAbort);
                    resolve(value);
                }
            };
            this.onChange();
        }).finally(() => {
            this.pending = null;
        });

        this.add(kind === "question"
            ? {type: "assistant", text}
            : {type: "action", text: `${answer === "deny" ? "You didn't allow" : "You allowed"}: ${text}`, status: answer === "deny" ? "failed" : "done"});
        await this.page?.setFilePickerBlocked(true).catch(() => undefined);
        return answer;
    }

    /** The page the agent is in. It starts in the tab the user is looking at, and stays there if the user switches away */
    private async enterPage() {
        if (this.page == null || this.tab == null) {
            const tab = this.browser.activeTab();
            await this.enterTab(tab ?? this.browser.openTab("about:blank", null));
        }

        return this.page!;
    }

    private async enterTab(tab: Tab) {
        if (this.tab === tab && this.page != null)
            return;

        const size = this.browser.pageSize();
        const start = this.page?.mousePosition ?? {x: size.width * 0.6, y: size.height * 0.55};
        const previous = this.page;
        const page = new AgentPage(
            tab.view.webContents, start, (position) => this.browser.moveCursor(position), () => this.browser.pressCursor()
        );
        this.tab = tab;
        this.page = page;
        this.view = null;
        this.browser.setAgentTab(tab);
        await previous?.detach();
        await page.attach();
    }

    private async leavePage() {
        const page = this.page;
        this.page = null;
        this.tab = null;
        this.popup = null;
        this.view = null;
        this.browser.setAgentTab(null);

        try {
            await page?.detach();
        } catch (error) {
            console.error("Could not release the page", error);
        }
    }

    private async look() {
        const page = await this.enterPage();
        const image = await page.screenshot();
        this.view = {width: image.width, height: image.height};
        this.lastShot = image.sample ?? null;
        return image;
    }

    /** Tells the model when its action left the page exactly as it was, and more firmly when it keeps trying the same thing */
    private noteIfUnchanged(call: ToolCall, before: Buffer | null, image: Screenshot | undefined) {
        const key = JSON.stringify([call.name, call.arguments]);
        if (!looksTheSame(before ?? undefined, image?.sample)) {
            this.repeats = {call: key, count: 0};
            return "";
        }

        this.repeats = {call: key, count: this.repeats.call === key ? this.repeats.count + 1 : 1};
        return this.repeats.count >= 2
            ? " The page still looks exactly the same. This isn't working, so stop repeating it: try a different way, or tell the user what's in the way."
            : " The page looks exactly the same as before, so this may have done nothing. Check before you go on.";
    }

    private async settle(signal: AbortSignal) {
        await this.page?.settle(signal);

        const popup = this.popup;
        this.popup = null;
        if (popup != null) {
            await this.enterTab(popup);
            await this.page?.settle(signal);
        }
    }

    private fraction(values: ToolArguments, xName: string, yName: string): Point {
        if (this.view == null)
            throw new Error("Take a screenshot first.");

        const isGrid = this.settings.coordinates === "grid1000";
        const x = values.number(xName) / (isGrid ? 1000 : this.view.width);
        const y = values.number(yName) / (isGrid ? 1000 : this.view.height);
        if (x < 0 || x > 1 || y < 0 || y > 1)
            throw new Error(`That position is outside the screenshot, which is ${isGrid ? "1000 by 1000" : `${this.view.width} by ${this.view.height}`}.`);

        return {x, y};
    }

    private position(values: ToolArguments, xName = "x", yName = "y"): Point {
        const {x, y} = this.fraction(values, xName, yName);
        const {width, height} = this.browser.pageSize();
        return {x: Math.min(x * width, width - 1), y: Math.min(y * height, height - 1)};
    }

    private tabByNumber(values: ToolArguments) {
        const entry = this.browser.listTabs()[values.number("number") - 1];
        if (entry == null)
            throw new Error("There's no tab with that number.");

        return entry.tab;
    }

    private describeTabs() {
        const current = this.tab ?? this.browser.activeTab();
        const lines = this.browser.listTabs().map(({tab, title, url}, index) => (
            `${index + 1}. ${title.slice(0, 80)} (${url.slice(0, 200)})${tab === current ? " <- you are here" : ""}`
        ));
        return `Open tabs:\n${lines.join("\n") || "none"}`;
    }

    private add<const Item extends DistributiveOmit<ChatItem, "id">>(item: Item) {
        const added = {...item, id: this.nextId++} as ChatItem;
        this.items = [...this.items, added];
        this.onChange();
        return added;
    }

    private update(item: ChatItem | null, status: "done" | "failed") {
        if (item == null)
            return;

        this.items = this.items.map((other) => (other.id === item.id && other.type === "action" ? {...other, status} : other));
        this.onChange();
    }
}

type DistributiveOmit<Type, Keys extends PropertyKey> = Type extends unknown ? Omit<Type, Keys> : never;

export function keepLatestImages(turns: Turn[]): Turn[] {
    let remaining = screenshotsToKeep;

    return turns.toReversed()
        .map((turn): Turn => {
            if (turn.role !== "tool")
                return turn;

            return {
                role: "tool",
                results: turn.results.toReversed()
                    .map(({image, frames, ...result}) => {
                        if (image == null)
                            return result;

                        if (remaining-- <= 0)
                            return {...result, text: `${result.text}\n(Older screenshot removed)`};

                        return frames == null ? {...result, image} : {...result, image, frames};
                    })
                    .toReversed()
            };
        })
        .toReversed();
}

/** A short line for the sidebar about what the agent is doing */
export function describeCall({name, arguments: given}: ToolCall) {
    const values = (given ?? {}) as Record<string, unknown>;
    const short = (value: unknown) => {
        const text = String(value ?? "").replace(/\s+/g, " ");
        return text.length > 80 ? `${text.slice(0, 79)}…` : text;
    };

    switch (name) {
        case "screenshot": return "Look at the page";
        case "zoom": return "Look closer";
        case "move_mouse": return "Move the mouse";
        case "click": return Number(values.count) >= 2 ? "Double-click" : values.button === "right" ? "Right-click" : "Click";
        case "drag": return "Drag";
        case "scroll": return `Scroll ${short(values.direction)}`;
        case "type_text": return `Type “${short(values.text)}”${values.press_enter === true ? " and press Enter" : ""}`;
        case "press_key": return `Press ${short(values.keys)}`;
        case "wait": return "Wait";
        case "watch": return "Watch the page";
        case "go_to": return `Go to ${short(values.address)}`;
        case "go_back": return "Go back";
        case "open_tab": return `Open ${short(values.address)} in a new tab`;
        case "switch_tab": return `Switch to tab ${short(values.number)}`;
        case "close_tab": return `Close tab ${short(values.number)}`;
        default: return short(name);
    }
}
