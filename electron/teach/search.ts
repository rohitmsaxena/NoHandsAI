// Finds the texts that fit a question by the words they share, weighing rare words more (BM25).
// It needs no model and nothing leaves the computer, so it works the same for every model the user picks.

const stopWords = new Set(("a an and are as at be but by for from has have i if in is it its my of on or our that the their them then there these " +
    "they this to was we were what when where which who will with you your").split(" "));

export function words(text: string) {
    return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length > 1 && !stopWords.has(word));
}

/** Splits a text into passages of about a paragraph, breaking at blank lines, then at sentences */
export function splitPassages(text: string, size = 900) {
    const passages: string[] = [];
    let current = "";
    const flush = () => {
        if (current.trim() !== "")
            passages.push(current.trim());

        current = "";
    };

    for (const paragraph of text.replace(/\r\n?/g, "\n").split(/\n\s*\n/)) {
        // A paragraph longer than a passage is cut at sentence ends, or mid-sentence when one sentence is that long
        const pieces = paragraph.length <= size
            ? [paragraph]
            : paragraph.match(new RegExp(`[\\s\\S]{1,${size}}(?:[.!?]\\s|\\n|$)|[\\s\\S]{1,${size}}`, "g")) ?? [];
        // A short line without a full stop is a heading, which belongs with what follows it
        const isHeading = paragraph.trim().length < 80 && !/[.!?:,;]$/.test(paragraph.trim()) && !paragraph.trim().includes("\n");
        if (isHeading && current.length > size / 4)
            flush();

        for (const piece of pieces) {
            if (current.length + piece.length > size)
                flush();

            current += `${current === "" ? "" : "\n\n"}${piece.trim()}`;
        }
    }

    flush();
    return passages;
}

/** The entries that fit the question best, most fitting first. Entries that share no word with it are left out */
export function rank<Entry>(question: string, entries: readonly Entry[], textOf: (entry: Entry) => string, limit: number): Entry[] {
    const asked = [...new Set(words(question))];
    if (asked.length === 0 || entries.length === 0)
        return [];

    const tokens = entries.map((entry) => words(textOf(entry)));
    const average = tokens.reduce((total, list) => total + list.length, 0) / entries.length || 1;
    const containing = new Map(asked.map((word) => [word, tokens.filter((list) => list.includes(word)).length]));

    return entries
        .map((entry, index) => {
            const list = tokens[index]!;
            let score = 0;
            for (const word of asked) {
                const count = list.filter((other) => other === word).length;
                if (count === 0)
                    continue;

                const rarity = Math.log(1 + ((entries.length - containing.get(word)! + 0.5) / (containing.get(word)! + 0.5)));
                score += rarity * ((count * 2.2) / (count + (1.2 * (0.25 + (0.75 * (list.length / average))))));
            }

            return {entry, score};
        })
        .filter(({score}) => score > 0)
        .toSorted((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({entry}) => entry);
}
