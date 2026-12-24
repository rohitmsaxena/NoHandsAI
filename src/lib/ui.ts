import {useEffect, useState} from "react";

type Bridge = {
    call(method: string, args: unknown[]): Promise<unknown>,
    onState(listener: (state: unknown) => void): void
};

declare global {
    interface Window {
        nohands: Bridge
    }
}

type Remote<Api> = {
    [Name in keyof Api]: Api[Name] extends (...args: infer Args) => infer Result
        ? (...args: Args) => Promise<Awaited<Result>>
        : never
};

/** Calls into the main process. Which methods work depends on the view */
export function createApi<Api extends {getState(): unknown}>() {
    return new Proxy({}, {
        get: (_target, method) => (...args: unknown[]) => window.nohands.call(String(method), args)
            .catch((error) => {
                console.error(`${String(method)} failed`, error);
                throw error;
            })
    }) as Remote<Api>;
}

/** The latest state sent by the main process, or null before the first one arrives */
export function useUiState<State>(getState: () => Promise<State>) {
    const [state, setState] = useState<State | null>(null);

    useEffect(() => {
        window.nohands.onState((next) => setState(next as State));
        getState().then((first) => setState((current) => current ?? first), () => undefined);
    }, []);

    return state;
}
