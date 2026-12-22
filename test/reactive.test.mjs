import { test } from "node:test";
import assert from "node:assert/strict";
import { run, runSampledX } from "./harness.mjs";

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | $ observes intermediate values and $$ sees the final one", async t => {
        const trace = await runSampledX(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: animation(0, 100, 30),
                    watch$() { record("watch", this.val("x"), this.prevTargetValue); },
                    done$$() { record("done", this.val("x")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace.slice(-2), [["done", 100], ["finish"]]);
        const updates = trace.slice(0, -2);
        assert.ok(updates.some(([key, x]) => key === "watch" && x > 0 && x < 100), JSON.stringify(trace));
        assert.deepEqual(updates.at(-1), ["watch", 100, 100]);
        assert.ok(updates.every(([, x, previous]) => previous === x), JSON.stringify(trace));
        assert.ok(updates.every(([, x], i) => !i || x >= updates[i - 1][1]));
    });

    test(renderer + " | chained $ targets derive values independently for each child", async t => {
        const trace = await runSampledX(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(2, i => ({
                    x: animation(0, 50 + i * 10, 24),
                    double$() { return 2 * this.val("x"); },
                    sample$() { record("sample", i, this.val("double")); },
                    done$$() { record("done", i, this.val("double")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace.at(-1), ["finish"]);
        for (const i of [0, 1]) {
            const child = trace.filter(entry => entry[1] === i);
            const end = 100 + i * 20;
            assert.deepEqual(child.slice(-2), [["sample", i, end], ["done", i, end]]);
            assert.ok(child.some(([, , v]) => v > 0 && v < end), JSON.stringify(child));
        }
    });

    test(renderer + " | a static value schedules its $ follower once", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    seed() { return 42; },
                    read$() { record("read", this.val("seed")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [["read", 42], ["finish"]]);
    });
}