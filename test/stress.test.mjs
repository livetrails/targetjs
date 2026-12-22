import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene, run } from "./harness.mjs";
import { frame } from "./gpu-frame.mjs";

// Keep all participants inside the viewport. Check the state observed by
// continuations, not a frame count or a minimum speed on a particular GPU.
const ids = count => Array.from({ length: count }, (_, i) => i);
const ordered = entries => entries.slice().sort((a, b) => a[1] - b[1]);
const batchSize = renderer => renderer === "gpu" ? 96 : 48;

async function batch(t, renderer, setup) {
    const page = await openScene(t, renderer);
    await page.evaluate(count => {
        const s = window.scene;
        s.count = count;
        s.grid = make => s.children(count, i => {
            const values = make(i);
            // Put only missing defaults first. Property order determines the source of a $ target.
            const defaults = { width: 8, height: 8, x: (i % 12) * 12, y: Math.floor(i / 12) * 12 };
            for (const key of Object.keys(values)) delete defaults[key];
            return { ...defaults, ...values };
        });
    }, batchSize(renderer));
    await page.evaluate(setup);
    await page.waitForFunction(renderer => {
        const { root, api, count } = window.scene;
        const list = root.getChildren();
        if (list.length !== count) return false;
        if (renderer === "dom") return list.every(c => c instanceof api.TModel && c.hasDom());
        const r = root.particleRenderer;
        return r?.context instanceof GPUCanvasContext && r.canvas.isConnected && r.particleCount === count &&
            list.every(c => c instanceof api.ParticleChild);
    }, renderer);
    return page;
}

async function settled(page, key = "finish", count = 1) {
    await page.waitForFunction(({ key, count }) => {
        const { trace, root } = window.scene;
        return trace.filter(([k]) => k === key).length >= count && root.isComplete();
    }, { key, count });
    return page.evaluate(() => window.scene.trace);
}

