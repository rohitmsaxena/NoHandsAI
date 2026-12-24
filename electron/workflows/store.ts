import {readJson, writeJson} from "../store.ts";
import {parseWorkflow, type Workflow} from "../../shared/workflow.ts";
import {providerIds} from "../../shared/types.ts";

export class WorkflowStore {
    private readonly filePath: string;
    private items: Workflow[];

    public constructor(filePath: string) {
        this.filePath = filePath;
        const saved = readJson(filePath);
        this.items = (Array.isArray(saved) ? saved : [])
            .map((item) => parseWorkflow(item, providerIds))
            .filter((item) => item != null);
    }

    public get list() {
        return this.items;
    }

    public get(id: string) {
        return this.items.find((item) => item.id === id) ?? null;
    }

    /** Adds a workflow, or replaces the one with the same id */
    public save(json: string) {
        let workflow: Workflow | null = null;
        try {
            workflow = parseWorkflow(JSON.parse(json), providerIds);
        } catch {
            // Not JSON
        }

        if (workflow == null)
            return false;

        this.items = this.get(workflow.id) == null
            ? [...this.items, workflow]
            : this.items.map((item) => (item.id === workflow.id ? workflow : item));
        writeJson(this.filePath, this.items);
        return true;
    }

    public remove(id: string) {
        this.items = this.items.filter((item) => item.id !== id);
        writeJson(this.filePath, this.items);
    }
}
