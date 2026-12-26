import {type PointerEvent as ReactPointerEvent, useRef, useState} from "react";
import classNames from "classnames";
import {isStepInput, leavesComputer, pageInput, requestInput, type Workflow, type WorkflowStep} from "../../shared/workflow.ts";
import {layoutSteps, type Point} from "../lib/layout.ts";
import {Icon} from "./Icon.tsx";
import type {SettingsInfo, StepRun} from "../../shared/types.ts";

type Box = Point & {width: number, height: number};

/** What's picked on the canvas: a step, or the arrow between two things */
export type Selection = {kind: "step", id: string} | {kind: "arrow", from: string, to: string} | null;

const nodeSize = {width: 196, height: 62};
const sourceSize = {width: 132, height: 32};
const sources = [
    {id: requestInput, name: "Your text", x: 16, y: 14},
    {id: pageInput, name: "The open page", x: 164, y: 14}
] as const;
const shorten = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

/**
 * The workflow as a drawing: every model is a box, and an arrow shows what a step gets. The label on an arrow is the condition
 * for following it. While editing, boxes can be dragged and arrows drawn from the dot under a box. During a run, the boxes show
 * how far each step is, and arrows that weren't followed fade.
 */
export function WorkflowCanvas({workflow, settings, selection, onSelect, onMove, onConnect, run}: {
    workflow: Workflow, settings: SettingsInfo, selection: Selection, onSelect(selection: Selection): void,
    onMove?(id: string, position: Point): void, onConnect?(from: string, to: string): void, run?: StepRun[]
}) {
    const ref = useRef<HTMLDivElement>(null);
    const [drag, setDrag] = useState<{id: string, offset: Point, moved: boolean} | null>(null);
    const [link, setLink] = useState<{from: string, to: Point} | null>(null);
    /** A press that moved a box isn't a click on it */
    const wasDragged = useRef(false);
    const places = layoutSteps(workflow);
    const isEditing = onMove != null;

    const boxOf = (id: string): Box | null => {
        const source = sources.find((item) => item.id === id);
        if (source != null)
            return {x: source.x, y: source.y, ...sourceSize};

        return places[id] == null ? null : {...places[id], ...nodeSize};
    };
    const pointer = (event: ReactPointerEvent): Point => {
        const bounds = ref.current!.getBoundingClientRect();
        return {x: event.clientX - bounds.left + ref.current!.scrollLeft, y: event.clientY - bounds.top + ref.current!.scrollTop};
    };

    const arrows = workflow.steps.flatMap((step) => step.inputs.flatMap((input) => {
        const [from, to] = [boxOf(input), boxOf(step.id)];
        if (from == null || to == null)
            return [];

        const start = {x: from.x + (from.width / 2), y: from.y + from.height};
        const end = {x: to.x + (to.width / 2), y: to.y - 5};
        const bend = Math.max(26, Math.abs(end.y - start.y) / 2);
        const result = run?.find((item) => item.stepId === input);
        return [{
            from: input, to: step.id, condition: step.conditions[input] ?? "",
            path: `M ${start.x} ${start.y} C ${start.x} ${start.y + bend}, ${end.x} ${end.y - bend}, ${end.x} ${end.y}`,
            middle: {x: (start.x + end.x) / 2, y: (start.y + end.y) / 2},
            // During a run: an arrow from a finished step that wasn't followed
            isIdle: result?.followed != null && !result.followed.includes(step.id),
            isTaken: result?.followed?.includes(step.id) === true
        }];
    }));
    const linkBox = link == null ? null : boxOf(link.from);
    const linkStart = linkBox == null ? null : {x: linkBox.x + (linkBox.width / 2), y: linkBox.y + linkBox.height};
    const width = Math.max(340, ...Object.values(places).map((place) => place.x + nodeSize.width + 24));
    const height = Math.max(260, ...Object.values(places).map((place) => place.y + nodeSize.height + 40));

    return <div
        ref={ref}
        className={classNames("canvas", isEditing && "editing")}
        onPointerMove={(event) => {
            const at = pointer(event);
            if (drag != null) {
                const position = {x: Math.max(0, Math.round(at.x - drag.offset.x)), y: Math.max(52, Math.round(at.y - drag.offset.y))};
                const from = places[drag.id]!;
                if (drag.moved || Math.hypot(position.x - from.x, position.y - from.y) > 4) {
                    wasDragged.current = true;
                    setDrag({...drag, moved: true});
                    onMove?.(drag.id, position);
                }
            } else if (link != null)
                setLink({...link, to: at});
        }}
        onPointerUp={(event) => {
            if (link != null) {
                const target = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-step]")
                    ?.getAttribute("data-step");
                if (target != null && target !== link.from)
                    onConnect?.(link.from, target);
            }

            setDrag(null);
            setLink(null);
        }}
        onPointerLeave={() => {
            setDrag(null);
            setLink(null);
        }}
        onClick={(event) => event.target === event.currentTarget && onSelect(null)}
    >
        <svg className="arrows" width={width} height={height} aria-hidden="true">
            <defs>
                {["", "selected", "idle", "taken"].map((kind) => <marker
                    key={kind}
                    id={`arrowhead${kind}`}
                    className={classNames("arrowhead", kind)}
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerUnits="userSpaceOnUse"
                    markerWidth="11"
                    markerHeight="11"
                    orient="auto"
                >
                    <path d="M 0 0 L 10 5 L 0 10 z" />
                </marker>)}
            </defs>
            {arrows.map((arrow) => {
                const isSelected = selection?.kind === "arrow" && selection.from === arrow.from && selection.to === arrow.to;
                const kind = isSelected ? "selected" : arrow.isIdle ? "idle" : arrow.isTaken ? "taken" : "";
                return <g key={`${arrow.from} ${arrow.to}`}>
                    <path
                        className={classNames("arrow", kind, arrow.condition !== "" && "conditional")}
                        d={arrow.path}
                        markerEnd={`url(#arrowhead${kind})`}
                    />
                    <path className="arrowHit" d={arrow.path} onClick={() => onSelect({kind: "arrow", from: arrow.from, to: arrow.to})} />
                </g>;
            })}
            {linkStart != null && <path className="arrow selected" d={`M ${linkStart.x} ${linkStart.y} L ${link!.to.x} ${link!.to.y}`} />}
        </svg>

        {arrows.filter((arrow) => isStepInput(arrow.from)).map((arrow) => {
            const isSelected = selection?.kind === "arrow" && selection.from === arrow.from && selection.to === arrow.to;
            return <button
                key={`${arrow.from} ${arrow.to}`}
                className={classNames("arrowLabel", arrow.condition === "" && "always", isSelected && "selected", arrow.isIdle && "idle")}
                style={{left: arrow.middle.x, top: arrow.middle.y}}
                title={arrow.condition === "" ? "This arrow is always followed" : `Followed when: ${arrow.condition}`}
                aria-label={`Arrow from ${nameOf(workflow, arrow.from)} to ${nameOf(workflow, arrow.to)}: ${arrow.condition || "always"}`}
                onClick={() => onSelect({kind: "arrow", from: arrow.from, to: arrow.to})}
            >
                {arrow.condition === "" ? "always" : shorten(arrow.condition, 30)}
            </button>;
        })}

        {sources.map((source) => <div key={source.id} className="source" style={{left: source.x, top: source.y, ...sourceSize}}>
            {source.name}
            {isEditing && <Handle name={source.name} onStart={(event) => setLink({from: source.id, to: pointer(event)})} />}
        </div>)}

        {workflow.steps.map((step, index) => {
            const result = run?.find((item) => item.stepId === step.id);
            const isAway = step.provider != null && step.model !== "" &&
                leavesComputer(step.provider, settings.providers[step.provider].baseUrl, step.model);
            return <div
                key={step.id}
                data-step={step.id}
                className={classNames(
                    "node", selection?.kind === "step" && selection.id === step.id && "selected", isAway && "away", result?.status,
                    drag?.id === step.id && drag.moved && "dragging"
                )}
                style={{left: places[step.id]!.x, top: places[step.id]!.y, ...nodeSize}}
                onPointerDown={(event) => {
                    if (!isEditing || (event.target as Element).closest(".handle") != null)
                        return;

                    const at = pointer(event);
                    wasDragged.current = false;
                    setDrag({id: step.id, offset: {x: at.x - places[step.id]!.x, y: at.y - places[step.id]!.y}, moved: false});
                }}
            >
                <button className="nodeMain" onClick={() => !wasDragged.current && onSelect({kind: "step", id: step.id})}>
                    <span className="nodeTitle">
                        {result?.status === "running" && <span className="spinner" />}
                        {result?.status === "done" && <Icon name="check" />}
                        {result?.status === "failed" && <Icon name="close" />}
                        <strong>{step.name || `Step ${index + 1}`}</strong>
                    </span>
                    <small>{describe(step, result)}</small>
                </button>
                {isEditing && <Handle
                    name={step.name || `Step ${index + 1}`}
                    onStart={(event) => setLink({from: step.id, to: pointer(event)})}
                />}
            </div>;
        })}
        <div className="canvasSize" style={{width, height}} />
    </div>;
}

function nameOf(workflow: Workflow, id: string) {
    const index = workflow.steps.findIndex((step) => step.id === id);
    return sources.find((source) => source.id === id)?.name ?? (workflow.steps[index]?.name || `Step ${index + 1}`);
}

function describe(step: WorkflowStep, result: StepRun | undefined) {
    if (result != null && result.status !== "done" && result.status !== "waiting")
        return {running: "Working", review: "Your turn", failed: "Failed", skipped: "Not needed"}[result.status];

    return step.model === "" ? "No model yet" : step.model.split("/").at(-1)!.replace(/\.gguf$/i, "");
}

/** The dot under a box. Dragging from it to another box draws an arrow */
function Handle({name, onStart}: {name: string, onStart(event: ReactPointerEvent): void}) {
    return <span
        className="handle"
        title="Drag to another step to draw an arrow"
        aria-label={`Draw an arrow from ${name}`}
        onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onStart(event);
        }}
    />;
}
