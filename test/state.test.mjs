import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

test("scoped checkpoints with the same key restore independently and preserve sibling DOM", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        window.scene.mount({
            left: { width: 50, height: 40, html: "A" },
            right: { width: 50, height: 40, html: "B" }
        });
    });
    await page.waitForFunction(() => window.scene.root.isComplete() && document.querySelector("#right"));
    await page.evaluate(async () => {
        const { root, api } = window.scene;
        for (const key of ["left", "right"]) {
            await api.state().store("same", { root: root.getChild(key), format: "memory" });
        }
        window.scene.sibling = document.querySelector("#right");
        root.getChild("left").setTarget("html", "changed A");
        root.getChild("right").setTarget("html", "changed B");
        api.getRunScheduler().schedule(0, "mutate");
    });
    const labels = () => page.evaluate(() => ["left", "right"].map(id => document.getElementById(id).textContent));
    await page.getByText("changed A", { exact: true }).waitFor();
    await page.getByText("changed B", { exact: true }).waitFor();
    const restore = key => page.evaluate(async key => {
        const { root, api } = window.scene;
        await api.state().restore("same", { root: root.getChild(key) });
    }, key);
    await restore("left");
    assert.deepEqual(await labels(), ["A", "changed B"]);
    assert.equal(await page.evaluate(() => window.scene.sibling === document.querySelector("#right")), true);
    await restore("right");
    assert.deepEqual(await labels(), ["A", "B"]);
});

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | restore rewinds child positions and permits a second animation", async t => {
        const page = await openScene(t, renderer);
        await page.evaluate(() => {
            const { children } = window.scene;
            window.scene.mount({ addChildren: children(2, i => ({ x: 10 + i })) });
        });
        await page.waitForFunction(() => window.scene.root.isComplete() && window.scene.root.getChildren().length === 2);
        await page.evaluate(async () => {
            const { root, api } = window.scene;
            await api.state().store("positions", { root, format: "memory" });
        });
        const move = async x => {
            await page.evaluate(x => {
                const { root, api, animation } = window.scene;
                root.getChildren().forEach((c, i) => c.setTarget("x", animation(c.getX(), x + i, 6)));
                api.getRunScheduler().schedule(0, "move");
            }, x);
            await page.waitForFunction(x => window.scene.root.getChildren().length === 2 &&
                window.scene.root.getChildren().every((c, i) => c.getX() === x + i), x);
        };
        await move(80);
        await page.evaluate(async () => {
            const { root, api } = window.scene;
            await api.state().restore("positions", { root });
        });
        const positions = () => page.evaluate(() => window.scene.root.getChildren().map(c => c.getX()));
        assert.deepEqual(await positions(), [10, 11]);
        await move(40);
        assert.deepEqual(await positions(), [40, 41]);
        await page.waitForFunction(renderer => {
            const { root, api } = window.scene;
            if (renderer === "dom") return root.getChildren().every(c => c.$dom?.element?.isConnected);
            return root instanceof api.ParticleTModel && root.particleRenderer?.canvas?.isConnected &&
                root.particleRenderer.context instanceof GPUCanvasContext && root.particleRenderer.particleCount === 2;
        }, renderer);
    });

    test(renderer + " | a checkpoint between animations resumes the pending $$ chain exactly once", async t => {
        const page = await openScene(t, renderer);
        await page.evaluate(() => {
            const { children, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: { value: [0, 50], steps: 6, interval: 15 },
                    x$$: {
                        value: [50, 100], steps: 10, interval: 15,
                        pauseOn() { window.scene.held = true; return !window.scene.release; }
                    },
                    next$$() { record("next", this.getX()); }
                })),
                finish$$() { record("finish"); }
            });
        });
        await page.waitForFunction(() => window.scene.held && window.scene.root.getChild(0)?.getX() === 50);
        await page.evaluate(async () => {
            const { root, api } = window.scene;
            await api.state().store("mid", { root, format: "memory" });
        });
        const resume = async () => {
            await page.evaluate(() => {
                window.scene.release = true;
                window.scene.api.getRunScheduler().schedule(0, "resume");
            });
            await page.waitForFunction(() => window.scene.root.isComplete() && window.scene.trace.length > 0);
            assert.deepEqual(await page.evaluate(() => window.scene.trace), [["next", 100], ["finish"]]);
        };
        await resume();
        await page.evaluate(async () => {
            const { root, api, trace } = window.scene;
            trace.length = 0;
            window.scene.release = false;
            await api.state().restore("mid", { root });
        });
        assert.deepEqual(await page.evaluate(() => [window.scene.root.getChild(0).getX(), window.scene.trace]), [50, []]);
        await resume();
    });
}

