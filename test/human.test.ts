import {expect, it} from "vitest";
import {mousePath, scrollTicks, sleep, splitCharacters, typingDelay, typingPlan} from "../electron/agent/human.ts";
import {keyForCharacter, macEditingCommand, parseKeys} from "../electron/agent/keys.ts";
import {looksTheSame} from "../electron/agent/page.ts";

it("moves the mouse smoothly and ends exactly on the target", () => {
    for (let run = 0; run < 200; run++) {
        const [from, to] = [{x: Math.random() * 1200, y: Math.random() * 700}, {x: Math.random() * 1200, y: Math.random() * 700}];
        const path = mousePath(from, to);
        const distance = Math.hypot(to.x - from.x, to.y - from.y);
        const steps = path.map((point, index) => Math.hypot(point.x - (path[index - 1] ?? from).x, point.y - (path[index - 1] ?? from).y));

        expect(path.at(-1)).toMatchObject(to);
        if (distance > 100)
            expect(Math.max(...steps)).toBeLessThan(distance * 0.35);

        expect(path.reduce((total, point) => total + point.delay, 0)).toBeLessThan(1700);
    }
});

it("doesn't move when it's already there", () => {
    expect(mousePath({x: 5, y: 5}, {x: 5, y: 5})).toEqual([{x: 5, y: 5, delay: 0}]);
});

it("keeps emoji and accents whole", () => {
    expect(splitCharacters("é👍🏽👨‍👩‍👧\r\n")).toEqual(["é", "👍🏽", "👨‍👩‍👧", "\n"]);
});

it("varies typing speed", () => {
    const delays = Array.from({length: 100}, () => typingDelay("a", 20));
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(45);
    expect(new Set(delays).size).toBeGreaterThan(50);
});

it("scrolls the whole distance in small ticks", () => {
    const ticks = scrollTicks(-701);
    expect(ticks.reduce((total, tick) => total + tick.delta, 0)).toBe(-701);
    expect(Math.max(...ticks.map((tick) => Math.abs(tick.delta)))).toBeLessThan(80);
});

it("stops waiting when aborted", async () => {
    const abort = new AbortController();
    const waiting = sleep(10_000, abort.signal);
    abort.abort(new Error("stopped"));
    await expect(waiting).rejects.toThrow("stopped");
});

it("finds the key for every printable ASCII character", () => {
    for (let code = 32; code < 127; code++) {
        const character = String.fromCharCode(code);
        expect(keyForCharacter(character)?.key.text, character).toBe(character);
    }

    expect(keyForCharacter("A")?.shift).toBe(true);
    expect(keyForCharacter("%")).toMatchObject({shift: true, key: {code: "Digit5"}});
    expect(keyForCharacter("é")).toBeNull();
});

it("reads key combinations", () => {
    expect(parseKeys("Enter", true)?.key.key).toBe("Enter");
    expect(parseKeys("shift+Tab", true)).toMatchObject({key: {key: "Tab"}, modifiers: ["Shift"]});
    expect(parseKeys("ctrl+a", true)?.modifiers).toEqual(["Meta"]);
    expect(parseKeys("cmd+A", false)).toMatchObject({key: {code: "KeyA"}, modifiers: ["Control"]});
    expect(parseKeys("ctrl+Home", true)?.modifiers).toEqual(["Control"]);
    expect(parseKeys("+", true)?.key.key).toBe("+");
    expect(parseKeys("banana", true)).toBeNull();
    expect(parseKeys("banana+a", true)).toBeNull();
});

it("names editing commands on macOS", () => {
    const command = (keys: string) => {
        const parsed = parseKeys(keys, true)!;
        return macEditingCommand(parsed.key, parsed.modifiers);
    };
    expect(command("ctrl+a")).toBe("selectAll");
    expect(command("cmd+shift+z")).toBe("redo");
    expect(command("a")).toBeUndefined();
});

/** What ends up in a field after these keys */
const typed = (keys: Array<{key: string}>) => keys.reduce((text, {key}) => (key === "Backspace" ? text.slice(0, -1) : text + key), "");

it("makes typing slips and corrects every one of them", () => {
    const text = "The quick brown fox jumps over the lazy dog, then stops for a moment to look around.";
    let slips = 0;
    for (let run = 0; run < 300; run++) {
        const keys = typingPlan(text);
        expect(typed(keys)).toBe(text);
        slips += keys.filter(({key}) => key === "Backspace").length;
    }

    // About one slip in thirty letters
    expect(slips / 300).toBeGreaterThan(0.8);
    expect(slips / 300).toBeLessThan(6);
});

