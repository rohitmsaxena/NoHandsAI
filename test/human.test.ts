import {expect, it} from "vitest";
import {mousePath, scrollTicks, sleep, splitCharacters, typingDelay} from "../electron/agent/human.ts";
import {keyForCharacter, macEditingCommand, parseKeys} from "../electron/agent/keys.ts";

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