test("a fresh page adopts the HTML snapshot once and reconnects its click callback", async t => {
    async function boot() {
        const api = await import("/src/index.js");
        const node = document.getElementById("counter");
        api.App({
            width: 300, height: 150,
            counter: {
                width: 80, height: 40, html: "0",
                onClick() { this.setTarget("html", String(Number(this.val("html")) + 1)); }
            }
        });
        const resumed = await api.App.ready;
        window.counterApi = api;
        if (!resumed) api.getRunScheduler().schedule(0, "counter");
        return { resumed, reused: !!node && document.getElementById("counter") === node };
    }
    const first = await openScene(t, "dom", { html: '<div id="tgjs-root"></div>' });
    await first.evaluate(boot);
    await first.locator("#counter").click();
    await first.getByText("1", { exact: true }).waitFor();
    const html = await first.evaluate(() => window.counterApi.state().store());
    assert.equal(typeof html, "string");
    const second = await openScene(t, "dom", { html });
    assert.equal(await second.locator("#counter").textContent(), "1");
    assert.deepEqual(await second.evaluate(boot), { resumed: true, reused: true });
    await second.locator("#counter").click();
    await second.getByText("2", { exact: true }).waitFor();
    assert.equal(await second.locator("#counter").count(), 1);
});

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | restoring one example leaves a paused sibling's animation and callback intact", async t => {
        const page = await openScene(t, renderer);
        await page.evaluate(() => {
            const { children, animation, record } = window.scene;
            window.scene.mount({
                left: { width: 80, height: 40, html: "before" },
                right: {
                    width: 120, height: 80,
                    addChildren: children(1, () => ({
                        x: {
                            ...animation(0, 70, 8),
                            pauseOn() { window.scene.held = true; return !window.scene.released; }
                        },
                        done$$() { record("child", this.getX()); }
                    })),
                    done$$() { record("right", this.getChild(0).getX()); }
                }
            });
        });
        await page.waitForFunction(() => window.scene.held && window.scene.root.getChild("left")?.isComplete());
        await page.evaluate(async () => {
            const { api, root } = window.scene;
            const left = root.getChild("left");
            window.scene.other = root.getChild("right").getChild(0);
            window.scene.otherDom = document.getElementById("right");
            await api.state().store("left-only", { root: left, format: "memory" });
            left.setTarget("html", "after");
            api.getRunScheduler().schedule(0, "mutate");
        });
        await page.getByText("after", { exact: true }).waitFor();
        assert.deepEqual(await page.evaluate(async () => {
            const { api, root, trace, other, otherDom } = window.scene;
            const ok = await api.state().restore("left-only", { root: root.getChild("left") });
            return [ok, other === root.getChild("right").getChild(0), otherDom === document.getElementById("right"),
                other.getX(), trace, document.getElementById("left").textContent];
        }), [true, true, true, 0, [], "before"]);
        await page.evaluate(() => {
            window.scene.released = true;
            window.scene.api.getRunScheduler().schedule(0, "release-sibling");
        });
        await page.waitForFunction(() => window.scene.trace.length >= 2 && window.scene.root.isComplete());
        assert.deepEqual(await page.evaluate(() => window.scene.trace), [["child", 70], ["right", 70]]);
    });
}

