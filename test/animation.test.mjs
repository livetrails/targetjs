import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "./harness.mjs";

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | a finite cycle count runs exactly three times before $$", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record } = window.scene;
            let n = 0;
            window.scene.mount({
                addChildren: children(1, () => ({
                    phase: {
                        cycles: 3, interval: 16,
                        value() { record("cycle", ++n); return n; }
                    },
                    next$$() { record("next", this.val("phase")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [["cycle", 1], ["cycle", 2], ["cycle", 3], ["next", 3], ["finish"]]);
    });

    test(renderer + " | loop stops when its predicate becomes false", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record } = window.scene;
            let n = 0;
            window.scene.mount({
                addChildren: children(1, () => ({
                    tick: {
                        interval: 16,
                        value() { record("tick", ++n); return n; },
                        loop() { return n < 3; }
                    }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace.filter(([key]) => key === "tick"), [["tick", 1], ["tick", 2], ["tick", 3]]);
        assert.equal(trace.filter(([key]) => key === "finish").length, 1);
    });

    test(renderer + " | pauseOn holds a value until released, then resumes to the endpoint", async t => {
        const trace = await run(t, renderer, () => {
            const { children, animation, record } = window.scene;
            let checks = 0;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: {
                        ...animation(0, 84, 10),
                        pauseOn() {
                            if (++checks > 3) return false;
                            record("held", this.getX());
                            return true;
                        }
                    },
                    next$$() { record("next", this.getX()); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [["held", 0], ["held", 0], ["held", 0], ["next", 84], ["finish"]]);
    });

    test(renderer + " | step-end easing never publishes an interpolated position", async t => {
        const trace = await run(t, renderer, () => {
            const { api, children, animation, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: {
                        ...animation(0, 80, 20), easing: api.Easing.STEP_END,
                        onValueChange(value) { record("position", value); }
                    },
                    next$$() { record("next", this.getX()); }
                })),
                finish$$() { record("finish"); }
            });
        });
        const samples = trace.filter(([name]) => name === "position").map(([, x]) => x);
        assert.ok(samples.every(x => x === 0 || x === 80), JSON.stringify(samples));
        assert.equal(samples.at(-1), 80);
        assert.deepEqual(trace.slice(-2), [["next", 80], ["finish"]]);
    });
}
