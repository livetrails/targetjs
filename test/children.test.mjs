import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene, run } from "./harness.mjs";

test("activateChild builds distinct nested models from successive arguments", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        window.scene.mount({
            task: {
                active: false,
                value(text) {
                    return {
                        width: 90, height: 40,
                        label: { width: 60, height: 30, html: text }
                    };
                }
            }
        });
    });
    await page.waitForFunction(() => window.scene.root.isComplete());
    assert.equal(await page.evaluate(() => window.scene.root.getChildren().length), 0);
    for (const text of ["first", "second"]) {
        await page.evaluate(text => {
            const { root, api } = window.scene;
            root.activateChild("task", text);
            api.getRunScheduler().schedule(0, "create");
        }, text);
        await page.getByText(text, { exact: true }).waitFor();
    }
    const result = await page.evaluate(() => window.scene.root.getChildren().map(task => {
        const label = task.getChild("label");
        return [task.oid, label.val("html"), label.getParent() === task];
    }));
    assert.deepEqual(result.map(([, ...values]) => values), [["first", true], ["second", true]]);
    assert.notEqual(result[0][0], result[1][0]);
});

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | removing a paused child preserves sibling identities and releases the parent", async t => {
        const page = await openScene(t, renderer);
        await page.evaluate(() => {
            const { record, children, animation } = window.scene;
            const waiting = new Set();
            window.scene.waiting = waiting;
            window.scene.mount({
                addChildren: children(3, i => ({
                    x: {
                        ...animation(0, 40 + i, 8),
                        pauseOn() { waiting.add(i); return !window.scene.released; }
                    },
                    done$$() { record("done", i, this.getX()); }
                })),
                finish$$() { record("finish", this.getChildren().map(c => c.getX())); }
            });
        });
        await page.waitForFunction(() => window.scene.waiting.size === 3);
        await page.evaluate(() => {
            const { root, api } = window.scene;
            const [first, ...rest] = root.getChildren();
            window.scene.rest = rest;
            root.removeChild(first);
            window.scene.released = true;
            api.getRunScheduler().schedule(0, "release");
        });
        await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "finish") && window.scene.root.isComplete());
        const { trace, same } = await page.evaluate(() => {
            const { root, trace, rest } = window.scene;
            return { trace, same: rest.every((c, i) => root.getChild(i) === c) };
        });
        assert.equal(same, true);
        assert.deepEqual(trace.at(-1), ["finish", [41, 42]]);
        assert.deepEqual(trace.slice(0, -1).sort((a, b) => a[1] - b[1]), [["done", 1, 41], ["done", 2, 42]]);
    });

    test(renderer + " | adding a second batch appends children without replaying the first batch", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record } = window.scene;
            let count = 0;
            window.scene.mount({
                addChildren: children(2, () => {
                    const id = ++count;
                    return { stamp() { record("created", id); return id; } };
                }),
                check$$() {
                    if (count === 2) this.activateTarget("addChildren");
                    else record("finish", this.getChildren().map(child => child.val("stamp")));
                }
            });
        });
        assert.deepEqual(trace.at(-1), ["finish", [1, 2, 3, 4]]);
        assert.deepEqual(trace.slice(0, -1).map(([, id]) => id).sort(), [1, 2, 3, 4]);
    });
}
