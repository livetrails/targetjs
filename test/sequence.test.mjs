import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "./harness.mjs";

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | a declarative value feeds consecutive $$ targets exactly once", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    seed() { record("seed"); return 7; },
                    twice$$() {
                        record("twice", this.val("seed"));
                        return this.val("seed") * 2;
                    },
                    read$$() { record("read", this.val("twice")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [["seed"], ["twice", 7], ["read", 14], ["finish"]]);
    });

    test(renderer + " | parent $$ waits for the slowest child even without a child callback", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(3, i => ({
                    x: animation(0, 80 + i, [5, 18, 8][i])
                })),
                finish$$() { record("finish", this.getChildren().map(c => c.val("x"))); }
            });
        });
        assert.deepEqual(trace, [["finish", [80, 81, 82]]]);
    });

    test(renderer + " | a paused child still blocks $$ after its sibling completes", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            let released = false;
            window.scene.mount({
                children: children(2, i => ({
                    x: {
                        ...animation(0, i ? 100 : 60, 7),
                        pauseOn() { return i === 0 && !released; }
                    },
                    done$$() {
                        record("child", i, this.val("x"));
                        if (i === 1) released = true;
                    }
                })),
                finish$$() { record("finish", this.getChildren().map(c => c.val("x"))); }
            });
        });
        assert.deepEqual(trace, [["child", 1, 100], ["child", 0, 60], ["finish", [60, 100]]]);
    });

    test(renderer + " | child $$ waits for mixed object and single setTarget calls", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    scale: 1, opacity: 1,
                    move() {
                        record("move");
                        this.setTarget({ x: animation(0, 120, 17), scale: animation(1, 1.5, 5) });
                        this.setTarget("opacity", animation(1, 0.5, 10));
                    },
                    moved$$() { record("moved", this.val("x"), this.val("scale"), this.val("opacity")); }
                })),
                finish$$() { record("finish"); }
            });
        });
        assert.deepEqual(trace, [["move"], ["moved", 120, 1.5, 0.5], ["finish"]]);
    });

    test(renderer + " | parent $$ joins several imperative animations across children", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(2, () => ({ opacity: 1 })),
                move$$() {
                    record("move", this.getChildren().length);
                    this.getChildren().forEach((child, i) => {
                        child.setTarget("x", animation(0, 90 + i, i ? 5 : 18));
                        child.setTarget("opacity", animation(1, 0.5, i ? 12 : 7));
                    });
                },
                finish$$() {
                    record("finish", this.getChildren().map(c => [c.val("x"), c.val("opacity")]));
                }
            });
        });
        assert.deepEqual(trace, [["move", 2], ["finish", [[90, 0.5], [91, 0.5]]]]);
    });

    test(renderer + " | nested $$ chains join declarative and imperative work at each stage", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(2, i => ({
                    x: animation(0, 40, i ? 5 : 12),
                    descend$$() {
                        record("descend", i, this.val("x"));
                        this.setTarget("y", animation(this.val("y"), 60 + 40 * i, i ? 15 : 4));
                    },
                    ready$$() { record("ready", i, this.val("y")); }
                })),
                arrange$$() {
                    record("arrange", this.getChildren().map(c => c.val("y")));
                    this.setTarget("opacity", animation(1, 0.75, 5));
                    this.getChildren().forEach((child, i) => {
                        child.setTarget("x", animation(40, 100 + 10 * i, i ? 16 : 6));
                    });
                },
                finish$$() {
                    record("finish", this.val("opacity"), this.getChildren().map(c => c.val("x")));
                }
            });
        });
        // Siblings may finish in either order. Neither may be overtaken by arrange$$.
        for (const i of [0, 1]) {
            assert.deepEqual(trace.slice(0, 4).filter(entry => entry[1] === i),
                [["descend", i, 40], ["ready", i, 60 + 40 * i]]);
        }
        assert.deepEqual(trace.slice(4), [["arrange", [60, 100]], ["finish", 0.75, [100, 110]]]);
    });

    test(renderer + " | a deferred animation reads the prior value and finishes all segments", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(1, () => ({
                    x: animation(0, 60, 7),
                    x$$: {
                        value() {
                            record("start second", this.val("x"));
                            return [60, 120, 40];
                        },
                        steps: [4, 6], interval: 12
                    },
                    moved$$() { record("moved", this.val("x")); }
                })),
                finish$$() { record("finish", this.getChild(0).val("x")); }
            });
        });
        assert.deepEqual(trace, [["start second", 60], ["moved", 40], ["finish", 40]]);
    });

    test(renderer + " | $$ waits for earlier sibling animations and their completion callbacks", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                opacity: {
                    ...animation(1, 0.5, 18),
                    onComplete() { record("opacity", this.val("opacity")); }
                },
                x: {
                    ...animation(0, 80, 6),
                    onComplete() { record("x", this.val("x")); }
                },
                addChildren: children(1),
                finish$$() { record("finish", this.val("x"), this.val("opacity")); }
            });
        });
        assert.deepEqual(trace.slice(0, 2).sort(), [["opacity", 0.5], ["x", 80]]);
        assert.deepEqual(trace.slice(2), [["finish", 80, 0.5]]);
    });

    test(renderer + " | addChild during execution holds $$ until grandchildren finish", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                spawn() {
                    record("spawn");
                    this.addChild({
                        otype: "panel", width: 300, height: 120,
                        addChildren: children(1, () => ({
                            x: animation(0, 55, 8),
                            inner$$() { record("inner", this.val("x")); }
                        })),
                        ready$$() { record("panel", this.getChild(0).val("x")); }
                    });
                },
                finish$$() { record("finish", this.getChild("panel").getChild(0).val("x")); }
            });
        }, { panel: renderer });
        assert.deepEqual(trace, [["spawn"], ["inner", 55], ["panel", 55], ["finish", 55]]);
    });

    test(renderer + " | completionScope none lets $$ run while a child animation is paused", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            let released = false;
            window.scene.mount({
                addChildren: children(1),
                move$$: {
                    completionScope: "none",
                    value() {
                        record("move");
                        this.getChild(0).setTarget("x", {
                            ...animation(0, 120, 8), pauseOn: () => !released
                        });
                    }
                },
                finish$$() {
                    record("finish", this.getChild(0).val("x"));
                    // Only this continuation can release the animation.
                    released = true;
                }
            });
            window.scene.afterIdle = root => record("idle", root.getChild(0).val("x"));
        });
        assert.deepEqual(trace, [["move"], ["finish", 0], ["idle", 120]]);
    });

    test(renderer + " | reset waits again and fires one continuation per activation", async t => {
        const trace = await run(t, renderer, () => {
            const { children, record, animation } = window.scene;
            let round = 0;
            window.scene.mount({
                addChildren: children(2),
                move$$() {
                    record("move", ++round);
                    this.getChildren().forEach((c, i) => {
                        c.setTarget("x", animation(c.val("x"), round * 50 + i * 10, round === i + 1 ? 14 : 5));
                    });
                },
                check$$() {
                    record("check", round, this.getChildren().map(c => c.val("x")));
                    if (round === 1) this.activateTarget("move$$", { reset: true });
                    else record("finish");
                }
            });
        });
        assert.deepEqual(trace, [
            ["move", 1], ["check", 1, [50, 60]], ["move", 2], ["check", 2, [100, 110]], ["finish"]
        ]);
    });
}

test("mixed | outer $$ waits for animated DOM and GPU grandchildren", async t => {
    const trace = await run(t, "mixed", () => {
        const { record, animation } = window.scene;
        function branch(renderer, end, steps) {
            return {
                width: 300, height: 80,
                addChildren: {
                    renderer, instances: 1,
                    value() {
                        return {
                            width: 32, height: 32, backgroundColor: "crimson",
                            x: animation(0, end, steps),
                            ready$$() { record(renderer, this.val("x")); }
                        };
                    }
                }
            };
        }
        window.scene.mount({
            domHost: branch("dom", 55, 7),
            gpuHost: branch("gpu", 65, 16),
            finish$$() { record("finish", this.getChildren().map(c => c.getChild(0).val("x"))); }
        });
    }, { domHost: "dom", gpuHost: "gpu" });
    assert.deepEqual(trace.slice(0, 2).sort(), [["dom", 55], ["gpu", 65]]);
    assert.deepEqual(trace.slice(2), [["finish", [55, 65]]]);
});
