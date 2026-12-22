import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene, run } from "./harness.mjs";

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | successive x targets carry the previous value through a reversal and back to zero", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            const leg = (id, from, to) => ({
                ...animation(from, to, 10),
                onValueChange(value, previous) { record("change", id, value, previous, this.getX()); },
                onComplete() { record("end", id, this.getX()); }
            });
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: leg(1, 0, 80),
                    x$$: leg(2, 80, 20),
                    x$$$: leg(3, 20, 0),
                    done$$() { record("done", this.getX()); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace.filter(([event]) => event !== "change"), [
            ["end", 1, 80], ["end", 2, 20], ["end", 3, 0], ["done", 0], ["finish"]
        ]);
        let last = 0, leg = 1;
        for (const [event, id, value, previous, current] of trace) {
            if (event === "change") {
                assert.equal(id, leg);
                assert.equal(previous, last, JSON.stringify(trace));
                assert.equal(value, current);
                assert.notEqual(value, last);
                last = value;
            } else if (event === "end") {
                assert.equal(value, last);
                leg++;
            }
        }
    });

    test(renderer + " | concurrent x and opacity callbacks keep independent values and owners", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(2, i => {
                    const track = (key, start, end, steps) => ({
                        ...animation(start, end, steps),
                        onValueChange(value, previous) {
                            record("sample", i, key, this === window.scene.root.getChild(i),
                                this.val(key), value, previous);
                        },
                        onComplete() { record("end", i, key, this.val(key)); }
                    });
                    return {
                        x: track("x", 0, 30 + i, i ? 12 : 6),
                        opacity: track("opacity", 1, i ? 0.25 : 0.5, i ? 6 : 12),
                        done$$() { record("done", i, this.getX(), this.val("opacity")); }
                    };
                }),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace.at(-1), ["finish"]);
        for (const i of [0, 1]) {
            const entries = trace.filter(([, id]) => id === i);
            const alpha = i ? 0.25 : 0.5;
            assert.deepEqual(entries.at(-1), ["done", i, 30 + i, alpha]);
            for (const [key, start, end] of [["x", 0, 30 + i], ["opacity", 1, alpha]]) {
                let last = start;
                const stream = entries.filter(([, , name]) => name === key);
                for (const [event, , , same, current, value, previous] of stream.slice(0, -1)) {
                    assert.deepEqual([event, same, current, previous], ["sample", true, value, last]);
                    assert.notEqual(value, last);
                    last = value;
                }
                assert.equal(last, end);
                assert.deepEqual(stream.at(-1), ["end", i, key, end]);
            }
        }
    });

    test(renderer + " | a callback-only static style completes once before its child and parent continuations", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    opacity: { value: 0.5, onComplete() { record("complete", this.val("opacity")); } },
                    ready$$() { record("ready", this.val("opacity")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [["complete", 0.5], ["ready", 0.5], ["finish"]]);
    });

    test(renderer + " | a custom target handles repeated and falsy values without duplicate change notifications", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => {
                    const values = [9, 9, 0, 0, 4];
                    let index = 0;
                    return {
                        score: {
                            cycles: values.length, interval: 12,
                            value() { return values[index++]; },
                            onValueChange(value, previous) { record("change", value, previous, this.val("score")); },
                            onComplete() { record("complete", this.val("score")); }
                        },
                        after$$() { record("child", this.val("score")); }
                    };
                }),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [
            ["change", 9, undefined, 9], ["change", 0, 9, 0], ["change", 4, 0, 4],
            ["complete", 4], ["child", 4], ["finish"]
        ]);
    });

    test(renderer + " | the last reactive animation settles before the child and parent $$ targets", async t => {
        const trace = await run(t, renderer, () => {
            const { animation, record, children } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: animation(0, 60, 8),
                    y$: {
                        value() { record("read", this.prevTargetValue); return this.prevTargetValue + 5; },
                        steps: 12, interval: 12
                    },
                    done$$() { record("child", this.getX(), this.getY()); }
                })),
                finish$$() { record("finish", this.getChild(0).getY()); }
            });
        });
        assert.deepEqual(trace.slice(-3), [["read", 60], ["child", 60, 65], ["finish", 65]]);
        assert.equal(trace.filter(([key]) => key === "child").length, 1);
    });

    test(renderer + " | $ links to a static sibling even after an unrelated animation", async t => {
        const trace = await run(t, renderer, () => {
            const { animation, record, children } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: animation(0, 75, 10),
                    opacity: 0.5,
                    copy$() { record("copy", this.prevTargetValue); return this.prevTargetValue; },
                    done$$() { record("child", this.getX(), this.val("copy")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [["copy", 0.5], ["child", 75, 0.5], ["finish"]]);
    });

    test(renderer + " | a parent waits for a callback to animate both siblings", async t => {
        const trace = await run(t, renderer, () => {
            const { animation, record, children } = window.scene;
            window.scene.mount({
                addChildren: children(2),
                launch$$: {
                    value() { record("launch"); },
                    onComplete() {
                        record("callback");
                        this.getChildren().forEach((child, i) => child.setTarget("x", animation(0, 40 + i, 6 + i * 5)));
                    }
                },
                finish$$() { record("finish", this.getChildren().map(child => child.getX())); }
            });
            window.scene.afterIdle = root => record("idle", root.getChildren().map(child => child.getX()));
        });
        assert.deepEqual(trace, [["launch"], ["callback"], ["finish", [40, 41]], ["idle", [40, 41]]]);
    });

    test(renderer + " | replacing x leaves the concurrent y animation and its $$ waiter intact", async t => {
        const trace = await run(t, renderer, () => {
            const { animation, record, children } = window.scene;
            window.scene.mount({
                addChildren: children(2),
                move$$() {
                    this.getChildren().forEach((child, i) => {
                        child.setTarget({ x: animation(0, 120 + i, 24), y: animation(i * 40, 90 + i, 14) });
                    });
                    this.getChild(0).setTarget("x", animation(0, 20, 5));
                },
                finish$$() { record("finish", this.getChildren().map(c => [c.getX(), c.getY()])); }
            });
            window.scene.afterIdle = root => record("idle", root.getChildren().map(c => [c.getX(), c.getY()]));
        });
        const final = [[20, 90], [121, 91]];
        assert.deepEqual(trace, [["finish", final], ["idle", final]]);
    });
}

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | a scalar target's onComplete can start child work before the next $$", async t => {
        const trace = await run(t, renderer, () => {
            const { children, animation, record } = window.scene;
            window.scene.mount({
                addChildren: children(1),
                trigger$$: {
                    value: 7,
                    onComplete() {
                        record("start", this.val("trigger"));
                        this.getChild(0).setTarget("opacity", animation(1, 0.25, 12));
                    }
                },
                finish$$() { record("finish", this.getChild(0).val("opacity")); }
            });
        });
        assert.deepEqual(trace, [["start", 7], ["finish", 0.25]]);
    });
}

