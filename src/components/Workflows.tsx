import {useEffect, useRef, useState} from "react";
import classNames from "classnames";
import {newStep, templates} from "../lib/templates.ts";
import {
    type Effort, findProblem, isStepInput, leavesComputer, maxAnswerTokens, maxCondition, maxSteps, pageInput, requestInput, sortSteps,
    supportedOptions, type Workflow, type WorkflowStep
} from "../../shared/workflow.ts";
import {type ProviderId, providerIds, type SettingsInfo, type SidebarApi, type SidebarUiState, type StepRun, type WorkflowRun} from "../../shared/types.ts";
import {nextPosition, placeBelow} from "../lib/layout.ts";
import {type Selection, WorkflowCanvas} from "./WorkflowCanvas.tsx";
import {Icon} from "./Icon.tsx";
import {Markdown} from "./Markdown.tsx";
import {Message, Request} from "./Message.tsx";
import {SaveExample} from "./SaveExample.tsx";
import "./Models.css";
import "./Workflows.css";
import type {Remote} from "../lib/ui.ts";
import type {TeachInfo} from "../../shared/teach.ts";

type Api = Remote<SidebarApi>;

const providerNames: Record<ProviderId, string> = {
    anthropic: "Anthropic", openai: "OpenAI", downloaded: "Downloaded", trained: "Trained by you", local: "On this computer", remote: "Your own server"
};

const effortNames: Record<Effort, string> = {low: "Low", medium: "Medium", high: "High", xhigh: "Very high", max: "Maximum"};
/** The hosted providers that a step can add by entering a key */
const keyProviders = ["anthropic", "openai"] as const;

export function Workflows({state, api, onOpenSettings}: {state: SidebarUiState, api: Api, onOpenSettings(provider?: ProviderId): void}) {
    const [draft, setDraft] = useState<Workflow | null>(null);
    const {run, list} = state.workflows;
    const needsRoom = run != null || draft != null;

    // The drawing needs more room than a chat, so the sidebar grows while a workflow is open
    useEffect(() => void api.setWide(needsRoom), [needsRoom]);
    useEffect(() => () => void api.setWide(false), []);

    if (run != null)
        return <RunView run={run} settings={state.settings} api={api} />;
    if (draft != null)
        return <Editor
            workflow={draft}
            settings={state.settings}
            teach={state.teach}
            api={api}
            onClose={() => setDraft(null)}
            onAddKey={onOpenSettings}
        />;

    return <div className="workflows">
        {list.map((workflow) => <button key={workflow.id} className="workflowRow" onClick={() => setDraft(workflow)}>
            <strong>{workflow.name.trim() || "Untitled workflow"}</strong>
            <small>{workflow.steps.map((step, index) => step.name || `Step ${index + 1}`).join(", ")}</small>
        </button>)}

        <h2>{list.length === 0 ? "Chain models together. Start with one of these:" : "New workflow"}</h2>
        {templates.map((template) => <button
            key={template.name}
            className="workflowRow"
            onClick={() => {
                const workflow = template.create(state.settings);
                void api.saveWorkflow(JSON.stringify(workflow));
                setDraft(workflow);
            }}
        >
            <strong>{template.name}</strong>
            <small>{template.description}</small>
        </button>)}
        {state.settings.activeProvider == null && <p className="quiet">
            Steps need a model. <button className="linkButton" onClick={() => onOpenSettings()}>Connect one in Settings</button>, or download one under Models.
        </p>}
    </div>;
}