it("notices a slip after a pause, sometimes a few letters late, and never deletes into the word before", () => {
    // Slips every time it can, and always carries on for a while
    const keys = typingPlan("planet earth", {random: () => 0});
    expect(typed(keys)).toBe("planet earth");
    const first = keys.findIndex(({key}) => key === "Backspace");
    expect(keys[first]!.delay).toBeGreaterThanOrEqual(220);
    // A wrong key is a neighbor of the right one
    expect("ol").toContain(keys[0]!.key);
    // Deleting stops at the letter that went wrong
    let length = 0;
    for (const {key} of keys) {
        length += key === "Backspace" ? -1 : 1;
        expect(length).toBeGreaterThanOrEqual(0);
    }
});

it("types short texts, and everything when asked, without slips", () => {
    for (let run = 0; run < 200; run++) {
        expect(typingPlan("a1b2c").some(({key}) => key === "Backspace")).toBe(false);
        expect(typingPlan("the quick brown fox jumps", {mistakes: false}).map(({key}) => key)
            .join("")).toBe("the quick brown fox jumps");
    }
});

it("sometimes reaches past a far target and settles back on it", () => {
    const [from, to] = [{x: 100, y: 100}, {x: 900, y: 500}];
    let overshoots = 0;
    for (let run = 0; run < 300; run++) {
        const path = mousePath(from, to);
        const farthest = Math.max(...path.map((point) => Math.hypot(point.x - from.x, point.y - from.y)));
        if (farthest > Math.hypot(800, 400) + 3)
            overshoots++;

        expect(path.at(-1)).toMatchObject(to);
        expect(farthest).toBeLessThan(Math.hypot(800, 400) + 25);
    }

    expect(overshoots).toBeGreaterThan(40);
    expect(overshoots).toBeLessThan(180);
});

/** Random numbers from a list, then a steady 0.5, which never starts a slip */
const scripted = (...values: number[]) => () => values.shift() ?? 0.5;

it("leaves out a letter, types on, then deletes back to it and starts again", () => {
    // A slip at the first letter, of the kind that leaves it out, noticed three characters later
    const keys = typingPlan("This is a cat", {random: scripted(0, 0.8, 0.99)}).map(({key}) => key);
    expect(keys.slice(0, 10)).toEqual(["h", "i", "s", "Backspace", "Backspace", "Backspace", "T", "h", "i", "s"]);
    expect(typed(keys.map((key) => ({key})))).toBe("This is a cat");
});

it("swaps two letters, or doubles one, and puts it right", () => {
    const swapped = typingPlan("planet earth", {random: scripted(0, 0.6, 0.9)}).map(({key}) => key);
    expect(swapped.slice(0, 6)).toEqual(["l", "p", "Backspace", "Backspace", "p", "l"]);
    const doubled = typingPlan("planet earth", {random: scripted(0, 0.95, 0.9)}).map(({key}) => key);
    expect(doubled.slice(0, 5)).toEqual(["p", "p", "Backspace", "Backspace", "p"]);
});

it("sometimes scrolls a little too far and comes back to the same place", () => {
    let overshoots = 0;
    for (let run = 0; run < 300; run++) {
        const ticks = scrollTicks(900);
        expect(ticks.reduce((total, tick) => total + tick.delta, 0)).toBe(900);
        if (ticks.some((tick) => tick.delta < 0))
            overshoots++;
    }

    expect(overshoots).toBeGreaterThan(30);
    expect(overshoots).toBeLessThan(150);
    expect(scrollTicks(200).every((tick) => tick.delta > 0)).toBe(true);
});

it("tells a page that changed from one that only blinked", () => {
    const page = Buffer.alloc(4000, 200);
    const blink = Buffer.from(page);
    blink.fill(0, 100, 104);
    const moved = Buffer.from(page);
    moved.fill(0, 0, 400);

    expect(looksTheSame(page, Buffer.from(page))).toBe(true);
    expect(looksTheSame(page, blink)).toBe(true);
    expect(looksTheSame(page, moved)).toBe(false);
    expect(looksTheSame(page, undefined)).toBe(false);
    expect(looksTheSame(page, Buffer.alloc(10))).toBe(false);
});
