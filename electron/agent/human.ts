// Timing and movement that follow how people use a mouse and keyboard. Pure functions, so they can be tested.

export type Point = {x: number, y: number};
export type TimedPoint = Point & {delay: number};
type Random = () => number;

const between = (random: Random, min: number, max: number) => min + (random() * (max - min));

/**
 * Points along a slightly curved path that speeds up and then slows down near the target.
 * Longer distances take longer, but less than proportionally (Fitts's law).
 */
export function mousePath(from: Point, to: Point, random: Random = Math.random, mayOvershoot = true): TimedPoint[] {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 1)
        return [{...to, delay: 0}];

    // A long reach often lands a little past the target, and a second, small movement settles on it
    if (mayOvershoot && distance > 260 && random() < 0.35) {
        const past = between(random, 5, 16);
        const aside = between(random, -6, 6);
        const overshoot = {
            x: to.x + ((dx / distance) * past) - ((dy / distance) * aside),
            y: to.y + ((dy / distance) * past) + ((dx / distance) * aside)
        };
        const reach = mousePath(from, overshoot, random, false);
        const settle = mousePath(overshoot, to, random, false);
        settle[0] = {...settle[0]!, delay: settle[0]!.delay + between(random, 50, 130)};
        return [...reach, ...settle];
    }

    const duration = Math.min(1100, 90 + (105 * Math.log2((distance / 14) + 1))) * between(random, 0.85, 1.2);
    const steps = Math.max(3, Math.round(duration / 14));

    // Bend the path to one side, by up to an eighth of its length
    const bend = between(random, 0.03, 0.12) * distance * (random() < 0.5 ? -1 : 1);
    const normal = {x: -dy / distance, y: dx / distance};
    const control = (along: number, amount: number) => ({
        x: from.x + (dx * along) + (normal.x * bend * amount),
        y: from.y + (dy * along) + (normal.y * bend * amount)
    });
    const c1 = control(between(random, 0.2, 0.4), 1);
    const c2 = control(between(random, 0.6, 0.85), between(random, 0.4, 1));

    const points: TimedPoint[] = [];
    for (let step = 1; step <= steps; step++) {
        const time = step / steps;
        // Minimum-jerk easing, which matches real reaching movements
        const t = (time ** 3) * (10 - (15 * time) + (6 * time * time));
        const u = 1 - t;
        const tremor = step === steps ? 0 : Math.min(0.8, distance / 100);
        const at = (axis: "x" | "y") => (
            (u ** 3 * from[axis]) + (3 * u * u * t * c1[axis]) + (3 * u * t * t * c2[axis]) + (t ** 3 * to[axis]) +
            (between(random, -1, 1) * tremor)
        );
        points.push({x: at("x"), y: at("y"), delay: (duration / steps) * between(random, 0.8, 1.2)});
    }

    points[points.length - 1] = {...points.at(-1)!, x: to.x, y: to.y};
    return points;
}

/** Splits text into what a person sees as single characters, so an emoji isn't typed in halves */
export function splitCharacters(text: string) {
    return Array.from(new Intl.Segmenter(undefined, {granularity: "grapheme"}).segment(text.replace(/\r\n?/g, "\n")), (part) => part.segment);
}

/** Pause before the next key, in milliseconds. Long texts are typed faster, but still one character at a time */
export function typingDelay(previous: string | undefined, textLength: number, random: Random = Math.random) {
    const speed = textLength > 400 ? 0.35 : textLength > 120 ? 0.6 : 1;
    let delay = between(random, 45, 135);

    if (previous === " ")
        delay += between(random, 10, 60);
    else if (previous != null && /[.,;:!?\n]/.test(previous))
        delay += between(random, 60, 180);

    if (random() < 0.03)
        delay += between(random, 120, 320);

    return delay * speed;
}

/** The keys next to each letter on a QWERTY keyboard, which is where a slipping finger lands */
const neighbors: Record<string, string> = {
    q: "wa", w: "qes", e: "wrd", r: "etf", t: "ryg", y: "tuh", u: "yij", i: "uok", o: "ipl", p: "ol",
    a: "qsz", s: "awdx", d: "sefc", f: "drgv", g: "fthb", h: "gyjn", j: "hukm", k: "jil", l: "kop",
    z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "njk"
};

export type Keystroke = {
    /** A character to type, or the key that deletes the last one */
    key: string | "Backspace",
    delay: number
};