function Editor({workflow: initial, settings, teach, api, onClose, onAddKey}: {
    workflow: Workflow, settings: SettingsInfo, teach: TeachInfo, api: Api, onClose(): void, onAddKey(provider: ProviderId): void
}) {
    const [workflow, setWorkflow] = useState(initial);
    const [selection, setSelection] = useState<Selection>({kind: "step", id: initial.steps[0]!.id});
    const [text, setText] = useState("");
    const [fileName, setFileName] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const latest = useRef(workflow);

    const change = (next: Workflow) => {
        latest.current = next;
        setWorkflow(next);
        setError(null);
    };

    const isDeleted = useRef(false);
    const save = async () => {
        if (!isDeleted.current)
            await api.saveWorkflow(JSON.stringify(latest.current));
    };

    // Saves shortly after the last change, and right away when the editor closes
    useEffect(() => {
        const timer = setTimeout(() => void save(), 400);
        return () => clearTimeout(timer);
    }, [workflow]);
    useEffect(() => () => void save(), []);

    const changeStep = (id: string, values: Partial<WorkflowStep>) => (
        change({...workflow, steps: workflow.steps.map((step) => (step.id === id ? {...step, ...values} : step))})
    );
    const nameOf = (id: string) => inputName(id, workflow).replace(/^Result of /, "");

    /** Draws an arrow. Steps are kept in an order where every arrow points forward, so an arrow can't close a circle */
    const connect = (from: string, to: string) => {
        const target = workflow.steps.find((step) => step.id === to);
        if (target == null || target.inputs.includes(from))
            return;
        if (from === pageInput && target.kind === "browse")
            return setError("A step that uses the browser looks at the page by itself, so it can't take the picture too.");

        // A step that gets its first arrow from another step moves under that step
        const position = isStepInput(from) && !target.inputs.some(isStepInput) ? placeBelow(workflow, from, to) : null;
        const steps = sortSteps(workflow.steps.map((step) => (
            step === target ? {...step, inputs: [...step.inputs, from], ...(position == null ? {} : {position})} : step
        )));
        if (steps == null)
            return setError("That arrow would make a circle. A workflow goes forward only.");

        change({...workflow, steps});
        setSelection(isStepInput(from) ? {kind: "arrow", from, to} : selection);
    };
    const disconnect = (from: string, to: string) => {
        change({
            ...workflow,
            steps: workflow.steps.map((step) => {
                if (step.id !== to)
                    return step;

                const {[from]: _removed, ...conditions} = step.conditions;
                return {...step, inputs: step.inputs.filter((input) => input !== from), conditions};
            })
        });
        setSelection(null);
    };
    const removeStep = (id: string) => {
        change({
            ...workflow,
            steps: workflow.steps.filter((step) => step.id !== id).map((step) => {
                const {[id]: _removed, ...conditions} = step.conditions;
                return {...step, inputs: step.inputs.filter((input) => input !== id), conditions};
            })
        });
        setSelection(null);
    };

    const usesText = workflow.steps.some((step) => step.inputs.includes(requestInput));
    const problem = findProblem(workflow, settings);
    const selectedStep = selection?.kind === "step" ? workflow.steps.find((step) => step.id === selection.id) : undefined;
    const arrowTarget = selection?.kind === "arrow" ? workflow.steps.find((step) => step.id === selection.to && step.inputs.includes(selection.from)) : undefined;

    const start = async () => {
        await save();
        const result = await api.runWorkflow(workflow.id, text);
        if (!result.ok)
            setError(result.error);
    };

    const attach = async () => {
        const result = await api.pickFile();
        if (!result.ok)
            setError(result.error);
        else if (result.value != null) {
            setText(result.value.text);
            setFileName(result.value.name);
            setError(null);
        }
    };

    return <>
        <div className="editorTop designerTop">
            <button
                className="iconButton"
                title="All workflows"
                aria-label="All workflows"
                onClick={() => void save().then(onClose)}
            >
                <Icon name="back" />
            </button>
            <input
                className="titleInput"
                value={workflow.name}
                aria-label="Workflow name"
                maxLength={200}
                onChange={(event) => change({...workflow, name: event.target.value})}
            />
            <button
                className="secondary addStep"
                disabled={workflow.steps.length >= maxSteps}
                onClick={() => {
                    const step = newStep(settings, [], {position: nextPosition(workflow)});
                    change({...workflow, steps: [...workflow.steps, step]});
                    setSelection({kind: "step", id: step.id});
                }}
            >
                <Icon name="plus" /> Add step
            </button>
            <button
                className="iconButton"
                title="Delete workflow"
                aria-label="Delete workflow"
                onClick={() => {
                    if (!window.confirm(`Delete “${workflow.name}”?`))
                        return;

                    isDeleted.current = true;
                    void api.removeWorkflow(workflow.id).then(onClose);
                }}
            >
                <Icon name="trash" />
            </button>
        </div>

        <div className="designer">
            <WorkflowCanvas
                workflow={workflow}
                settings={settings}
                selection={selection}
                onSelect={setSelection}
                onMove={(id, position) => changeStep(id, {position})}
                onConnect={connect}
            />
            <div className="inspector">
                {selectedStep != null && <StepPanel
                    key={selectedStep.id}
                    step={selectedStep}
                    index={workflow.steps.indexOf(selectedStep)}
                    workflow={workflow}
                    settings={settings}
                    teach={teach}
                    canRemove={workflow.steps.length > 1}
                    onChange={(values) => changeStep(selectedStep.id, values)}
                    onRemove={() => removeStep(selectedStep.id)}
                    onDisconnect={(from) => disconnect(from, selectedStep.id)}
                    onAddKey={(provider) => void save().then(() => onAddKey(provider))}
                />}
                {selection?.kind === "arrow" && arrowTarget != null && <ArrowPanel
                    key={`${selection.from} ${selection.to}`}
                    from={nameOf(selection.from)}
                    to={nameOf(selection.to)}
                    condition={arrowTarget.conditions[selection.from] ?? ""}
                    canHaveCondition={isStepInput(selection.from)}
                    onChange={(condition) => {
                        const {[selection.from]: _old, ...others} = arrowTarget.conditions;
                        changeStep(arrowTarget.id, {conditions: condition === "" ? others : {...others, [selection.from]: condition}});
                    }}
                    onRemove={() => disconnect(selection.from, selection.to)}
                />}
                {selectedStep == null && arrowTarget == null && <div className="quiet inspectorHelp">
                    <p>Every box is a step with its own model. An arrow gives a step the result of the one before it.</p>
                    <p>Drag a box to move it. Drag from the dot under a box to another box to draw an arrow.</p>
                    <p>Click an arrow to say when it should be followed, such as “the customer asks for a refund”.</p>
                </div>}
            </div>
        </div>

        <div className="runBar">
            {usesText && <>
                <textarea
                    value={text}
                    rows={2}
                    aria-label="Your text"
                    placeholder="Your text for the steps that get it"
                    maxLength={180_000}
                    onChange={(event) => {
                        setText(event.target.value);
                        setFileName(null);
                    }}
                />
                {fileName != null && <small className="quiet">From {fileName}</small>}
            </>}
            {(error ?? problem) != null && <p className="formError" role="alert">{error ?? problem}</p>}
            <div className="formButtons">
                <button className="primary" disabled={problem != null || (usesText && text.trim() === "")} onClick={() => void start()}>Run</button>
                {usesText && <button className="secondary" onClick={() => void attach()}>Use a text file</button>}
            </div>
        </div>
    </>;
}

