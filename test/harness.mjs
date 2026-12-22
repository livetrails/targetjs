import { after, before } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

let browser;
before(async () => {
    browser = await chromium.launch({
        executablePath: process.env.TARGETJS_CHROMIUM || undefined,
        // Linux CI has no physical GPU. Chromium's Vulkan backend can use SwiftShader.
        args: process.platform === "linux" ? [
            "--enable-unsafe-webgpu", "--use-angle=swiftshader", "--use-vulkan=swiftshader",
            "--enable-features=Vulkan", "--disable-vulkan-surface"
        ] : ["--enable-unsafe-webgpu"]
    });
});
after(async () => browser?.close());

// Each test loads the source modules in a fresh, secure localhost context.
// No HTTP server, network access, framework mocks or shared target state.
async function serve(route, html) {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "http://localhost") return route.abort();
    if (pathname === "/") {
        return route.fulfill({
            contentType: "text/html",
            body: html ?? '<!doctype html><div id="tgjs-root"></div>'
        });
    }
    if (!/^\/src\/[\w$]+\.js$/.test(pathname)) return route.abort();
    return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL(".." + pathname, import.meta.url))
    });
}

async function setup(renderer) {
    const api = await import("/src/index.js");
    await api.App.ready;
    if (renderer !== "dom" && !api.TUtil.webGpuAvailable) {
        throw new Error("WebGPU unavailable. GPU tests require a WebGPU adapter.");
    }
    const trace = [];
    window.scene = {
        api, trace,
        record(...entry) { trace.push(entry); },
        animation(from, to, steps) { return { value: [from, to], steps, interval: 12 }; },
        children(instances, targets = () => ({})) {
            return {
                renderer, instances,
                value(i) {
                    // Overwriting an existing key keeps its earlier position in JS.
                    // Insert defaults only for omitted keys so $ observes the declared predecessor.
                    const supplied = targets(i);
                    const defaults = { width: 32, height: 32, backgroundColor: "crimson", x: 0, y: i * 40 };
                    for (const key of Object.keys(supplied)) delete defaults[key];
                    return { ...defaults, ...supplied };
                }
            };
        },
        mount(definition) {
            // Select the model type only after WebGPU detection has completed.
            this.root = api.App({ width: 400, height: 300, ...definition });
            api.getRunScheduler().schedule(0, "sequence-test");
        }
    };
}

async function results(hosts) {
    const { root, api, trace } = window.scene;
    const renderers = {};
    for (const [name, expected] of Object.entries(hosts)) {
        const host = name ? root.getChild(name) : root;
        const children = host.getChildren();
        if (!children.length) throw new Error("No children in " + host.oid);
        if (expected === "gpu") {
            const layer = host.particleRenderer;
            await layer?.device?.queue.onSubmittedWorkDone();
            if (host instanceof api.ParticleTModel && children.every(c => c instanceof api.ParticleChild) &&
                layer?.context instanceof GPUCanvasContext && layer.canvas.isConnected &&
                layer.particleCount > 0 && !layer.failed && !api.TUtil.webGpuDeviceFailed) {
                renderers[name] = "gpu";
            }
        } else if (children.every(c => c instanceof api.TModel && c.$dom?.element?.isConnected)) {
            renderers[name] = "dom";
        }
    }
    window.scene.afterIdle?.(root);
    return { trace, renderers };
}

// Interactive cases drive the actual browser while targets are running.
export async function openScene(t, renderer = "dom", { hasTouch = false, html, expectedHttpError, expectedConsoleError } = {}) {
    const page = await browser.newPage({ hasTouch });
    page.setDefaultTimeout(10000);
    t.after(() => page.close());
    const errors = [];
    page.on("pageerror", error => errors.push(error.stack || error.message));
    page.on("console", message => {
        if (message.type() !== "error") return;
        if (expectedConsoleError && message.text().startsWith(expectedConsoleError)) return;
        if (expectedHttpError && message.location().url === expectedHttpError &&
            message.text().startsWith("Failed to load resource")) return;
        errors.push(message.text());
    });
    t.after(() => assert.deepEqual(errors, [], "Unexpected browser errors: " + errors.join("\n")));
    await page.route("**/*", route => serve(route, html));
    await page.goto("http://localhost/");
    // An embedded snapshot must receive its App definition before App.ready resolves.
    if (html === undefined) await page.evaluate(setup, renderer);
    return page;
}

