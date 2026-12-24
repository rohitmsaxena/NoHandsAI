import fs from "node:fs";
import path from "node:path";

/** Reads a JSON file, returning null when it's missing or damaged */
export function readJson(filePath: string): unknown {
    try {
        return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            console.error(`Could not read ${path.basename(filePath)}`, error);

        return null;
    }
}

/** Writes to a temporary file and renames it, so a crash can't leave half a file */
export function writeJson(filePath: string, value: unknown) {
    const temporaryPath = `${filePath}.tmp`;

    try {
        fs.mkdirSync(path.dirname(filePath), {recursive: true});
        fs.writeFileSync(temporaryPath, JSON.stringify(value, null, 2), {mode: 0o600});
        fs.renameSync(temporaryPath, filePath);
    } catch (error) {
        console.error(`Could not save ${path.basename(filePath)}`, error);
    }
}
