import path from "node:path";
import {expect, it} from "vitest";
import {freePath} from "../electron/browser/downloads.ts";

it("gives a download a name that isn't taken, inside the folder", () => {
    const taken = new Set(["/d/report.pdf", "/d/report (1).pdf"]);
    const exists = (file: string) => taken.has(file.split(path.sep).join("/"));
    const name = (fileName: string) => freePath("/d", fileName, exists).split(path.sep)
        .join("/");

    expect(name("notes.txt")).toBe("/d/notes.txt");
    expect(name("report.pdf")).toBe("/d/report (2).pdf");
    // A name can't choose another folder, or hide the file
    expect(name("../../etc/passwd")).toBe("/d/_.._etc_passwd");
    expect(name(".bashrc")).toBe("/d/bashrc");
    expect(name("")).toBe("/d/download");
});