/** The condition on an arrow: when the step it points to should run */
function ArrowPanel({from, to, condition, canHaveCondition, onChange, onRemove}: {
    from: string, to: string, condition: string, canHaveCondition: boolean, onChange(condition: string): void, onRemove(): void
}) {
    return <section className="stepCard" aria-label={`Arrow from ${from} to ${to}`}>
        <div className="stepHeader"><strong>From “{from}” to “{to}”</strong></div>
        <div className="stepForm">
            {canHaveCondition
                ? <label>
                    Follow this arrow when
                    <textarea
                        rows={4}
                        value={condition}
                        maxLength={maxCondition}
                        placeholder="Leave empty to always follow it. Or say when, such as: the customer asks for a refund"
                        onChange={(event) => onChange(event.target.value)}
                    />
                    <small>
                        When “{from}” is done, its model checks its result against this. If it doesn't fit, “{to}” gets nothing from this
                        arrow, and is left out when no other arrow leads to it.
                    </small>
                </label>
                : <p className="quiet">“{to}” gets {from === "Your text" ? "your text" : "a picture of the open page"} from this arrow.</p>}
            <div className="stepButtons">
                <button className="secondary" onClick={onRemove}>Remove arrow</button>
            </div>
        </div>
    </section>;
}

function inputName(input: string, workflow: Workflow) {
    if (input === requestInput)
        return "Your text";
    if (input === pageInput)
        return "A picture of the open page";

    const index = workflow.steps.findIndex((step) => step.id === input);
    return `Result of ${workflow.steps[index]?.name || `step ${index + 1}`}`;
}