test("dom | a late sample from a replaced native animation cannot overwrite a new activation", async t => {
    const page = await openScene(t);
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            box: {
                width: 24, height: 24,
                x: {
                    value() { return [0, window.scene.limit ?? 100]; },
                    steps: 80, interval: 100,
                    onValueChange(x) { record("change", x); },
                    onComplete() { record("end", this.getX()); }
                },
                done$$() { record("done", this.getX()); }
            }
        });
    });
    await page.waitForFunction(() => window.scene.root.getChild("box")?.animatingMap?.has("x"));
    // Seek the old animation again after activation, before the scheduler can
    // install the new frames. The old record must now be inert.
    assert.deepEqual(await page.evaluate(() => {
        const { api, root, trace } = window.scene;
        const box = root.getChild("box");
        const manager = api.getAnimationManager();
        const old = manager.recordMap.get(manager.getRecordId(box, "x"));
        window.scene.oldAnim = old.anim;
        old.anim.pause();
        const duration = old.anim.effect.getTiming().duration;
        old.anim.currentTime = duration / 2;
        api.AnimationUtil.updateTModelFromRecord(old);
        window.scene.limit = 40;
        box.activateTarget("x");
        trace.length = 0;
        old.anim.currentTime = 3 * duration / 4;
        api.AnimationUtil.updateTModelFromRecord(old);
        return [box.getX(), trace];
    }), [50, []]);
    await page.waitForFunction(() => {
        const { api, root, oldAnim } = window.scene;
        const manager = api.getAnimationManager();
        const record = manager.recordMap.get(manager.getRecordId(root.getChild("box"), "x"));
        return record && record.anim !== oldAnim;
    });
    await page.evaluate(() => window.scene.root.getChild("box").cancelAnimation({ mode: "finish" }));
    await page.waitForFunction(() => window.scene.root.isComplete() && window.scene.trace.some(([key]) => key === "done"));
    assert.deepEqual(await page.evaluate(() => window.scene.trace.filter(([name]) => name !== "change")),
        [["end", 40], ["done", 40]]);
});

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | completionScope none allows a callback to start work that only $$ can release", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            let release = false;
            window.scene.mount({
                addChildren: children(1),
                trigger$$: {
                    completionScope: "none",
                    value() { record("start"); },
                    onComplete() {
                        record("callback");
                        this.getChild(0).setTarget("x", { ...animation(0, 75, 8), pauseOn: () => !release });
                    }
                },
                finish$$() {
                    record("finish", this.getChild(0).getX());
                    release = true;
                }
            });
            window.scene.afterIdle = root => record("idle", root.getChild(0).getX());
        });
        assert.deepEqual(trace, [["start"], ["callback"], ["finish", 0], ["idle", 75]]);
    });

    test(renderer + " | a child's onComplete animates a second property before either continuation runs", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: {
                        ...animation(0, 50, 8),
                        onComplete() {
                            record("callback", this.getX());
                            this.setTarget("y", animation(0, 80, 14));
                        }
                    },
                    done$$() { record("child", this.getX(), this.getY()); }
                })),
                finish$$() { record("finish", this.getChild(0).getY()); }
            });
        });
        assert.deepEqual(trace, [["callback", 50], ["child", 50, 80], ["finish", 80]]);
    });
}
