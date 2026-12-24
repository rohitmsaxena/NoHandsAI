/** Checks a card number's last digit, which tells it apart from most other long numbers */
function isCardNumber(text: string) {
    const digits = text.replace(/\D/g, "").split("")
        .map(Number);
    const sum = digits.toReversed().reduce((total, digit, index) => {
        const value = index % 2 === 1 ? digit * 2 : digit;
        return total + (value > 9 ? value - 9 : value);
    }, 0);
    return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0;
}

const patterns: Array<[label: string, pattern: RegExp, check?: (text: string) => boolean]> = [
    ["EMAIL", /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu],
    ["IBAN", /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/g],
    ["CARD", /\b\d(?:[ -]?\d){12,18}\b/g, isCardNumber],
    ["SSN", /\b\d{3}-\d{2}-\d{4}\b/g],
    ["PHONE", /(?<![\w.])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]\d{3,4}[ .-]\d{3,4}(?!\w)/g],
    ["PHONE", /(?<!\w)\+\d{8,15}\b/g],
    ["IP", /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g]
];

/**
 * Replaces personal details that have a fixed form, such as [EMAIL_1]. The same value always gets the same label.
 * This backs up a model that's asked to remove personal details. It can't find names or street addresses.
 */
export function maskPatterns(text: string) {
    const labels = new Map<string, string>();
    const counts = new Map<string, number>();
    // Continues after numbers that the model already used
    for (const [, label, number] of text.matchAll(/\[([A-Z]+)_(\d+)\]/g))
        counts.set(label!, Math.max(counts.get(label!) ?? 0, Number(number)));

    let result = text;
    for (const [label, pattern, check] of patterns) {
        result = result.replace(pattern, (found) => {
            if (check != null && !check(found))
                return found;

            const known = labels.get(found);
            if (known != null)
                return known;

            const number = (counts.get(label) ?? 0) + 1;
            counts.set(label, number);
            labels.set(found, `[${label}_${number}]`);
            return `[${label}_${number}]`;
        });
    }

    return result;
}
