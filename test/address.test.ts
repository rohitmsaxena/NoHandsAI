import {describe, expect, it} from "vitest";
import {isPrivateHost, isWebUrl, parseAddress} from "../electron/browser/address.ts";

describe("parseAddress", () => {
    it.each([
        ["example.com", "https://example.com/"],
        ["example.com/a?b=c#d", "https://example.com/a?b=c#d"],
        ["  HTTP://Example.com ", "http://example.com/"],
        ["localhost:3000", "http://localhost:3000/"],
        ["192.168.1.50:8080/x", "http://192.168.1.50:8080/x"],
        ["8.8.8.8", "https://8.8.8.8/"],
        ["homeserver:11434", "http://homeserver:11434/"],
        ["bücher.de", "https://xn--bcher-kva.de/"],
        ["about:blank", "about:blank"]
    ])("opens %s", (input, url) => expect(parseAddress(input)?.url).toBe(url));

    it.each(["weather denver", "what is 1.5 x 3", "node.js tutorial", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "3.14", "a", "https://"])(
        "searches for %s", (input) => expect(parseAddress(input)?.url).toBe(`https://www.google.com/search?q=${encodeURIComponent(input)}`)
    );

    it("ignores an empty address", () => expect(parseAddress("  ")).toBeNull());

    it("only offers http as a fallback when https was a guess", () => {
        expect(parseAddress("example.com")?.guessedHttps).toBe(true);
        expect(parseAddress("https://example.com")?.guessedHttps).toBe(false);
    });
});

it("only allows web pages in tabs", () => {
    expect(["https://a.b", "http://a.b", "about:blank"].every(isWebUrl)).toBe(true);
    expect(["file:///x", "javascript:x", "data:text/html,x", "chrome://gpu", "smb://x", "nonsense"].some(isWebUrl)).toBe(false);
});

it("knows local addresses from public ones", () => {
    expect(["localhost", "127.0.0.1", "10.1.2.3", "192.168.1.50", "172.20.0.1", "100.100.1.1", "homeserver", "mac.local", "[::1]", "[fd12::1]"].every(isPrivateHost)).toBe(true);
    expect(["example.com", "8.8.8.8", "172.32.0.1", "192.169.0.1", "[2001:db8::1]", "10.example.com", "fd.example.com"].some(isPrivateHost)).toBe(false);
});
