const paths = {
    back: "M15 18l-6-6 6-6",
    forward: "M9 18l6-6-6-6",
    reload: "M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7",
    close: "M6 6l12 12M18 6L6 18",
    plus: "M12 5v14M5 12h14",
    star: "M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z",
    sidebar: "M4 5h16v14H4zM15 5v14",
    settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 4.5v5M9 14.5v5",
    send: "M12 19V5M6 11l6-6 6 6",
    stop: "M7 7h10v10H7z",
    check: "M5 12.5l4.5 4.5L19 7.5",
    globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"
} as const;

export function Icon({name, filled = false}: {name: keyof typeof paths, filled?: boolean}) {
    return <svg className="icon" viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} aria-hidden="true">
        <path d={paths[name]} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>;
}
