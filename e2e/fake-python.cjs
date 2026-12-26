// Used by run.mjs in place of Python. It gets a first line that names Node, which runs it.
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
if (args[1] === "venv") {
    fs.mkdirSync(path.join(args[2], "bin"), {recursive: true});
    fs.copyFileSync(__filename, path.join(args[2], "bin", "python"));
    fs.chmodSync(path.join(args[2], "bin", "python"), 0o755);
} else if (args[1] === "pip") {
    if (process.env.FAKE_PIP_FAILS) {
        console.error("no network");
        process.exit(1);
    }
} else if (args[1] === "mlx_vlm.train") {
    if (value("--model").includes("missing")) {
        console.error("Repository Not Found");
        process.exit(1);
    }
    const out = value("--output-path");
    const every = Number(value("--steps-per-save"));
    const iterations = Number(value("--iters"));
    fs.mkdirSync(out, {recursive: true});
    fs.writeFileSync(path.join(out, "adapter_config.json"), "{}");
    const lines = [JSON.stringify({event: "start", iters: iterations})];
    // The held-back examples are answered best halfway, and worse after that
    for (let step = every; step <= iterations; step += every) {
        fs.writeFileSync(path.join(out, String(step).padStart(7, "0") + "_adapters.safetensors"), "weights at " + step);
        lines.push(JSON.stringify({event: "train", iteration: step, progress: step / iterations}));
        const loss = 1 + Math.abs(step - iterations / 2) / iterations;
        lines.push(JSON.stringify({event: "validation", iteration: step, val_loss: loss, val_token_accuracy: 0.8}));
    }
    fs.writeFileSync(path.join(out, "adapters.safetensors"), "weights at the end");
    fs.writeFileSync(value("--progress-file"), lines.join("\n") + "\n");
    const data = (name) => fs.readFileSync(path.join(value("--data"), name), "utf8");
    const used = {args, train: data("train.jsonl"), valid: data("valid.jsonl")};
    fs.writeFileSync(path.join(path.dirname(out), "..", "trained-with.json"), JSON.stringify(used));
} else if (args[1] === "mlx_vlm.server") {
    const weights = () => fs.readFileSync(path.join(value("--adapter-path"), "adapters.safetensors"), "utf8");
    const adapter = args.includes("--adapter-path") ? weights() : null;
    require("node:http").createServer(async (request, response) => {
        if (request.url === "/v1/models") return response.end("{}");
        let body = "";
        for await (const chunk of request) body += chunk;
        const {messages, model} = JSON.parse(body);
        const content = (adapter ? "after (" + adapter + ")" : "before") + " [" + model + "]: " + messages.at(-1).content;
        response.end(JSON.stringify({choices: [{message: {content}}]}));
    })
        .listen(Number(value("--port")), "127.0.0.1");
}