for (const format of ["html", "json"]) {
    test(format + " | a serialized scope restores twice after clearing its local key and handles one click each time", async t => {
        const page = await openScene(t);
        await page.evaluate(() => {
            const { record } = window.scene;
            window.scene.mount({
                counter: {
                    width: 90, height: 40, html: "5",
                    onClick() {
                        record("click", this.val("html"));
                        this.setTarget("html", String(Number(this.val("html")) + 1));
                    }
                }
            });
        });
        const counter = page.locator("#counter");
        await counter.waitFor();
        const serialized = await page.evaluate(async format => {
            const { api, root } = window.scene;
            const scope = { root: root.getChild("counter") };
            const options = format === "json" ? { ...scope, portable: true } : { ...scope, format };
            const data = await api.state().store("copy", options);
            if (!api.state().clear("copy", scope) || api.state().has("copy", scope)) throw Error("Key still present");
            return format === "json" ? JSON.stringify(data) : data;
        }, format);
        assert.equal(typeof serialized, "string");
        assert.equal(serialized.trimStart()[0], format === "json" ? "{" : "<");
        for (let n = 0; n < 2; n++) {
            await counter.click();
            await page.getByText("6", { exact: true }).waitFor();
            assert.equal(await page.evaluate(text => {
                const { api, root } = window.scene;
                return api.state().restore(text, { root: root.getChild("counter") });
            }, serialized), true);
            assert.equal(await counter.textContent(), "5");
            assert.equal(await counter.count(), 1);
        }
        await counter.click();
        await page.getByText("6", { exact: true }).waitFor();
        assert.deepEqual(await page.evaluate(() => window.scene.trace), Array(3).fill(["click", "5"]));
    });
}

test("restoring a checkpoint to the wrong model fails before touching either scope", async t => {
    const page = await openScene(t, "dom", {
        expectedConsoleError: "State restoration failed: Error: The saved model does not match this root."
    });
    await page.evaluate(() => {
        window.scene.mount({
            left: { width: 50, height: 40, html: "L" },
            right: { width: 50, height: 40, html: "R" }
        });
    });
    await page.waitForFunction(() => window.scene.root.isComplete() && document.getElementById("right"));
    await assert.rejects(page.evaluate(async () => {
        const { api, root } = window.scene;
        const saved = await api.state().store("left", { root: root.getChild("left"), portable: true });
        window.scene.nodes = ["left", "right"].map(id => document.getElementById(id));
        return api.state().restore(saved, { root: root.getChild("right") });
    }), /does not match this root/);
    assert.deepEqual(await page.evaluate(() => window.scene.nodes.map(node =>
        [node === document.getElementById(node.id), node.textContent])), [[true, "L"], [true, "R"]]);
});

test("resuming a page with a completed fetch keeps its data and sends no second request", async t => {
    const requests = [];
    async function boot() {
        const api = await import("/src/index.js");
        const model = api.App({
            width: 200, height: 75,
            fetch: {
                value: "/fixture/title",
                onSuccess(res) { this.setTarget("html", res.result.title); }
            }
        });
        const resumed = await api.App.ready;
        window.app = { api, model };
        if (!resumed) api.getRunScheduler().schedule(0, "load-title");
        return resumed;
    }
    async function open(html) {
        const page = await openScene(t, "dom", { html });
        await page.route("**/fixture/title", route => {
            requests.push(route.request().url());
            return route.fulfill({ json: { title: "Overview" } });
        });
        return page;
    }
    const first = await open('<div id="tgjs-root"></div>');
    await first.evaluate(boot);
    await first.getByText("Overview", { exact: true }).waitFor();
    await first.waitForFunction(() => window.app.model.isComplete());
    assert.equal(requests.length, 1);
    const second = await open(await first.evaluate(() => window.app.api.state().store()));
    assert.equal(await second.evaluate(boot), true);
    await second.waitForFunction(() => window.app.model.isComplete());
    assert.equal(await second.evaluate(() => window.app.model.val("fetch").title), "Overview");
    assert.equal(await second.getByText("Overview", { exact: true }).count(), 1);
    assert.equal(requests.length, 1);
});
