import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";
import { frame, near } from "./gpu-frame.mjs";

// Keep the interrupted leg well beyond the harness timeout. A stale owner
// cannot make these tests pass just by eventually reaching its own endpoint.
async function mount(t, renderer, setup, hostName = "") {
    const page = await openScene(t, renderer);
    await page.evaluate(setup);
    await page.waitForFunction(({ renderer, hostName }) => {
        const { api, root } = window.scene;
        const host = hostName ? root.getChild(hostName) : root;
        const child = host?.getChild(0);
        const layer = host?.particleRenderer;
        return renderer === "dom" ? child instanceof api.TModel && child.$dom?.element?.isConnected :
            child instanceof api.ParticleChild && layer?.context instanceof GPUCanvasContext &&
            layer.canvas.isConnected && layer.particleCount > 0 && !layer.failed;
    }, { renderer, hostName });
    return page;
}

async function inFlight(page, hostName = "") {
    await page.waitForFunction(name => {
        const { root } = window.scene;
        const child = (name ? root.getChild(name) : root).getChild(0);
        return child.getX() > 0 && child.getX() < 240;
    }, hostName);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), []);
}

async function settled(page, key = "finish") {
    try {
        await page.waitForFunction(key => {
            const { root, api, trace } = window.scene;
            const scheduler = api.getRunScheduler();
            const idle = (!key || trace.some(([k]) => k === key)) && root.isComplete() &&
                !scheduler.runningFlag && !scheduler.domProcessing && !scheduler.rerunId &&
                !scheduler.slicePending && !scheduler.sliceQueued && !scheduler.getSnapshot().length &&
                !root.particleRenderRequested && !root.particleRuntime?.animationFrameRequested &&
                !api.getAnimationManager().recordMap.size && !root.particleRuntime?.activeRenderExecutions.size;
            const last = window.scene.idleFrame;
            window.scene.idleFrame = idle ? scheduler.runStartTime : undefined;
            return idle && last === scheduler.runStartTime;
        }, key);
    } catch (error) {
        const info = await page.evaluate(() => {
            const { root, trace, api } = window.scene;
            return { trace, blockers: api.TargetUtil.getCompletionBlockers(root).map(b => b.name),
                models: [root, ...root.getChildren()].map(c => [c.getX(), c.getY(),
                    Object.fromEntries(Object.entries(c.targetValues ?? {}).map(([k, v]) => [k, v.status]))]) };
        });
        assert.fail(JSON.stringify(info) + " " + error.message);
    }
    return page.evaluate(() => {
        delete window.scene.idleFrame;
        return window.scene.trace;
    });
}

// Check logical and painted coordinates separately. An obsolete native
// transform or a missing GPU redraw can leave them out of sync.
async function position(page, renderer, x, y = 0, hostName = "") {
    const logical = await page.evaluate(name => {
        const { root } = window.scene;
        const child = (name ? root.getChild(name) : root).getChild(0);
        return [child.getX(), child.getY()];
    }, hostName);
    assert.deepEqual(logical, [x, y]);
    if (renderer === "gpu") {
        near((await frame(page, [], hostName)).bounds, [x, y, x + 32, y + 32]);
    } else {
        const at = await page.evaluate(name => {
            const { root } = window.scene;
            const el = (name ? root.getChild(name) : root).getChild(0).$dom.element;
            const matrix = new DOMMatrix(getComputedStyle(el).transform);
            return [matrix.m41, matrix.m42];
        }, hostName);
        near(at, [x, y]);
    }
}