for (const renderer of ["dom", "gpu"]) {
    const size = batchSize(renderer);

    test(renderer + " stress | concurrent position and opacity callbacks finish once per property", async t => {
        const page = await batch(t, renderer, () => {
            const { grid, animation, record } = window.scene;
            const motion = (i, prop, from, to, steps) => ({
                ...animation(from, to, steps),
                onComplete() { record(prop, i, this.val(prop)); }
            });
            window.scene.mount({
                addChildren: grid(i => ({
                    x: motion(i, "x", 0, 40 + i, 5 + i % 9),
                    y: motion(i, "y", 0, 120 - i, 6 + i % 13),
                    opacity: motion(i, "opacity", 1, 0.25 * (1 + i % 3), 8 + i % 5),
                    ready$$() { record("ready", i, this.getX(), this.getY(), this.val("opacity")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        const trace = await settled(page);
        assert.deepEqual(trace.at(-1), ["finish"]);
        assert.equal(trace.length, size * 4 + 1);
        for (const i of ids(size)) {
            const events = trace.filter(([, index]) => index === i);
            const alpha = (1 + i % 3) / 4;
            assert.deepEqual(events.slice(0, -1).sort(), [["opacity", i, alpha], ["x", i, 40 + i], ["y", i, 120 - i]]);
            assert.deepEqual(events.at(-1), ["ready", i, 40 + i, 120 - i, alpha]);
        }
    });

    test(renderer + " stress | burst replacements keep the last x and independent y across two waves", async t => {
        const page = await batch(t, renderer, () => {
            const { grid, animation, record } = window.scene;
            const positions = host => host.getChildren().map(c => [c.getX(), c.getY()]);
            window.scene.mount({
                addChildren: grid(() => ({})),
                launch$$() {
                    this.getChildren().forEach((child, i) => {
                        child.setTarget("y", animation(child.getY(), 150 - i, 12 + i % 7));
                        for (let step = 1; step <= 10; step++) {
                            child.setTarget("x", animation(child.getX(), 20 * step + i, 15 - step));
                        }
                    });
                },
                reverse$$() {
                    record("out", positions(this));
                    this.getChildren().forEach((child, i) => child.setTarget({
                        x: animation(child.getX(), i, 7 + i % 5),
                        y: animation(child.getY(), 2 * i, 5 + i % 4)
                    }));
                },
                finish$$() { record("finish", positions(this)); }
            });
        });
        assert.deepEqual(await settled(page), [
            ["out", ids(size).map(i => [200 + i, 150 - i])],
            ["finish", ids(size).map(i => [i, 2 * i])]
        ]);
    });

    test(renderer + " stress | every completion starts two more animations before the parent continues", async t => {
        const page = await batch(t, renderer, () => {
            const { grid, animation, record } = window.scene;
            window.scene.mount({
                addChildren: grid(i => ({
                    scale: 1,
                    x: {
                        ...animation(0, 50 + i, 6 + i % 9),
                        onComplete() {
                            record("callback", i, this.getX());
                            this.setTarget({
                                y: animation(this.getY(), 110 + i, 8 + i % 5),
                                scale: animation(1, 1.5, 5 + i % 12)
                            });
                        }
                    },
                    landed$$() { record("landed", i, this.getY(), this.val("scale")); }
                })),
                finish$$() { record("finish", this.getChildren().every(c => c.val("scale") === 1.5)); }
            });
        });
        const trace = await settled(page);
        assert.deepEqual(trace.at(-1), ["finish", true]);
        assert.equal(trace.length, 2 * size + 1);
        for (const i of ids(size)) {
            assert.deepEqual(trace.filter(([, id]) => id === i), [["callback", i, 50 + i], ["landed", i, 110 + i, 1.5]]);
        }
    });

    test(renderer + " stress | reactive animations settle on each child's last source value", async t => {
        const page = await batch(t, renderer, () => {
            const { grid, animation, record } = window.scene;
            window.scene.mount({
                addChildren: grid(i => ({
                    x: animation(0, 24 + i, 10 + i % 8),
                    y$: {
                        value() { return this.prevTargetValue + 10; },
                        steps: 6, interval: 12
                    },
                    done$$() { record("done", i, this.getX(), this.getY()); }
                })),
                finish$$() { record("finish", this.getChildren().map(c => c.getY())); }
            });
        });
        const trace = await settled(page);
        assert.deepEqual(trace.at(-1), ["finish", ids(size).map(i => 34 + i)]);
        assert.deepEqual(ordered(trace.slice(0, -1)), ids(size).map(i => ["done", i, 24 + i, 34 + i]));
    });

    test(renderer + " stress | removing interleaved paused children preserves surviving callbacks and indices", async t => {
        const page = await batch(t, renderer, () => {
            const s = window.scene;
            s.held = new Set();
            s.mount({
                addChildren: s.grid(i => ({
                    x: {
                        ...s.animation(0, 50 + i, 5 + i % 8),
                        pauseOn() {
                            if (i % 3 === 0 || s.release) return false;
                            s.held.add(i);
                            return true;
                        }
                    },
                    done$$() { s.record("done", i, this.getX()); }
                })),
                finish$$() { s.record("finish", this.getChildren().map(c => c.getX())); }
            });
        });
        await page.waitForFunction(() => {
            const { trace, count, held } = window.scene;
            return held.size === 2 * count / 3 && trace.length >= count / 3;
        });
        assert.deepEqual(ordered(await page.evaluate(() => window.scene.trace)),
            ids(size).filter(i => i % 3 === 0).map(i => ["done", i, 50 + i]));
        await page.evaluate(() => {
            const s = window.scene;
            const list = s.root.getChildren().slice();
            s.kept = list.filter((_, i) => i % 3 !== 1);
            for (let i = 1; i < list.length; i += 3) s.root.removeChild(list[i]);
            s.release = true;
            s.api.getRunScheduler().schedule(0, "release survivors");
        });
        const trace = await settled(page);
        const kept = ids(size).filter(i => i % 3 !== 1);
        assert.deepEqual(trace.at(-1), ["finish", kept.map(i => 50 + i)]);
        assert.deepEqual(ordered(trace.slice(0, -1)), kept.map(i => ["done", i, 50 + i]));
        assert.ok(await page.evaluate(() => window.scene.kept.every((child, i) => window.scene.root.getChild(i) === child)));
    });

    test(renderer + " stress | four waves of inactive targets wake only the selected children", async t => {
        const page = await batch(t, renderer, () => {
            const s = window.scene;
            s.mount({
                addChildren: s.grid(i => ({
                    pulse: {
                        active: false,
                        value() {
                            s.record("start", i, s.wave);
                            this.setTarget("x", s.animation(this.getX(), s.wave * 30 + i, 5 + i % 7));
                        }
                    },
                    complete$$() { s.record("end", i, this.getX()); }
                }))
            });
        });
        await page.waitForFunction(() => window.scene.root.isComplete());
        assert.deepEqual(await page.evaluate(() => window.scene.trace), []);
        for (let wave = 1; wave <= 4; wave++) {
            const selected = ids(size).filter(i => (i + wave) % 3 !== 0);
            await page.evaluate(({ wave, selected }) => {
                const s = window.scene;
                s.trace.length = 0;
                s.wave = wave;
                for (const i of selected.reverse()) s.root.getChild(i).activateTarget("pulse", { reset: true });
            }, { wave, selected });
            const trace = await settled(page, "end", selected.length);
            assert.deepEqual(ordered(trace), selected.flatMap(i => [["start", i, wave], ["end", i, wave * 30 + i]]));
        }
    });
}

test("mixed stress | a second wave across four DOM and GPU groups waits for every grandchild", async t => {
    const trace = await run(t, "mixed", () => {
        const { animation, record } = window.scene;
        function branch(renderer, group) {
            return {
                width: 180, height: 100, x: group % 2 * 190, y: Math.floor(group / 2) * 120,
                addChildren: {
                    renderer, instances: 24,
                    value(i) {
                        const id = group * 24 + i;
                        return {
                            width: 6, height: 6, backgroundColor: "crimson", y: Math.floor(i / 8) * 16,
                            x: animation(0, 30 + id, 5 + id % 13),
                            ready$$() { record("ready", id, this.getX()); }
                        };
                    }
                }
            };
        }
        const all = root => root.getChildren().flatMap(host => host.getChildren());
        window.scene.mount({
            left: branch("dom", 0), right: branch("gpu", 1),
            lowerLeft: branch("gpu", 2), lowerRight: branch("dom", 3),
            reverse$$() {
                const list = all(this);
                record("reverse", list.map(c => c.getX()));
                list.forEach((c, i) => c.setTarget("x", animation(c.getX(), 140 - i, 6 + i % 11)));
            },
            finish$$() { record("finish", all(this).map(c => c.getX())); }
        });
    }, { left: "dom", right: "gpu", lowerLeft: "gpu", lowerRight: "dom" });
    assert.deepEqual(ordered(trace.slice(0, -2)), ids(96).map(i => ["ready", i, 30 + i]));
    assert.deepEqual(trace.slice(-2), [["reverse", ids(96).map(i => 30 + i)], ["finish", ids(96).map(i => 140 - i)]]);
});

test("gpu stress | 2,000 particles cross in two axes and paint every destination", async t => {
    const page = await openScene(t, "gpu");
    // Allow for software WebGPU on busy CI runners. The assertions use no elapsed times.
    page.setDefaultTimeout(30000);
    await page.evaluate(() => {
        const { animation, record } = window.scene;
        const colors = ["#ff0000", "#0000ff", "#00ff00", "#ffffff"];
        window.scene.mount({
            renderer: "gpu", width: 300, height: 240, overflow: "clip",
            addChildren: {
                renderer: "gpu", instances: 2000,
                value(i) {
                    const x = i % 50 * 6, y = Math.floor(i / 50) * 6;
                    return {
                        width: 4, height: 4, backgroundColor: colors[i % 2 + (y >= 120 ? 2 : 0)],
                        x: animation(294 - x, x, 8 + i % 7),
                        y: animation(234 - y, y, 8 + i % 11)
                    };
                }
            },
            finish$$() {
                const list = this.getChildren();
                record("finish", list.length, list.findIndex((c, i) =>
                    c.getX() !== i % 50 * 6 || c.getY() !== Math.floor(i / 50) * 6));
            }
        });
    });
    assert.deepEqual(await settled(page), [["finish", 2000, -1]]);
    // Column parity and upper/lower half distinguish stale draws on either axis.
    const points = ids(2000).map(i => [i % 50 * 6 + 2, Math.floor(i / 50) * 6 + 2]);
    const drawn = await frame(page, points);
    assert.equal(drawn.count, 2000);
    const top = [[255, 0, 0, 255], [0, 0, 255, 255]];
    const bottom = [[0, 255, 0, 255], [255, 255, 255, 255]];
    for (const [i, rgba] of drawn.samples.entries()) {
        assert.deepEqual(rgba, (i < 1000 ? top : bottom)[i % 2], "Particle " + i);
    }
});

test("dom stress | finishing alternate native animations leaves their siblings running", async t => {
    const page = await openScene(t);
    // Hold all players at the start until both targets are running on all 32 elements.
    const clock = await page.context().newCDPSession(page);
    await clock.send("Animation.enable");
    await clock.send("Animation.setPlaybackRate", { playbackRate: 0 });
    await page.evaluate(() => {
        const { animation, children, record } = window.scene;
        window.scene.mount({
            addChildren: children(32, i => ({
                width: 6, height: 6,
                x: animation(0, 50 + i, 12 + i % 5), y: animation(0, 120 - i, 10 + i % 7),
                done$$() { record("done", i, this.getX(), this.getY()); }
            })),
            finish$$() { record("finish"); }
        });
    });
    await page.waitForFunction(() => {
        const list = window.scene.root.getChildren();
        return list.length === 32 && list.every(c => c.isKeyAnimating("x") && c.isKeyAnimating("y"));
    });
    const canceled = await page.evaluate(() => window.scene.root.getChildren().filter((_, i) => i % 2 === 0)
        .map(c => [c.cancelAnimation({ mode: "finish" }), c.cancelAnimation({ mode: "finish" })]));
    assert.deepEqual(canceled, ids(16).map(() => [true, false]));
    await page.waitForFunction(() => window.scene.trace.length >= 16);
    const done = ids(32).map(i => ["done", i, 50 + i, 120 - i]);
    assert.deepEqual(ordered(await page.evaluate(() => window.scene.trace)), done.filter((_, i) => i % 2 === 0));
    assert.ok(await page.evaluate(() => window.scene.root.getChildren().every((c, i) =>
        i % 2 === 0 || (c.isKeyAnimating("x") && c.isKeyAnimating("y")))));
    await clock.send("Animation.setPlaybackRate", { playbackRate: 1 });
    const trace = await settled(page);
    assert.deepEqual(trace.at(-1), ["finish"]);
    assert.deepEqual(ordered(trace.slice(0, -1)), done);
    assert.deepEqual(await page.evaluate(() => window.scene.root.getChildren().map(c => {
        const m = new DOMMatrix(getComputedStyle(c.$dom.element).transform);
        return [m.m41, m.m42];
    })), ids(32).map(i => [50 + i, 120 - i]));
});
