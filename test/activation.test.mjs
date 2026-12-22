import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene, run } from "./harness.mjs";

async function openMoveScene(t, renderer) {
    const page = await openScene(t, renderer);
    await page.evaluate(() => {
        const { record, children, animation } = window.scene;
        window.scene.mount({
            addChildren: children(1, () => ({
                move: {
                    active: false,
                    value() { record("move"); this.setTarget("x", animation(0, 45, 8)); }
                },
                moved$$() { record("moved", this.getX()); }
            })),
            ready$$() { record("ready"); }
        });
    });
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "ready"));
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["ready"]]);
    return page;
}

async function waitForIdle(page) {
    // A completed model can still have a pending startup timer or render frame.
    // Playwright polls on animation frames. Keep the predicate synchronous
    // so a Promise resolving to false cannot accidentally end the wait.
    await page.waitForFunction(() => {
        const { root, api } = window.scene;
        const scheduler = api.getRunScheduler();
        const gpu = root.particleRuntime;
        const idle = root.isComplete() && !scheduler.runningFlag && !scheduler.domProcessing &&
            !scheduler.slicePending && !scheduler.sliceQueued && !scheduler.rerunId &&
            scheduler.getSnapshot().length === 0 && !root.particleRenderRequested &&
            !gpu?.animationFrameRequested && gpu?.originalCompletionFrame === undefined;
        const last = window.scene.idleFrame;
        if (!idle || (last && last.start === scheduler.runStartTime)) {
            delete window.scene.idleFrame;
            return idle;
        }
        window.scene.idleFrame = { start: scheduler.runStartTime };
        return false;
    });
}

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | inactive child targets and their $$ chain wait for explicit activation", async t => {
        const page = await openMoveScene(t, renderer);
        await page.evaluate(() => {
            window.scene.root.getChild(0).activateTarget("move");
            window.scene.api.getRunScheduler().schedule(0, "activate");
        });
        await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "moved"));
        assert.deepEqual(await page.evaluate(() => window.scene.trace), [["ready"], ["move"], ["moved", 45]]);
    });

    test(renderer + " | activateTarget wakes an idle app without a manual scheduler call", async t => {
        const page = await openMoveScene(t, renderer);
        await waitForIdle(page);
        const before = await page.evaluate(() => {
            const { api, root } = window.scene;
            const child = root.getChild(0);
            const gpu = child instanceof api.ParticleChild;
            return {
                renderer: gpu ? "gpu" : "dom",
                connected: gpu ? root.particleRenderer?.canvas?.isConnected : child.$dom?.element?.isConnected,
                x: child.getX()
            };
        });
        assert.deepEqual(before, { renderer, connected: true, x: 0 });

        // This call comes from outside the framework, with no input event to wake it.
        const previousRun = await page.evaluate(() => {
            const { api, root } = window.scene;
            const lastRun = api.getRunScheduler().runStartTime;
            root.getChild(0).activateTarget("move");
            return lastRun;
        });
        await page.waitForFunction(last => window.scene.api.getRunScheduler().runStartTime > last, previousRun);
        await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "moved"));
        await waitForIdle(page);
        assert.deepEqual(await page.evaluate(() => window.scene.trace), [["ready"], ["move"], ["moved", 45]]);
    });

    test(renderer + " | replacing an imperative animation releases its waiter and keeps the latest value", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(1),
                replace$$() {
                    const child = this.getChild(0);
                    child.setTarget("x", animation(0, 180, 50));
                    child.setTarget("x", animation(0, 40, 8));
                },
                finish$$() { record("finish", this.getChild(0).getX()); }
            });
            window.scene.afterIdle = root => record("idle", root.getChild(0).getX());
        });
        assert.deepEqual(trace, [["finish", 40], ["idle", 40]]);
    });
}

