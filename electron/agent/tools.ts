export type ToolDefinition = {
    name: string,
    description: string,
    parameters: {
        type: "object",
        properties: Record<string, {type: string, description?: string, enum?: string[]}>,
        required: string[]
    }
};

const x = {type: "number", description: "Distance from the left of the screenshot"};
const y = {type: "number", description: "Distance from the top of the screenshot"};

function tool(name: string, description: string, properties: ToolDefinition["parameters"]["properties"] = {}, optional: string[] = []) {
    return {
        name,
        description,
        parameters: {type: "object", properties, required: Object.keys(properties).filter((key) => !optional.includes(key))}
    } satisfies ToolDefinition;
}

export const tools: ToolDefinition[] = [
    tool("screenshot", "Look at the current page. Every other action already returns a new screenshot, so use this mainly to start."),
    tool("zoom", "Look closely at part of the page, to read small text. Positions still refer to the full screenshot.", {
        left: x, top: y, right: x, bottom: y
    }),
    tool("move_mouse", "Move the mouse without clicking, for example to open a hover menu.", {x, y}),
    tool("click", "Move the mouse to a position and click.", {
        x, y,
        button: {type: "string", enum: ["left", "right", "middle"], description: "Defaults to left"},
        count: {type: "integer", description: "2 for a double click, 3 to select a paragraph. Defaults to 1"}
    }, ["button", "count"]),
    tool("drag", "Press the left button at one position, move to another and release.", {
        from_x: x, from_y: y, to_x: x, to_y: y
    }),
    tool("scroll", "Move the mouse to a position and turn the wheel there.", {
        x, y,
        direction: {type: "string", enum: ["up", "down", "left", "right"]},
        amount: {type: "number", description: "In screens: 0.5 is half a page. Defaults to 0.7"}
    }, ["amount"]),
    tool("type_text", "Type on the keyboard, one character at a time, into whatever has focus. Click the field first.", {
        text: {type: "string"},
        press_enter: {type: "boolean", description: "Press Enter afterwards. Defaults to false"}
    }, ["press_enter"]),
    tool("press_key", "Press a key or combination, such as Enter, Tab, Escape, Backspace, ArrowDown, ctrl+a or shift+Tab.", {
        keys: {type: "string"}
    }),
    tool("wait", "Wait for something on the page to finish.", {seconds: {type: "number", description: "Up to 20"}}),
    tool("watch", "Watch the page for a few seconds when something on it moves, such as a video, an animation or a loading bar. " +
        "Returns a few pictures taken over that time, oldest first.", {seconds: {type: "number", description: "From 1 to 6"}}),
    tool("go_to", "Enter a web address or search terms in the address bar.", {address: {type: "string"}}),
    tool("go_back", "Go back to the previous page."),
    tool("open_tab", "Open a new tab and work there.", {address: {type: "string"}}),
    tool("switch_tab", "Work in another open tab.", {number: {type: "integer", description: "The number in the list of open tabs"}}),
    tool("close_tab", "Close an open tab.", {number: {type: "integer", description: "The number in the list of open tabs"}}),
    tool("ask_user", "Ask the user a question, or ask them to do a step themselves in the page, and wait for the reply.", {
        question: {type: "string"}
    }),
    tool("request_approval", "Ask the user to allow a specific step that is hard to undo, and wait for their decision.", {
        action: {type: "string", description: "Exactly what you're about to do, with amounts, names and recipients"}
    })
];

/** Steps that change something, which need a yes when the user asked to approve every action */
export const actingTools = new Set(["click", "drag", "type_text", "press_key", "go_to", "go_back", "open_tab", "close_tab"]);

/** Checks a model's arguments, which can be missing or the wrong type. Numbers sent as strings are accepted */
export class ToolArguments {
    private readonly values: Record<string, unknown>;

    public constructor(values: unknown) {
        this.values = values != null && typeof values === "object" ? values as Record<string, unknown> : {};
    }

    public number(name: string, fallback?: number) {
        const value = this.values[name];
        const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
        if (typeof number === "number" && Number.isFinite(number))
            return number;

        if (value == null && fallback != null)
            return fallback;

        throw new Error(`"${name}" must be a number.`);
    }

    public string(name: string, fallback?: string) {
        const value = this.values[name];
        if (typeof value === "string")
            return value;

        if (value == null && fallback != null)
            return fallback;

        throw new Error(`"${name}" must be text.`);
    }

    public boolean(name: string) {
        return this.values[name] === true || this.values[name] === "true";
    }

    public choice<const Option extends string>(name: string, options: readonly Option[], fallback?: Option): Option {
        const value = this.string(name, fallback);
        const match = options.find((option) => option === value.toLowerCase());
        if (match == null)
            throw new Error(`"${name}" must be one of: ${options.join(", ")}.`);

        return match;
    }
}
