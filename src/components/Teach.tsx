import {useState} from "react";
import {type AddOn, type Example, maxSkillText, minExamplesToTrain, type Skill, type TeachInfo} from "../../shared/teach.ts";
import {formatSize, type Remote} from "../lib/ui.ts";
import {Icon} from "./Icon.tsx";
import "./Models.css";
import "./Workflows.css";
import "./Teach.css";
import type {SidebarApi} from "../../shared/types.ts";

type Api = Remote<SidebarApi>;

/**
 * Where the user makes their own model better at their work: skills it should work by, documents it can look things up in,
 * and answers they approved or corrected. None of it changes the model, and all of it stays on this computer.
 */
export function Teach({teach, api}: {teach: TeachInfo, api: Api}) {
    return <div className="models teach">
        <p className="quiet teachIntro">
            Teach the model you use how you want your work done. This works with any model, and everything here stays on this computer
            until a step or the agent uses it.
        </p>
        <Skills skills={teach.skills} api={api} />
        <Documents teach={teach} api={api} />
        <Examples teach={teach} api={api} />
        <Training teach={teach} api={api} />
    </div>;
}

function Skills({skills, api}: {skills: Skill[], api: Api}) {
    const [draft, setDraft] = useState<Skill | null>(null);
    const [error, setError] = useState<string | null>(null);

    const save = async () => {
        if (draft == null)
            return;
        if (draft.name.trim() === "" || draft.text.trim() === "")
            return setError("Give the skill a name and say what the model should do.");

        setError(await api.saveSkill(JSON.stringify(draft)) ? null : "That skill couldn't be saved.");
        setDraft(null);
    };

    return <section aria-label="Skills">
        <h2>Skills</h2>
        <p className="quiet">Know-how you write once, such as your tone or the steps of a task. Tick a skill on a workflow step, or let the agent use it.</p>
        {skills.map((skill) => <div key={skill.id} className="modelRow">
            <button className="modelName skillName" title="Change this skill" onClick={() => setDraft(skill)}>
                <span>{skill.name}</span>
                <small>{skill.description || "No description"}{skill.forAgent && ", used by the agent"}</small>
            </button>
            <button className="iconButton" title="Delete" aria-label={`Delete ${skill.name}`} onClick={() => void api.removeSkill(skill.id)}>
                <Icon name="trash" />
            </button>
        </div>)}

        {draft == null && <button
            className="secondary addStep"
            onClick={() => setDraft({id: crypto.randomUUID(), name: "", description: "", text: "", forAgent: false})}
        >
            <Icon name="plus" /> New skill
        </button>}
        {draft != null && <form
            className="stepForm skillForm"
            onSubmit={(event) => {
                event.preventDefault();
                void save();
            }}
        >
            <label>
                Skill name
                <input value={draft.name} maxLength={100} autoFocus onChange={(event) => setDraft({...draft, name: event.target.value})} />
            </label>
            <label>
                When it applies
                <input
                    value={draft.description}
                    maxLength={300}
                    placeholder="Such as: replies to customers"
                    onChange={(event) => setDraft({...draft, description: event.target.value})}
                />
            </label>
            <label>
                What the model should do
                <textarea
                    rows={7}
                    value={draft.text}
                    maxLength={maxSkillText}
                    placeholder="Write it as you would explain it to a new colleague."
                    onChange={(event) => setDraft({...draft, text: event.target.value})}
                />
            </label>
            <label className="check">
                <input type="checkbox" checked={draft.forAgent} onChange={(event) => setDraft({...draft, forAgent: event.target.checked})} />
                The agent in the chat uses this skill
            </label>
            {error != null && <p className="formError" role="alert">{error}</p>}
            <div className="formButtons">
                <button className="primary">Save skill</button>
                <button type="button" className="secondary" onClick={() => setDraft(null)}>Cancel</button>
            </div>
        </form>}
    </section>;
}