/** Says in plain words where a step's data goes */
function Destination({step, workflow, settings}: {step: WorkflowStep, workflow: Workflow, settings: SettingsInfo}) {
    if (step.provider == null || step.model === "")
        return null;

    const {baseUrl} = settings.providers[step.provider];
    if (!leavesComputer(step.provider, baseUrl, step.model))
        return <p className="destination">Stays on this computer</p>;

    const seen = [
        ...step.inputs.map((input) => inputName(input, workflow)),
        ...(step.kind === "browse" ? ["pictures of the pages it uses", "names of your open tabs"] : []),
        ...(step.lookup ? ["Passages from your documents"] : [])
    ].map((name, index) => (index === 0 ? name : name[0]!.toLowerCase() + name.slice(1)));
    const target = step.provider === "local" ? "a server outside this computer" : providerNames[step.provider].replace("Your own", "your own");
    return <p className="destination leaves">Sent to {target}: {seen.join(", ") || "nothing yet"}</p>;
}

/** How the step's model should work. Only the settings that model takes are shown */
function ModelSettings({step, settings, onChange}: {
    step: WorkflowStep, settings: SettingsInfo, onChange(values: Partial<WorkflowStep>): void
}) {
    if (step.provider == null || step.model === "")
        return null;

    const {efforts, temperature} = supportedOptions(step.provider, step.model, settings);
    const set = (values: WorkflowStep["options"]) => {
        const options = {...step.options, ...values};
        // A setting that's cleared goes back to the model's own default
        onChange({options: Object.fromEntries(Object.entries(options).filter(([, value]) => value != null && !Number.isNaN(value)))});
    };
    const number = (text: string) => (text.trim() === "" ? undefined : Number(text));

    return <fieldset className="modelSettings">
        <legend>Model settings</legend>
        {efforts.length > 0 && <label>
            How hard it thinks
            <select
                value={step.options.effort ?? ""}
                onChange={(event) => set({effort: (event.target.value || undefined) as Effort | undefined})}
            >
                <option value="">The model's default</option>
                {efforts.map((effort) => <option key={effort} value={effort}>{effortNames[effort]}</option>)}
            </select>
        </label>}
        <label>
            Longest answer, in tokens
            <input
                type="number"
                min={16}
                max={maxAnswerTokens}
                step={1}
                value={step.options.maxTokens ?? ""}
                placeholder="The model's default"
                onChange={(event) => set({maxTokens: number(event.target.value)})}
            />
        </label>
        {temperature && <label>
            Temperature, from 0 (steady) to 2 (varied)
            <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={step.options.temperature ?? ""}
                placeholder="The model's default"
                onChange={(event) => set({temperature: number(event.target.value)})}
            />
        </label>}
    </fieldset>;
}

