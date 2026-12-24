import path from "node:path";
import {defineConfig, type Plugin} from "vite";
import electron from "vite-plugin-electron/simple";
import react from "@vitejs/plugin-react";

const root = import.meta.dirname;

/** Limits what the UI may load. Left out in development, where hot reloading needs inline scripts */
const contentSecurityPolicy: Plugin = {
    name: "content-security-policy",
    apply: "build",
    transformIndexHtml: () => [{
        tag: "meta",
        injectTo: "head-prepend",
        attrs: {
            "http-equiv": "Content-Security-Policy",
            content: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src https: data:"
        }
    }]
};

export default defineConfig({
    root: path.join(root, "src"),
    publicDir: false,
    base: "./",
    build: {
        outDir: path.join(root, "dist"),
        emptyOutDir: true,
        target: "chrome140",
        rollupOptions: {
            input: {
                index: path.join(root, "src/index.html"),
                sidebar: path.join(root, "src/sidebar.html")
            }
        }
    },
    plugins: [
        react(),
        contentSecurityPolicy,
        electron({
            main: {
                entry: path.join(root, "electron/index.ts"),
                // The default arguments point at the wrong folder and turn off Chromium's sandbox
                async onstart({startup}) {
                    await startup([root, ...(process.env.NO_SANDBOX === "1" ? ["--no-sandbox"] : [])]);
                },
                vite: {build: {target: "node24", outDir: path.join(root, "dist-electron")}}
            },
            preload: {
                input: path.join(root, "electron/preload.ts"),
                vite: {build: {target: "node24", outDir: path.join(root, "dist-electron")}}
            }
        })
    ]
});