function Documents({teach, api}: {teach: TeachInfo, api: Api}) {
    const [error, setError] = useState<string | null>(null);

    return <section aria-label="Documents">
        <h2>Documents</h2>
        <p className="quiet">
            Text files the model can look things up in. For each question, only the few passages that fit are given to the model, found
            by the words they share.
        </p>
        {teach.documents.map((document) => <div key={document.id} className="modelRow">
            <div className="modelName">
                <span>{document.name}</span>
                <small>{formatSize(document.size).replace(/^1 MB$/, "under 1 MB")}, {document.passages} {document.passages === 1 ? "passage" : "passages"}</small>
            </div>
            <button className="iconButton" title="Remove" aria-label={`Remove ${document.name}`} onClick={() => void api.removeDocument(document.id)}>
                <Icon name="trash" />
            </button>
        </div>)}
        {error != null && <p className="formError" role="alert">{error}</p>}
        <button
            className="secondary addStep"
            onClick={() => void api.addDocument().then((result) => setError(result.ok ? null : result.error), () => setError("Something went wrong."))}
        >
            <Icon name="file" /> Add a text file
        </button>
        {teach.documents.length > 0 && <label className="check teachToggle">
            <input type="checkbox" checked={teach.agentLookup} onChange={(event) => void api.setAgentLookup(event.target.checked)} />
            The agent in the chat looks things up in these
        </label>}
    </section>;
}

function Examples({teach, api}: {teach: TeachInfo, api: Api}) {
    const [note, setNote] = useState<string | null>(null);
    const jobs = [...new Set(teach.examples.map((example) => example.label))];

    return <section aria-label="Examples">
        <h2>Examples</h2>
        <p className="quiet">
            Answers you marked as good, or corrected, in the chat and in workflow results. The model is shown the closest ones when it
            does the same job again, so it copies their form and style.
        </p>
        {teach.examples.length === 0 && <p className="quiet">None yet. Use “Good answer” or “Correct it” under an answer.</p>}
        {jobs.map((job) => <details key={job} className="exampleGroup">
            <summary>{job} <small>{teach.examples.filter((example) => example.label === job).length}</small></summary>
            {teach.examples.filter((example) => example.label === job).toReversed()
                .map((example) => <ExampleRow key={example.id} example={example} api={api} />)}
        </details>)}
        {teach.examples.length > 0 && <>
            <label className="check teachToggle">
                <input type="checkbox" checked={teach.useExamples} onChange={(event) => void api.setUseExamples(event.target.checked)} />
                Show the model my examples
            </label>
            <button
                className="secondary addStep"
                onClick={() => void api.exportExamples().then((result) => setNote(
                    result.ok ? (result.value > 0 ? `Saved ${result.value} ${result.value === 1 ? "example" : "examples"}.` : null) : result.error
                ))}
            >
                <Icon name="download" /> Save as a training file
            </button>
            {note != null && <p className="quiet" role="status">{note}</p>}
        </>}
    </section>;
}

function ExampleRow({example, api}: {example: Example, api: Api}) {
    return <div className="exampleRow">
        <div>
            <small>Asked{example.corrected ? ", and you corrected the answer" : ""}</small>
            <p>{example.prompt.length > 220 ? `${example.prompt.slice(0, 219)}…` : example.prompt}</p>
            <small>Good answer</small>
            <p>{example.answer.length > 320 ? `${example.answer.slice(0, 319)}…` : example.answer}</p>
        </div>
        <button className="iconButton" title="Delete" aria-label="Delete example" onClick={() => void api.removeExample(example.id)}>
            <Icon name="trash" />
        </button>
    </div>;
}

/**
 * Trains a small add-on for a model from the saved examples. The model's own files stay as they are, and the add-on can be
 * switched off or deleted.
 */
