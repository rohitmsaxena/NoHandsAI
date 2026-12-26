import {isStepInput, type Workflow} from "../../shared/workflow.ts";

export type Point = {x: number, y: number};

const firstRow = 96;
const rowGap = 140;
const columnGap = 216;

/**
 * Where every step sits. A step that was never placed goes below the steps its arrows come from, next to the others
 * at the same depth.
 */
export function layoutSteps(workflow: Workflow): Record<string, Point> {
    const depths = new Map<string, number>();
    for (const step of workflow.steps)
        depths.set(step.id, Math.max(0, ...step.inputs.filter(isStepInput).map((input) => (depths.get(input) ?? 0) + 1)));

    const taken = new Map<number, number>();
    return Object.fromEntries(workflow.steps.map((step) => {
        const depth = depths.get(step.id)!;
        const column = taken.get(depth) ?? 0;
        taken.set(depth, column + 1);
        return [step.id, step.position ?? {x: 16 + (column * columnGap), y: firstRow + (depth * rowGap)}];
    }));
}

/** A free place for a new step: under everything else */
export function nextPosition(workflow: Workflow): Point {
    const places = Object.values(layoutSteps(workflow));
    return {x: 16, y: Math.max(firstRow - rowGap, ...places.map((place) => place.y)) + rowGap};
}

/**
 * A place for a step right after an arrow was drawn to it: under the step the arrow comes from, beside whatever is there
 * already. That way a fork spreads out by itself, and the labels on its arrows stay readable.
 */
export function placeBelow(workflow: Workflow, from: string, target: string): Point | null {
    const places = layoutSteps(workflow);
    const above = places[from];
    if (above == null)
        return null;

    const y = above.y + rowGap;
    for (let column = 0; ; column++) {
        const x = above.x + (column * columnGap);
        const isTaken = Object.entries(places).some(([id, place]) => (
            id !== target && Math.abs(place.x - x) < columnGap - 10 && Math.abs(place.y - y) < rowGap - 30
        ));
        if (!isTaken)
            return {x, y};
    }
}