// A repeating group owns the transform of its descendants. Finishing the
// first leg must land at the end of the whole sequence without restarting.
async function finishRepeatingGroup(t, renderer) {
    const group = await openScene(t, renderer);
    await group.evaluate(renderer => {
        const s = window.scene;
        s.mount({
            renderer, overflow: "clip",
            arm: {
                width: 32, height: 32, y: 0,
                x: { value: [0, 240, 90], steps: 1200, interval: 12, cycles: 3 },
                chip: { width: 32, height: 32, x: 0, y: 0, backgroundColor: "red" }
            }
        });
    }, renderer);
    await group.waitForFunction(() => {
        const x = window.scene.root.getChild("arm")?.getX();
        return x > 0 && x < 240;
    });
    assert.deepEqual(await group.evaluate(() => {
        const arm = window.scene.root.getChild("arm");
        const result = [!!arm.isGpuGroup, arm.cancelAnimation({ mode: "finish" }), arm.cancelAnimation({ mode: "finish" })];
        window.scene.api.getRunScheduler().schedule(0, "group-finish");
        return result;
    }), [renderer === "gpu", true, false]);
    await settled(group, null);
    await position(group, renderer, 90);
}

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | snapping over a running declarative x leaves y and the parent barrier intact", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({
                overflow: "clip",
                addChildren: s.children(1, () => ({
                    x: { ...s.animation(0, 240, 1200), onComplete() { s.record("stale"); } },
                    y: { ...s.animation(0, 60, 120), onComplete() { s.record("y", this.getX()); } }
                })),
                finish$$() { s.record("finish", this.getChild(0).getX(), this.getChild(0).getY()); }
            });
        });
        await inFlight(page);
        await page.evaluate(() => {
            const { root, api } = window.scene;
            root.getChild(0).setTarget("x", 85);
            api.getRunScheduler().schedule(0, "snap");
        });
        assert.deepEqual(await settled(page), [["y", 85], ["finish", 85, 60]]);
        await position(page, renderer, 85, 60);
    });

    test(renderer + " | replacing an in-flight imperative list drops its remaining legs and waits for the winner", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({
                overflow: "clip", addChildren: s.children(1),
                launch$$() { this.getChild(0).setTarget("x", { value: [0, 240, 180], steps: [1200, 5], interval: 12 }); },
                finish$$() { s.record("finish", this.getChild(0).getX()); }
            });
        });
        await inFlight(page);
        await page.evaluate(() => {
            const { root, api, animation } = window.scene;
            const child = root.getChild(0);
            child.setTarget("x", animation(child.getX(), 72, 10));
            api.getRunScheduler().schedule(0, "replace");
        });
        assert.deepEqual(await settled(page), [["finish", 72]]);
        await position(page, renderer, 72);
    });

    test(renderer + " | parent and grandparent writes to one child release both chains at the winning value", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({
                panel: {
                    width: 400, height: 300, overflow: "clip",
                    addChildren: s.children(1),
                    first$$() { this.getChild(0).setTarget("x", s.animation(0, 240, 1200)); },
                    finish$$() { s.record("finish", this.getChild(0).getX()); }
                },
                redirect: {
                    active: false,
                    value() {
                        const child = this.getChild("panel").getChild(0);
                        child.setTarget("x", s.animation(child.getX(), 130, 8));
                    }
                },
                redirected$$() { s.record("redirected", this.getChild("panel").getChild(0).getX()); }
            });
        }, "panel");
        await inFlight(page, "panel");
        await page.evaluate(() => { window.scene.root.activateTarget("redirect"); });
        // Either owner can be notified first, but both must see the new endpoint.
        assert.deepEqual((await settled(page, "redirected")).sort(), [["finish", 130], ["redirected", 130]]);
        await position(page, renderer, 130, 0, "panel");
    });

    test(renderer + " | onComplete reactivates its own target before the parent advances", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({
                overflow: "clip",
                addChildren: s.children(1, () => ({
                    x: {
                        steps: 8, interval: 12,
                        value() { return s.reversed ? [120, 20] : [0, 120]; },
                        onComplete() {
                            s.record("end", this.getX());
                            if (!s.reversed) {
                                s.reversed = true;
                                this.activateTarget("x");
                            }
                        }
                    }
                })),
                finish$$() { s.record("finish", this.getChild(0).getX()); }
            });
        });
        assert.deepEqual(await settled(page), [["end", 120], ["end", 20], ["finish", 20]]);
        await position(page, renderer, 20);
    });

    test(renderer + " | removing the only moving child releases the waiting parent without late callbacks", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({
                addChildren: s.children(1, () => ({
                    x: { ...s.animation(0, 240, 1200), onComplete() { s.record("stale"); } },
                    done$$() { s.record("detached"); }
                })),
                finish$$() { s.record("finish", this.getChildren().length); }
            });
        });
        await inFlight(page);
        await page.evaluate(() => {
            const { root, api } = window.scene;
            root.removeChild(root.getChild(0));
            api.getRunScheduler().schedule(0, "remove");
        });
        assert.deepEqual(await settled(page), [["finish", 0]]);
    });

    test(renderer + " | finish skips remaining list segments and cycles and releases both barriers once", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({
                overflow: "clip",
                addChildren: s.children(1, () => ({
                    x: { value: [0, 240, 90], steps: [1200, 1200], interval: 12, onComplete() { s.record("end", this.getX()); } },
                    done$$() { s.record("done", this.getX()); }
                })),
                finish$$() { s.record("finish", this.getChild(0).getX()); }
            });
        });
        await inFlight(page);
        assert.deepEqual(await page.evaluate(() => {
            const { root, api } = window.scene;
            const child = root.getChild(0);
            const results = [child.cancelAnimation({ mode: "finish" }), child.cancelAnimation({ mode: "finish" })];
            api.getRunScheduler().schedule(0, "finish");
            return results;
        }), [true, false]);
        assert.deepEqual(await settled(page), [["end", 90], ["done", 90], ["finish", 90]]);
        await position(page, renderer, 90);
        await finishRepeatingGroup(t, renderer);
    });

    test(renderer + " | hold freezes a running property and a subsequent write takes over", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({
                overflow: "clip",
                addChildren: s.children(1, () => ({
                    x: { ...s.animation(0, 240, 1200), onComplete() { s.record("stale"); } }
                })),
                finish$$() { s.record("finish"); }
            });
        });
        await inFlight(page);
        const [held, x, later] = await page.evaluate(async () => {
            const { root } = window.scene;
            const child = root.getChild(0);
            const held = child.cancelAnimation({ mode: "hold" });
            const x = child.getX();
            for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
            return [held, x, child.getX()];
        });
        assert.equal(held, true);
        assert.ok(x > 0 && x < 240);
        assert.equal(later, x);
        await page.evaluate(() => {
            const { root, api, animation } = window.scene;
            const child = root.getChild(0);
            child.setTarget("x", animation(child.getX(), 145, 8));
            api.getRunScheduler().schedule(0, "replacement");
        });
        assert.deepEqual(await settled(page), [["finish"]]);
        await position(page, renderer, 145);
    });

    test(renderer + " | resume preserves forward progress and completes the interrupted chain once", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.samples = [];
            s.mount({
                overflow: "clip",
                addChildren: s.children(1, () => ({
                    x: { ...s.animation(0, 240, 120), onValueChange(x) { s.samples.push(x); },
                        onComplete() { s.record("end", this.getX()); } },
                    done$$() { s.record("done", this.getX()); }
                })),
                finish$$() { s.record("finish"); }
            });
        });
        await inFlight(page);
        assert.equal(await page.evaluate(() => {
            const { root, api } = window.scene;
            const result = root.getChild(0).cancelAnimation({ mode: "resume" });
            api.getRunScheduler().schedule(0, "resume");
            return result;
        }), true);
        assert.deepEqual(await settled(page), [["end", 240], ["done", 240], ["finish"]]);
        const samples = await page.evaluate(() => window.scene.samples);
        assert.ok(samples.some(v => v > 0 && v < 240));
        assert.ok(samples.every((v, i) => !i || v >= samples[i - 1]), JSON.stringify(samples));
        assert.equal(samples.at(-1), 240);
        await position(page, renderer, 240);
    });

    test(renderer + " | finishing an imperative batch isolates siblings and preserves the caller's waiter", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({
                addChildren: s.children(2),
                launch$$() {
                    for (const [i, c] of this.getChildren().entries()) {
                        c.setTarget({ x: s.animation(0, 240 - i, 1200), y: s.animation(i * 40, 100 + i, 1200) });
                    }
                },
                finish$$() { s.record("finish", this.getChildren().map(c => [c.getX(), c.getY()])); }
            });
        });
        await inFlight(page);
        assert.deepEqual(await page.evaluate(async () => {
            const { root, api, trace } = window.scene;
            const [a, b] = root.getChildren();
            const first = a.cancelAnimation({ mode: "finish" });
            await new Promise(requestAnimationFrame);
            const mid = [first, a.getX(), a.getY(), b.getX() < 239, b.getY() < 101, trace.slice()];
            const second = b.cancelAnimation({ mode: "finish" });
            api.getRunScheduler().schedule(0, "finish-batch");
            return [...mid, second];
        }), [true, 240, 100, true, true, [], true]);
        assert.deepEqual(await settled(page), [["finish", [[240, 100], [239, 101]]]]);
    });

    test(renderer + " | restore discards an active write and the restored child accepts another interruption", async t => {
        const page = await mount(t, renderer, () => {
            const s = window.scene;
            s.mount({ overflow: "clip", addChildren: s.children(1), ready$$() { s.record("ready"); } });
        });
        assert.deepEqual(await settled(page, "ready"), [["ready"]]);
        const start = async () => {
            await page.evaluate(() => {
                const { root, api, animation } = window.scene;
                root.getChild(0).setTarget("x", animation(0, 240, 1200));
                api.getRunScheduler().schedule(0, "start");
            });
            await page.waitForFunction(() => {
                const x = window.scene.root.getChild(0).getX();
                return x > 0 && x < 240;
            });
        };
        await page.evaluate(async () => {
            const { root, api } = window.scene;
            await api.state().store("before", { root, format: "memory" });
        });
        await start();
        await page.evaluate(async () => {
            const { root, api } = window.scene;
            await api.state().restore("before", { root });
        });
        await settled(page, "ready");
        await position(page, renderer, 0);
        await start();
        await page.evaluate(() => {
            const { root, api } = window.scene;
            root.getChild(0).setTarget("x", 95);
            api.getRunScheduler().schedule(0, "interrupt");
        });
        assert.deepEqual(await settled(page, "ready"), [["ready"]]);
        await position(page, renderer, 95);
    });
}