function Training({teach, api}: {teach: TeachInfo, api: Api}) {
    const {training, examples} = teach;
    const [error, setError] = useState<string | null>(null);
    const isBusy = training.status === "training" || training.status === "comparing";
    const missing = minExamplesToTrain - examples.length;

    return <section aria-label="Training">
        <h2>Training</h2>
        <p className="quiet">
            Skills, documents and examples change what the model is told. Training goes further: it makes a small add-on that changes how
            the model itself answers, learned from your examples. The model's files aren't touched, and you can switch the add-on off.
        </p>
        {!training.supported && <p className="quiet">Training needs a Mac with Apple silicon.</p>}
        {training.supported && training.setup !== "ready" && <>
            <p className="quiet">It runs on Apple's MLX tools, which have to be installed once. That's a download of about 1 GB.</p>
            {training.error != null && <p className="formError" role="alert">{training.error}</p>}
            <button className="secondary addStep" disabled={training.setup === "installing"} onClick={() => void api.setUpTraining()}>
                {training.setup === "installing" ? <><span className="spinner" /> Installing…</> : "Set up training"}
            </button>
        </>}
        {training.supported && training.setup === "ready" && <>
            <label className="trainModel">
                Model to train, in the form MLX reads
                <input
                    key={training.baseModel}
                    defaultValue={training.baseModel}
                    spellCheck={false}
                    placeholder="mlx-community/Qwen3-VL-2B-Instruct-8bit"
                    disabled={isBusy}
                    onBlur={(event) => event.target.value !== training.baseModel && void api.setTrainingModel(event.target.value)}
                />
                <small>This is a separate download from the model under Models, and happens the first time you train.</small>
            </label>
            {isBusy && <div className="trainProgress">
                <progress value={training.progress} />
                <small>{training.status === "training" ? "Learning from your examples" : "Comparing answers before and after"}</small>
            </div>}
            {(error ?? training.error) != null && !isBusy && <p className="formError" role="alert">{error ?? training.error}</p>}
            {missing > 0 && <p className="quiet">
                Save {missing} more {missing === 1 ? "example" : "examples"} first. Training needs at least {minExamplesToTrain}, and more is better.
            </p>}
            {isBusy && <button className="secondary addStep" onClick={() => void api.stopTraining()}>Stop</button>}
            {!isBusy && <button
                className="primary trainButton"
                disabled={missing > 0}
                onClick={() => void api.startTraining().then((result) => setError(result.ok ? null : result.error))}
            >
                Improve this model
            </button>}
        </>}
        {training.addOns.toReversed().map((addOn) => <AddOnCard key={addOn.id} addOn={addOn} api={api} />)}
    </section>;
}

function AddOnCard({addOn, api}: {addOn: AddOn, api: Api}) {
    return <div className="addOn">
        <div className="addOnTop">
            <div className="modelName">
                <span>{addOn.id}</span>
                <small>
                    Learned from {addOn.examples} examples. On the answers held back, it gets {Math.round(addOn.accuracy * 100)}% of the
                    words right.
                </small>
            </div>
            <button className="iconButton" title="Delete" aria-label={`Delete ${addOn.id}`} onClick={() => void api.removeAddOn(addOn.id)}>
                <Icon name="trash" />
            </button>
        </div>
        <label className="check">
            <input type="checkbox" checked={addOn.enabled} onChange={(event) => void api.setAddOnEnabled(addOn.id, event.target.checked)} />
            Offer it as a model, under “Trained by you”
        </label>
        {addOn.comparisons.length > 0 && <details className="exampleGroup">
            <summary>Before and after, on questions it didn't learn from</summary>
            {addOn.comparisons.map((comparison, index) => <div key={index} className="exampleRow">
                <div>
                    <small>Asked</small>
                    <p>{comparison.prompt.length > 220 ? `${comparison.prompt.slice(0, 219)}…` : comparison.prompt}</p>
                    <small>Before</small>
                    <p>{comparison.before || "(no answer)"}</p>
                    <small>After</small>
                    <p>{comparison.after || "(no answer)"}</p>
                    <small>What you wanted</small>
                    <p>{comparison.wanted}</p>
                </div>
            </div>)}
        </details>}
    </div>;
}
