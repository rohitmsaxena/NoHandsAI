// Timing and movement that follow how people use a mouse and keyboard. Pure functions, so they can be tested.

export type Point = {x: number, y: number};
export type TimedPoint = Point & {delay: number};
type Random = () => number;

const between = (random: Random, min: number, max: number) => min + (random() * (max - min));

/**
 * Points along a slightly curved path that speeds up and then slows down near the target.
 * Longer distances take longer, but less than proportionally (Fitts's law).
 */
export function mousePath(from: Point, to: Point, random: Random = Math.random): TimedPoint[] {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 1)
        return [{...to, delay: 0}];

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

/** Splits a scroll into wheel ticks that slow down towards the end */
export function scrollTicks(distance: number, random: Random = Math.random): Array<{delta: number, delay: number}> {
    const count = Math.max(1, Math.round(Math.abs(distance) / 60));
    let sent = 0;

    return Array.from({length: count}, (_, index) => {
        const target = Math.round(distance * ((index + 1) / count));
        const delta = target - sent;
        sent = target;
        return {delta, delay: between(random, 18, 34) + ((index / count) * 35)};
    });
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