test("reset gives each activation its own argument and restarts the chain", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            greet: { active: false, value(name) { record("greet", name); return name.toUpperCase(); } },
            next$$() { record("next", this.val("greet")); }
        });
    });
    await page.waitForFunction(() => window.scene.root.isComplete());
    for (const [i, name] of ["one", "two"].entries()) {
        await page.evaluate(name => {
            const { root, api } = window.scene;
            root.activateTarget("greet", name, { reset: true });
            api.getRunScheduler().schedule(0, "greet");
        }, name);
        await page.waitForFunction(n => window.scene.trace.length >= n && window.scene.root.isComplete(), 2 * (i + 1));
    }
    assert.deepEqual(await page.evaluate(() => window.scene.trace),
        [["greet", "one"], ["next", "ONE"], ["greet", "two"], ["next", "TWO"]]);
});

test("cancelAnimation in finish mode commits the destination and releases $$ exactly once", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        const { record, animation } = window.scene;
        window.scene.mount({
            box: {
                width: 30, height: 30, x: animation(0, 120, 1200),
                done$$() { record("done", this.getX()); }
            },
            finish$$() { record("finish"); }
        });
    });
    await page.waitForFunction(() => window.scene.root.getChild("box")?.animatingMap?.has("x"));
    assert.equal(await page.evaluate(() => {
        const { root, api } = window.scene;
        const canceled = root.getChild("box").cancelAnimation({ mode: "finish" });
        api.getRunScheduler().schedule(0, "cancel");
        return canceled;
    }), true);
    await page.waitForFunction(() => window.scene.root.isComplete());
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["done", 120], ["finish"]]);
    assert.equal(await page.locator("#box").evaluate(el => new DOMMatrix(getComputedStyle(el).transform).m41), 120);
});

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | activating one inactive chain leaves its neighbor asleep across repeated activations", async t => {
        const page = await openScene(t, renderer);
        await page.evaluate(() => {
            const { children, animation, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    expand: {
                        active: false,
                        value() { record("expand"); this.setTarget("x", animation(this.getX(), 60, 6)); }
                    },
                    opened$$() { record("opened", this.getX()); },
                    collapse: {
                        active: false,
                        value() { record("collapse"); this.setTarget("x", animation(this.getX(), 0, 6)); }
                    },
                    closed$$() { record("closed", this.getX()); }
                }))
            });
        });
        await waitForIdle(page);
        assert.deepEqual(await page.evaluate(() => window.scene.trace), []);
        for (const [index, key] of ["expand", "collapse", "expand"].entries()) {
            await page.evaluate(key => { window.scene.root.getChild(0).activateTarget(key); }, key);
            await page.waitForFunction(n => window.scene.trace.length >= n, 2 * (index + 1));
            await waitForIdle(page);
        }
        assert.deepEqual(await page.evaluate(() => window.scene.trace), [
            ["expand"], ["opened", 60], ["collapse"], ["closed", 0], ["expand"], ["opened", 60]
        ]);
    });

    test(renderer + " | simultaneous idle activations use each child's own animation and callback", async t => {
        const page = await openScene(t, renderer);
        await page.evaluate(() => {
            const { children, animation, record } = window.scene;
            window.scene.mount({
                addChildren: children(3, i => ({
                    opacity: {
                        active: false, ...animation(1, (i + 1) / 4, 6 + i * 3),
                        onComplete() { record("end", i, this.val("opacity")); }
                    },
                    shown$$() { record("shown", i, this.val("opacity")); }
                }))
            });
        });
        await waitForIdle(page);
        assert.deepEqual(await page.evaluate(() => window.scene.trace), []);
        await page.evaluate(() => {
            const root = window.scene.root;
            for (const i of [2, 0]) root.getChild(i).activateTarget("opacity");
        });
        await page.waitForFunction(() => window.scene.trace.filter(([key]) => key === "shown").length >= 2);
        await waitForIdle(page);
        const trace = await page.evaluate(() => window.scene.trace);
        assert.equal(trace.length, 4);
        for (const i of [0, 2]) {
            const alpha = (i + 1) / 4;
            assert.deepEqual(trace.filter(([, id]) => id === i), [["end", i, alpha], ["shown", i, alpha]]);
        }
    });
}