/** Everything about one step: its model and settings, what it's told to do, and what its arrows bring it */
function StepPanel({step, index, workflow, settings, teach, canRemove, onChange, onRemove, onDisconnect, onAddKey}: {
    step: WorkflowStep, index: number, workflow: Workflow, settings: SettingsInfo, teach: TeachInfo, canRemove: boolean,
    onChange(values: Partial<WorkflowStep>): void, onRemove(): void, onDisconnect(from: string): void, onAddKey(provider: ProviderId): void
}) {
    const label = step.name || `Step ${index + 1}`;
    const isMissing = step.provider != null && !settings.providers[step.provider].models.includes(step.model);

    return <section className="stepCard open" aria-label={label}>
        <div className="stepHeader"><strong>{label}</strong></div>
        <Destination step={step} workflow={workflow} settings={settings} />

        <div className="stepForm">
            <label>
                Name
                <input
                    value={step.name}
                    maxLength={200}
                    placeholder={`Step ${index + 1}`}
                    onChange={(event) => onChange({name: event.target.value})}
                />
            </label>
            <label>
                What it does
                <select
                    value={step.kind}
                    onChange={(event) => onChange(event.target.value === "browse"
                        ? {kind: "browse", inputs: step.inputs.filter((input) => input !== pageInput)}
                        : {kind: "read"})}
                >
                    <option value="read">Works on its inputs</option>
                    <option value="browse">Uses the browser</option>
                </select>
            </label>
            <label>
                Model
                <select
                    value={step.provider == null ? "" : `${step.provider} ${step.model}`}
                    onChange={(event) => {
                        const [provider, ...model] = event.target.value.split(" ");
                        onChange({provider: provider as ProviderId, model: model.join(" ")});
                    }}
                >
                    {step.provider == null && <option value="" disabled>Pick a model</option>}
                    {isMissing && <option value={`${step.provider} ${step.model}`}>{step.model} (not available)</option>}
                    {providerIds.filter((id) => settings.providers[id].connected).map((id) => <optgroup key={id} label={providerNames[id]}>
                        {settings.providers[id].models.map((model) => <option key={model} value={`${id} ${model}`}>{model}</option>)}
                    </optgroup>)}
                </select>
            </label>
            {keyProviders.some((id) => !settings.providers[id].connected) && <p className="quiet addKey">
                To use a hosted model here:
                {keyProviders.filter((id) => !settings.providers[id].connected).map((id) => <button
                    key={id}
                    className="linkButton"
                    onClick={() => onAddKey(id)}
                >
                    Add an {providerNames[id]} key
                </button>)}
            </p>}
            <ModelSettings step={step} settings={settings} onChange={onChange} />
            <label>
                Instructions
                <textarea
                    rows={5}
                    value={step.instructions}
                    maxLength={20_000}
                    onChange={(event) => onChange({instructions: event.target.value})}
                />
            </label>
            <fieldset>
                <legend>What it gets</legend>
                {step.inputs.length === 0 && <p className="quiet">Nothing yet. Drag an arrow to this step from “Your text”, “The open page” or another step.</p>}
                {step.inputs.map((input) => <div key={input} className="inputRow">
                    <span>
                        {inputName(input, workflow)}
                        {step.conditions[input] != null && <small> when: {step.conditions[input]}</small>}
                    </span>
                    <button className="textButton" aria-label={`Remove ${inputName(input, workflow)}`} onClick={() => onDisconnect(input)}>Remove</button>
                </div>)}
            </fieldset>
            <fieldset>
                <legend>What it knows</legend>
                {teach.skills.length === 0 && teach.documents.length === 0 && <p className="quiet">
                    Add skills and documents under Teach, and they can be turned on here.
                </p>}
                {teach.skills.map((skill) => <label key={skill.id} className="check">
                    <input
                        type="checkbox"
                        checked={step.skills.includes(skill.id)}
                        onChange={(event) => onChange({
                            skills: event.target.checked ? [...step.skills, skill.id] : step.skills.filter((other) => other !== skill.id)
                        })}
                    />
                    Skill: {skill.name}
                </label>)}
                {teach.documents.length > 0 && <label className="check">
                    <input type="checkbox" checked={step.lookup} onChange={(event) => onChange({lookup: event.target.checked})} />
                    Look things up in my documents
                </label>}
            </fieldset>
            <fieldset>
                <legend>Afterwards</legend>
                <label className="check">
                    <input type="checkbox" checked={step.review} onChange={(event) => onChange({review: event.target.checked})} />
                    Let me check the result before it goes on
                </label>
                <label className="check">
                    <input type="checkbox" checked={step.mask} onChange={(event) => onChange({mask: event.target.checked})} />
                    Also mask emails, phone, card and ID numbers
                </label>
            </fieldset>
            <div className="stepButtons">
                <button className="iconButton" title="Remove step" aria-label="Remove step" disabled={!canRemove} onClick={onRemove}>
                    <Icon name="trash" />
                </button>
            </div>
        </div>
    </section>;
}

const runTitles: Record<WorkflowRun["status"], string> = {running: "Running", done: "Finished", failed: "Didn't finish", stopped: "Stopped"};

