import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene, run, runSampledX } from "./harness.mjs";

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | child onComplete runs exactly once before its $$ continuation", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: {
                        value: [0, 90, 30], steps: [8, 6], interval: 12,
                        onComplete() { record("complete", this.val("x"), this.key); }
                    },
                    next$$() { record("next", this.val("x")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [["complete", 30, "x"], ["next", 30], ["finish"]]);
    });

    test(renderer + " | child onValueChange receives current and previous values", async t => {
        const trace = await runSampledX(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: {
                        ...animation(0, 80, 28),
                        onValueChange(value, previous) { record("change", value, previous, this.val("x")); }
                    }
                })),
                finish$$() { record("finish"); }
            });
        });
        const changes = trace.filter(([key]) => key === "change");
        assert.ok(changes.some(([, value]) => value > 0 && value < 80), JSON.stringify(trace));
        assert.equal(changes.at(-1)[1], 80);
        changes.forEach(([, value, previous, current], i) => {
            assert.equal(current, value);
            if (i) assert.equal(previous, changes[i - 1][1]);
        });
        assert.deepEqual(trace.at(-1), ["finish"]);
    });

    test(renderer + " | child onUpdate identifies the model and property being animated", async t => {
        const trace = await runSampledX(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: {
                        ...animation(0, 60, 24),
                        onUpdate(model, key) { record("update", model === this, key, this.val("x")); }
                    }
                })),
                finish$$() { record("finish"); }
            });
        });
        const updates = trace.filter(([key]) => key === "update");
        assert.ok(updates.some(([, , , x]) => x > 0 && x < 60), JSON.stringify(trace));
        assert.ok(updates.every(([, same, key]) => same && key === "x"), JSON.stringify(updates));
        assert.deepEqual(trace.at(-1), ["finish"]);
    });
}

for (const key of ["x", "x$$"]) {
    test("dom | " + key + " reports each changed value even when frames share a step", async t => {
        const page = await openScene(t);
        // Freeze native time before mounting. With a busy runner step 1 can
        // otherwise fire before pause(), and clearing the trace cannot undo it.
        const clock = await page.context().newCDPSession(page);
        await clock.send("Animation.enable");
        await clock.send("Animation.setPlaybackRate", { playbackRate: 0 });
        await page.evaluate(key => {
            const { children, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    seed() { return 1; },
                    [key]: {
                        value: [0, 80], steps: 4, interval: 1000,
                        onValueChange(value, previous) { record("change", value, previous, this.val("x")); },
                        onUpdate() { record("update", this.getTargetStep(key)); }
                    },
                    done$$() { record("done", this.getX()); }
                })),
                finish$$() { record("finish"); }
            });
        }, key);
        await page.waitForFunction(key => window.scene.root.getChild(0)?.animatingMap?.has(key), key);

        // Seek a real paused Web Animation in a single task. Samples at 15 and
        // 25 both round to step 1. Reading 25 twice must produce only one change.
        const steps = await page.evaluate(key => {
            const { api, root, trace } = window.scene;
            const manager = api.getAnimationManager();
            const record = manager.recordMap.get(manager.getRecordId(root.getChild(0), key));
            const { anim } = record;
            anim.pause();
            const sample = fraction => {
                anim.currentTime = fraction * anim.effect.getTiming().duration;
                api.AnimationUtil.updateTModelFromRecord(record);
            };
            sample(0);
            trace.length = 0;
            for (const fraction of [1 / 16, 3 / 16, 5 / 16, 5 / 16, 8 / 16, 15 / 16, 1]) sample(fraction);
            const updates = trace.filter(([name]) => name === "update").map(([, step]) => step);
            anim.finish();
            return updates;
        }, key);
        await clock.send("Animation.setPlaybackRate", { playbackRate: 1 });
        await page.waitForFunction(() => window.scene.trace.some(([name]) => name === "finish"));
        const trace = await page.evaluate(() => window.scene.trace.filter(([name]) => name !== "update"));
        assert.deepEqual(trace, [
            ["change", 5, 0, 5], ["change", 15, 5, 15], ["change", 25, 15, 25],
            ["change", 40, 25, 40], ["change", 75, 40, 75], ["change", 80, 75, 80],
            ["done", 80], ["finish"]
        ]);
        assert.deepEqual(steps, [1, 2, 4], "Extra samples must not re-fire the step hooks");
    });
}