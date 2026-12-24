/** UI calls only ever send text, numbers, booleans and small flat objects of text */
export function isSafeArgument(value: unknown): boolean {
    if (value === undefined || typeof value === "boolean" || typeof value === "number")
        return true;
    if (typeof value === "string")
        return value.length <= 1_000_000;

    return value != null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
        Object.values(value).every((item) => item === undefined || (typeof item === "string" && item.length <= 10_000));
}