function RunView({run, settings, api}: {run: WorkflowRun, settings: SettingsInfo, api: Api}) {
    const {workflow} = run;
    const [selection, setSelection] = useState<Selection>(null);

    return <>
        <div className="editorTop designerTop">
            <h2 className="runTitle">{workflow.name}<small>{runTitles[run.status]}</small></h2>
        </div>
        <div className="designer">
            <WorkflowCanvas workflow={workflow} settings={settings} selection={selection} onSelect={setSelection} run={run.steps} />
            <div className="inspector">
                <ol className="steps">
                    {workflow.steps.map((step, index) => <li key={step.id}>
                        <StepResult
                            step={step}
                            index={index}
                            result={run.steps[index]!}
                            workflow={workflow}
                            settings={settings}
                            api={api}
                            isLast={index === workflow.steps.length - 1}
                            isSelected={selection?.kind === "step" && selection.id === step.id}
                        />
                    </li>)}
                </ol>
            </div>
        </div>
        <div className="runBar">
            <div className="formButtons">
                {run.status === "running"
                    ? <button className="primary" onClick={() => void api.stopWorkflow()}>Stop</button>
                    : <button className="primary" onClick={() => void api.closeRun()}>Close</button>}
            </div>
        </div>
    </>;
}

function StepResult({step, index, result, workflow, settings, api, isLast, isSelected}: {
    step: WorkflowStep, index: number, result: StepRun, workflow: Workflow, settings: SettingsInfo, api: Api, isLast: boolean,
    isSelected: boolean
}) {
    const ref = useRef<HTMLElement>(null);
    const [isOpenByHand, setIsOpen] = useState(isLast);
    // Picking a step on the drawing shows its result
    const isOpen = isOpenByHand || isSelected;
    const isActive = result.status === "review" || result.pending != null;
    const label = step.name || `Step ${index + 1}`;

    useEffect(() => {
        if (isActive || isSelected)
            ref.current?.scrollIntoView({block: "nearest"});
    }, [isActive, isSelected]);

    return <section ref={ref} className={classNames("stepCard", isActive && "active")} aria-label={label}>
        <button className="stepHeader" aria-expanded={isOpen} disabled={result.status !== "done"} onClick={() => setIsOpen(!isOpen)}>
            <span className={classNames("action", result.status === "done" ? "done" : result.status === "failed" && "failed")}>
                {result.status === "running" && <span className="spinner" />}
                {result.status === "done" && <Icon name="check" />}
                {result.status === "failed" && <Icon name="close" />}
            </span>
            <strong>{label}</strong>
            <small>{{waiting: "Waiting", running: "Working", review: "Your turn", done: isOpen ? "Hide" : "Show", failed: "Failed", skipped: result.followed == null ? "Skipped" : "Not needed"}[result.status]}</small>
        </button>
        <Destination step={step} workflow={workflow} settings={settings} />

        {result.status === "running" && result.items.length > 0 && <div className="stepLog">
            {result.items.slice(-6).map((item) => <Message key={item.id} item={item} onLink={(url) => void api.openLink(url)} />)}
        </div>}
        {result.pending != null && <Request
            key={result.pending.id}
            request={result.pending}
            onRespond={(answer) => void api.respondToStep(step.id, result.pending!.id, answer)}
        />}
        {result.status === "review" && <Review text={result.text} onApprove={(text) => void api.approveStep(step.id, text)} />}
        {result.status === "failed" && <p className="formError">{result.text}</p>}
        {result.status === "done" && isOpen && <div className="stepOutput">
            <Markdown text={result.text} onLink={(url) => void api.openLink(url)} />
            <CopyButton text={result.text} />
            <SaveExample key={result.text} answer={result.text} onSave={(answer) => api.saveStepExample(step.id, answer)} />
        </div>}
    </section>;
}

function Review({text: initial, onApprove}: {text: string, onApprove(text: string): void}) {
    const [text, setText] = useState(initial);

    return <div className="review">
        <p>Check this. Nothing goes to later steps until you continue.</p>
        <textarea rows={10} value={text} aria-label="Result to check" maxLength={190_000} onChange={(event) => setText(event.target.value)} />
        <button className="primary" disabled={text.trim() === ""} onClick={() => onApprove(text)}>Continue</button>
    </div>;
}

function CopyButton({text}: {text: string}) {
    const [isCopied, setIsCopied] = useState(false);

    return <button
        className="textButton"
        onClick={() => void navigator.clipboard.writeText(text).then(() => {
            setIsCopied(true);
            setTimeout(() => setIsCopied(false), 1500);
        })}
    >
        {isCopied ? "Copied" : "Copy"}
    </button>;
}
