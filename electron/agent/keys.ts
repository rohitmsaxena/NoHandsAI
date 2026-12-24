export type Key = {
    key: string,
    code: string,
    keyCode: number,
    text?: string
};

export const modifierBits = {Alt: 1, Control: 2, Meta: 4, Shift: 8} as const;
export type Modifier = keyof typeof modifierBits;

const named: Record<string, Key> = {
    enter: {key: "Enter", code: "Enter", keyCode: 13, text: "\r"},
    tab: {key: "Tab", code: "Tab", keyCode: 9},
    escape: {key: "Escape", code: "Escape", keyCode: 27},
    backspace: {key: "Backspace", code: "Backspace", keyCode: 8},
    delete: {key: "Delete", code: "Delete", keyCode: 46},
    space: {key: " ", code: "Space", keyCode: 32, text: " "},
    arrowup: {key: "ArrowUp", code: "ArrowUp", keyCode: 38},
    arrowdown: {key: "ArrowDown", code: "ArrowDown", keyCode: 40},
    arrowleft: {key: "ArrowLeft", code: "ArrowLeft", keyCode: 37},
    arrowright: {key: "ArrowRight", code: "ArrowRight", keyCode: 39},
    home: {key: "Home", code: "Home", keyCode: 36},
    end: {key: "End", code: "End", keyCode: 35},
    pageup: {key: "PageUp", code: "PageUp", keyCode: 33},
    pagedown: {key: "PageDown", code: "PageDown", keyCode: 34}
};

const aliases: Record<string, string> = {
    return: "enter", esc: "escape", del: "delete", up: "arrowup", down: "arrowdown", left: "arrowleft", right: "arrowright",
    spacebar: "space", "page_up": "pageup", "page_down": "pagedown"
};

const modifiers: Record<string, Modifier> = {
    alt: "Alt", option: "Alt", ctrl: "Control", control: "Control", shift: "Shift", cmd: "Meta", command: "Meta", meta: "Meta", super: "Meta",
    win: "Meta"
};

export const modifierKeys: Record<Modifier, Key> = {
    Alt: {key: "Alt", code: "AltLeft", keyCode: 18},
    Control: {key: "Control", code: "ControlLeft", keyCode: 17},
    Meta: {key: "Meta", code: "MetaLeft", keyCode: 91},
    Shift: {key: "Shift", code: "ShiftLeft", keyCode: 16}
};

const symbols: Record<string, [code: string, keyCode: number]> = {
    "-_": ["Minus", 189], "=+": ["Equal", 187], "[{": ["BracketLeft", 219], "]}": ["BracketRight", 221], "\\|": ["Backslash", 220],
    ";:": ["Semicolon", 186], "'\"": ["Quote", 222], ",<": ["Comma", 188], ".>": ["Period", 190], "/?": ["Slash", 191], "`~": ["Backquote", 192]
};
const shiftedDigits = ")!@#$%^&*(";

/** The key press that types a character on a US keyboard, or null when no key types it */
export function keyForCharacter(character: string): {key: Key, shift: boolean} | null {
    if (character === "\n")
        return {key: named.enter!, shift: false};
    if (character === "\t")
        return {key: named.tab!, shift: false};
    if (character === " ")
        return {key: named.space!, shift: false};

    if (/^[a-z]$/i.test(character)) {
        const upper = character.toUpperCase();
        return {
            key: {key: character, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: character},
            shift: character === upper
        };
    }

    const digit = /^\d$/.test(character) ? Number(character) : shiftedDigits.indexOf(character);
    if (character.length === 1 && digit >= 0)
        return {key: {key: character, code: `Digit${digit}`, keyCode: 48 + digit, text: character}, shift: !/\d/.test(character)};

    for (const [pair, [code, keyCode]] of Object.entries(symbols)) {
        if (character.length === 1 && pair.includes(character))
            return {key: {key: character, code, keyCode, text: character}, shift: pair[1] === character};
    }

    return null;
}

const shortcutLetters = "acvxyz";

/** Reads "ctrl+a", "Enter" or "shift+Tab". Models often say ctrl on a Mac, so editing shortcuts use the right key for the system */
export function parseKeys(combination: string, isMac: boolean): {key: Key, modifiers: Modifier[]} | null {
    const trimmed = combination.trim();
    const parts = trimmed === "+" ? ["+"] : trimmed.split("+").map((part) => part.trim());
    const last = parts.pop() ?? "";
    const held = new Set<Modifier>();

    for (const part of parts) {
        const modifier = modifiers[part.toLowerCase()];
        if (modifier == null)
            return null;

        held.add(modifier);
    }

    const name = last.toLowerCase();
    const key = named[aliases[name] ?? name] ?? keyForCharacter(held.has("Shift") ? last : (held.size > 0 ? name : last))?.key;
    if (key == null)
        return null;

    if (!held.has("Alt") && (held.has("Control") || held.has("Meta")) && shortcutLetters.includes(name)) {
        held.delete("Control");
        held.delete("Meta");
        held.add(isMac ? "Meta" : "Control");
    }

    return {key, modifiers: [...held]};
}

/** On macOS, editing shortcuts come from the app menu, which simulated keys don't reach. These name the command directly */
export function macEditingCommand(key: Key, held: readonly Modifier[]) {
    if (!held.includes("Meta") || held.includes("Alt") || held.includes("Control"))
        return undefined;

    const letter = key.key.toLowerCase();
    if (letter === "z")
        return held.includes("Shift") ? "redo" : "undo";

    return ({a: "selectAll", c: "copy", v: "paste", x: "cut"} as Record<string, string>)[letter];
}