export async function run(t, renderer, scenario, hosts = { "": renderer }) {
    const page = await openScene(t, renderer);
    await page.evaluate(scenario);
    return finishScene(page, hosts);
}

// For scenes that animate each child's x from zero to a positive value.
// A busy browser can skip every frame between start and finish in real time.
export async function runSampledX(t, renderer, scenario) {
    const page = await openScene(t, renderer);
    const moved = () => {
        const children = window.scene.root.getChildren();
        return children.length > 0 && children.every(child => child.getX() > 0);
    };

    if (renderer === "gpu") {
        // Playwright advances performance.now() and requestAnimationFrame together.
        // GPU setup is asynchronous, so advance until the children actually move.
        await page.clock.install();
        // Jump to a fixed point before mounting. This advances only virtual time.
        await page.clock.pauseAt(Date.now() + 60_000);
        await page.evaluate(scenario);
        const deadline = Date.now() + 8000;
        do {
            await page.clock.runFor(64);
            if (await page.evaluate(moved)) break;
            assert.ok(Date.now() < deadline, "GPU children never started moving");
        } while (true);
        await page.clock.resume();
    } else {
        // Native Web Animations have their own clock. Seek each effect and
        // let TargetJS's normal frame poller observe it before resuming.
        const clock = await page.context().newCDPSession(page);
        await clock.send("Animation.enable");
        await clock.send("Animation.setPlaybackRate", { playbackRate: 0 });
        await page.evaluate(scenario);
        await page.waitForFunction(() => {
            const children = window.scene.root.getChildren();
            return children.length > 0 && children.every(child => child.$dom?.element?.getAnimations().length);
        });
        await page.evaluate(() => {
            for (const child of window.scene.root.getChildren()) {
                for (const anim of child.$dom.element.getAnimations()) {
                    anim.currentTime = anim.effect.getTiming().duration / 2;
                }
            }
        });
        await page.waitForFunction(moved);
        await clock.send("Animation.setPlaybackRate", { playbackRate: 1 });
    }
    return finishScene(page, { "": renderer });
}

async function finishScene(page, hosts) {
    try {
        // Timers only bound a stall. Every ordering assertion uses values captured
        // inside the actual target callbacks, before later frames can hide a race.
        await page.waitForFunction(expected => {
            const { trace, root } = window.scene;
            if (!trace.some(([key]) => key === "finish") || !root.isComplete()) return false;
            return Object.entries(expected).every(([name, mode]) => {
                if (mode !== "gpu") return true;
                const layer = (name ? root.getChild(name) : root)?.particleRenderer;
                if (!layer || layer.failed) throw new Error("Expected a live GPU layer for " + (name || root.oid));
                return layer.context && layer.particleCount > 0;
            });
        }, hosts, { timeout: 8000 });
    } catch (error) {
        const state = await page.evaluate(() => {
            const { trace, root, api } = window.scene;
            return { trace, blockers: api.TargetUtil.getCompletionBlockers(root).map(b => b.name),
                status: Object.fromEntries(Object.entries(root.targetValues).map(([k, v]) => [k, v.status])) };
        });
        assert.fail(JSON.stringify({ ...state, message: error.message }));
    }
    const result = await page.evaluate(results, hosts);
    assert.deepEqual(result.renderers, hosts, "Expected live DOM elements or a working WebGPU canvas");
    return result.trace;
}