test("idle activation passes zero, false and empty strings without reusing a previous argument", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            accept: { active: false, value(arg) { record("arg", arg); return arg; } },
            read$$() { record("read", this.val("accept")); }
        });
    });
    const args = ["original", 0, false, ""];
    for (const [i, arg] of args.entries()) {
        await waitForIdle(page);
        await page.evaluate(arg => { window.scene.root.activateTarget("accept", arg, { reset: true }); }, arg);
        await page.waitForFunction(n => window.scene.trace.length >= n, 2 * (i + 1));
    }
    await waitForIdle(page);
    assert.deepEqual(await page.evaluate(() => window.scene.trace),
        args.flatMap(value => [["arg", value], ["read", value]]));
});

test("activateChild from idle mounts and wires the new child's own click handler", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            task: {
                active: false, value(name) {
                    return {
                        width: 90, height: 40, html: name,
                        onClick() { record("clicked", name); this.setTarget("html", "Done " + name); }
                    };
                }
            }
        });
    });
    for (const name of ["One", "Two"]) {
        await waitForIdle(page);
        await page.evaluate(name => { window.scene.root.activateChild("task", name); }, name);
        await page.getByText(name, { exact: true }).waitFor();
    }
    await page.getByText("Two", { exact: true }).click();
    await page.getByText("Done Two", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => [
        window.scene.trace, window.scene.root.getChildren().map(c => c.val("html"))
    ]), [[["clicked", "Two"]], ["One", "Done Two"]]);
});

test("finishing a multi-property animation twice leaves the sibling's animation running", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        const { record, animation } = window.scene;
        window.scene.mount({
            box: {
                width: 20, height: 20, x: animation(0, 100, 1200), opacity: animation(1, 0.25, 900),
                done$$() { record("box", this.getX(), this.val("opacity")); }
            },
            other: {
                width: 20, height: 20, x: animation(0, 180, 1500),
                done$$() { record("other", this.getX()); }
            },
            finish$$() { record("finish"); }
        });
    });
    await page.waitForFunction(() => {
        const { root } = window.scene;
        return root.getChild("box")?.animatingMap?.size === 2 && root.getChild("other")?.animatingMap?.has("x");
    });
    assert.deepEqual(await page.evaluate(() => {
        const box = window.scene.root.getChild("box");
        return [box.cancelAnimation({ mode: "finish" }), box.cancelAnimation({ mode: "finish" })];
    }), [true, false]);
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "box"));
    assert.deepEqual(await page.evaluate(() => {
        const { root, trace } = window.scene;
        const style = getComputedStyle(document.getElementById("box"));
        return [trace, new DOMMatrix(style.transform).m41, Number(style.opacity), root.getChild("other").isKeyAnimating("x")];
    }), [[["box", 100, 0.25]], 100, 0.25, true]);
    assert.equal(await page.evaluate(() => window.scene.root.getChild("other").cancelAnimation({ mode: "finish" })), true);
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "finish"));
    await waitForIdle(page);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["box", 100, 0.25], ["other", 180], ["finish"]]);
});

test("cancelAnimation resume continues a sampled value and fires the original completion once", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        const { animation, record } = window.scene;
        window.scene.mount({
            box: {
                width: 20, height: 20,
                x: { ...animation(0, 120, 200), onComplete() { record("end", this.getX()); } },
                done$$() { record("done", this.getX()); }
            },
            finish$$() { record("finish"); }
        });
    });
    await page.waitForFunction(() => window.scene.root.getChild("box")?.animatingMap?.has("x"));
    const sample = await page.evaluate(() => {
        const { api, root } = window.scene;
        const box = root.getChild("box");
        const manager = api.getAnimationManager();
        const { anim } = manager.recordMap.get(manager.getRecordId(box, "x"));
        anim.pause();
        anim.currentTime = anim.effect.getTiming().duration / 2;
        const result = box.cancelAnimation({ mode: "resume" });
        api.getRunScheduler().schedule(0, "resume");
        return [result, box.getX(), window.scene.trace.length];
    });
    assert.deepEqual(sample, [true, 60, 0]);
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "finish"));
    await waitForIdle(page);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["end", 120], ["done", 120], ["finish"]]);
});