/**
 * The keys a person would press to type a text: one character at a time, at an uneven pace, with the odd slip. A slip is a
 * neighboring key, two letters the wrong way round, a letter or space left out, or a letter typed twice. It's noticed right away
 * or a few letters later, deleted back to where it went wrong, and typed again, so the text always ends up exact.
 */
export function typingPlan(text: string, {mistakes = true, random = Math.random}: {mistakes?: boolean, random?: Random} = {}): Keystroke[] {
    const characters = splitCharacters(text);
    const keys: Keystroke[] = [];
    // People slow down and check what they type in short, exact things like codes, so those get no slips
    const slipRate = !mistakes || characters.length < 6 ? 0 : 0.035;
    const isLetter = (character: string | undefined) => character != null && /^\p{L}$/u.test(character);
    const type = (index: number, delay = typingDelay(characters[index - 1], characters.length, random)) => (
        keys.push({key: characters[index]!, delay})
    );

    for (let index = 0; index < characters.length; index++) {
        const character = characters[index]!;
        const next = characters[index + 1];
        if ((!isLetter(character) && character !== " ") || random() >= slipRate) {
            type(index);
            continue;
        }

        // What goes wrong, and how many characters of the text it stands in for
        const near = neighbors[character.toLowerCase()];
        const kind = random();
        let wrong: string[] | null = null;
        let replaced = 1;
        if (kind < 0.5 && near != null) {
            const key = near[Math.floor(random() * near.length)]!;
            wrong = [character === character.toLowerCase() ? key : key.toUpperCase()];
        } else if (kind < 0.7 && isLetter(character) && isLetter(next) && next !== character) {
            wrong = [next!, character];
            replaced = 2;
        } else if (kind < 0.9 && next != null && next !== "\n")
            wrong = [];
        else if (isLetter(character))
            wrong = [character, character];

        if (wrong == null) {
            type(index);
            continue;
        }

        // A few more characters often go by before the slip is noticed. A missing one only shows once the next is there
        const after = index + replaced;
        const wanted = wrong.length === 0 ? 1 + Math.floor(random() * 3) : random() < 0.35 ? 1 + Math.floor(random() * 2) : 0;
        let carried = 0;
        while (carried < wanted && after + carried < characters.length && characters[after + carried] !== "\n")
            carried++;

        for (const [position, key] of wrong.entries())
            keys.push({key, delay: typingDelay(position === 0 ? characters[index - 1] : wrong[position - 1], characters.length, random)});
        for (let offset = 0; offset < carried; offset++)
            type(after + offset);

        // The pause of noticing, quick deletes back to where it went wrong, a breath, and the right characters
        const deletes = wrong.length + carried;
        for (let count = 0; count < deletes; count++)
            keys.push({key: "Backspace", delay: count === 0 ? between(random, 220, 520) : between(random, 70, 130)});
        for (let offset = 0; offset < replaced + carried; offset++)
            type(index + offset, offset === 0 ? between(random, 140, 300) : undefined);

        index += replaced + carried - 1;
    }

    return keys;
}

/**
 * Splits a scroll into wheel ticks that slow down towards the end. A long scroll sometimes goes a little too far and comes back,
 * as a hand does on a wheel or trackpad. The ticks always add up to the distance that was asked for.
 */
export function scrollTicks(distance: number, random: Random = Math.random): Array<{delta: number, delay: number}> {
    const count = Math.max(1, Math.round(Math.abs(distance) / 60));
    let sent = 0;

    const ticks = Array.from({length: count}, (_, index) => {
        const target = Math.round(distance * ((index + 1) / count));
        const delta = target - sent;
        sent = target;
        return {delta, delay: between(random, 18, 34) + ((index / count) * 35)};
    });

    if (Math.abs(distance) > 300 && random() < 0.25) {
        const extra = Math.round(between(random, 25, 70)) * Math.sign(distance);
        // Each pause comes after its tick: a moment past the place, then back
        ticks.push({delta: extra, delay: between(random, 260, 520)}, {delta: -extra, delay: between(random, 30, 60)});
    }

    return ticks;
}

/** Waits, or rejects as soon as the signal aborts */
export function sleep(milliseconds: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted)
            return reject(signal.reason);

        const onAbort = () => {
            clearTimeout(timer);
            reject(signal!.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, milliseconds);
        signal?.addEventListener("abort", onAbort, {once: true});
    });
}
