import {useState} from "react";
import "./Teach.css";
import type {Result} from "../../shared/types.ts";

/** Under an answer: keep it as an example of a good one, as it is or after correcting it */
export function SaveExample({answer, onSave}: {answer: string, onSave(answer: string): Promise<Result<null>>}) {
    const [correction, setCorrection] = useState<string | null>(null);
    const [note, setNote] = useState<string | null>(null);

    const save = async (text: string) => {
        const result = await onSave(text).catch(() => ({ok: false, error: "Something went wrong."}) as const);
        setNote(result.ok ? (text.trim() === answer.trim() ? "Saved as a good answer." : "Saved your correction.") : result.error);
        if (result.ok)
            setCorrection(null);
    };

    if (correction != null)
        return <div className="correction">
            <textarea
                rows={6}
                value={correction}
                aria-label="The answer as it should be"
                maxLength={20_000}
                autoFocus
                onChange={(event) => setCorrection(event.target.value)}
            />
            <div className="formButtons">
                <button className="primary" disabled={correction.trim() === ""} onClick={() => void save(correction)}>Save correction</button>
                <button className="secondary" onClick={() => setCorrection(null)}>Cancel</button>
            </div>
        </div>;

    return <div className="teachButtons">
        <button className="textButton" title="Keep this as an example of a good answer" onClick={() => void save(answer)}>Good answer</button>
        <button className="textButton" title="Write the answer as it should be, and keep that as an example" onClick={() => setCorrection(answer)}>
            Correct it
        </button>
        {note != null && <small role="status">{note}</small>}
    </div>;
}
