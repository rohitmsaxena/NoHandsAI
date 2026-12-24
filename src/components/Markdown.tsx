import {useMemo} from "react";
import markdownIt from "markdown-it";
import hljs from "highlight.js/lib/common";

// Raw HTML stays off, and images are dropped: a page could trick the model into writing one that leaks data in its address
const markdown = markdownIt({
    html: false,
    linkify: true,
    highlight: (code, language) => (hljs.getLanguage(language) == null ? "" : hljs.highlight(code, {language}).value)
}).disable("image");

export function Markdown({text, onLink}: {text: string, onLink(url: string): void}) {
    const html = useMemo(() => markdown.render(text), [text]);

    return <div
        className="assistant"
        onClick={(event) => {
            const link = (event.target as Element).closest("a");
            if (link == null)
                return;

            event.preventDefault();
            onLink(link.href);
        }}
        dangerouslySetInnerHTML={{__html: html}}
    />;
}
