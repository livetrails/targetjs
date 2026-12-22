import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

// Count geometry reads and layout visits, not elapsed time. In particular, an
// idle GPU group may be waiting for its first canvas when the test starts.
async function batch(t, renderer, { clip, nested = false, count = 500 } = {}) {
    const page = await openScene(t, renderer);
    await page.evaluate(({ renderer, clip, nested, count }) => {
        const s = window.scene;
        const branch = {
            x: 0, y: nested ? 700 : 1400, width: 300, height: 240, isInFlow: false,
            bracketThreshold: 1000, ...(clip ? { overflow: clip } : {}),
            addChildren: {
                renderer, instances: count,
                value(i) {
                    return { width: 6, height: 6, backgroundColor: "red", x: i % 25 * 10, y: Math.floor(i / 25) * 10 };
                }
            }
        };
        s.mount({
            width: 320, height: 160, overflowY: "scroll", overflowX: "hidden",
            containerOverflowMode: "always",
            spacer: { width: 40, height: 2400 },
            ...(nested ? { outer: { width: 310, height: 260, y: 700, isInFlow: false, branch } } : { branch })
        });
        s.top = () => s.root.getChild(nested ? "outer" : "branch");
        s.box = () => nested ? s.top()?.getChild("branch") : s.top();
    }, { renderer, clip, nested, count });
    await page.waitForFunction(n => {
        const { api, root, box } = window.scene;
        return root.hasDom() && box()?.getChild(n - 1)?.getWidth() === 6 &&
            box().getChild(n - 1).absY >= 1400 && !api.getLocationManager().calcBusy && !root.visibilityDirty;
    }, count);
    const gpu = await page.evaluate(() => {
        const s = window.scene;
        s.top().calcVisibility();
        const children = s.box().getChildren();
        s.reads = new Set();
        s.visits = 0;
        children.forEach((child, index) => {
            const getX = child.getX;
            const calc = child.calcVisibility;
            child.getX = function() { s.reads.add(index); return getX.call(this); };
            child.calcVisibility = function() { s.visits++; return calc.call(this); };
        });
        return !!s.box().gpuChildrenEnabled;
    });
    assert.equal(gpu, renderer === "gpu");
    return page;
}

async function scroll(page, top) {
    await page.evaluate(top => window.scene.root.$dom.element.scrollTo(0, top), top);
    await page.waitForFunction(top => {
        const { api, root } = window.scene;
        return root.getScrollTop() === top && !root.visibilityDirty && !api.getLocationManager().calcBusy;
    }, top);
}

for (const renderer of ["dom", "gpu"]) {
    for (const nested of [false, true]) {
        test(renderer + " | moving one " + (nested ? "grandchild" : "child") + " leaves 499 siblings untouched", async t => {
            const page = await batch(t, renderer, { nested });
            const result = await page.evaluate(() => {
                const { box, top, reads } = window.scene;
                const leaf = box().getChild(321);
                reads.clear();
                const flags = [];
                // The paintable point is at content y=70. Query the outermost
                // branch to check that changes propagate across levels.
                for (const y of [-1330, -1900, -1330, 120]) {
                    leaf.val("y", y);
                    flags.push(top().calcVisibility());
                }
                return { flags, read: [...reads] };
            });
            assert.deepEqual(result.flags, [true, false, true, false]);
            assert.equal(result.read.length, 1);
            assert.deepEqual(result.read, [321]);
        });
    }

    test(renderer + " | the bounds query skips contained children even when overflow spans the viewport", async t => {
        const page = await batch(t, renderer);
        const result = await page.evaluate(() => {
            const { box, api } = window.scene;
            const host = box();
            host.getChild(498).val("y", -1900);
            host.getChild(499).val("y", -700);
            const v = api.VisibilityUtil;
            const overlaps = v.rectsOverlap;
            let checks = 0;
            v.rectsOverlap = (...args) => { checks++; return overlaps(...args); };
            try {
                const gap = host.calcVisibility();
                host.getChild(499).val("y", -1330);
                return { gap, hit: host.calcVisibility(), checks };
            } finally {
                v.rectsOverlap = overlaps;
            }
        });
        assert.equal(result.gap, false);
        assert.equal(result.hit, true);
        assert.ok(result.checks < 20, "Expected only host, clip and two overflowing boxes, got " + result.checks);
    });

    test(renderer + " | paint changes and translating the host reuse local child bounds", async t => {
        const page = await batch(t, renderer);
        const result = await page.evaluate(() => {
            const { box, reads } = window.scene;
            const host = box();
            host.getChild(1).val("y", -1330);
            const visible = host.calcVisibility();
            reads.clear();
            host.getChild(1).val("opacity", 0.7);
            host.val("backgroundColor", "lavender");
            host.val("y", 1750);
            host.calcAbsolutePosition(host.getX(), host.getY());
            return [visible, host.calcVisibility(), reads.size];
        });
        assert.deepEqual(result, [true, false, 0]);
    });

    for (const clip of [undefined, "clip"]) {
        test(renderer + " | scrolling past an unmounted " + (clip || "overflowing") + " host skips its child layout and wakes on entry", async t => {
            const page = await batch(t, renderer, { clip });
            for (const y of [10, 45, 100, 300, 550]) await scroll(page, y);
            assert.deepEqual(await page.evaluate(() => {
                const { box, visits, reads } = window.scene;
                return [box().isVisible(), box().hasDom(), visits, reads.size];
            }), [false, false, 0, 0]);
            await scroll(page, 1400);
            await page.waitForFunction(() => {
                const h = window.scene.box();
                return h.hasDom() && h.isComplete() && (h.gpuChildrenEnabled
                    ? h.particleRenderer.canvas?.isConnected : h.getChild(0).hasDom());
            });
            assert.deepEqual(await page.evaluate(() => {
                const h = window.scene.box();
                return [h.getChild(0).isVisible(), h.getChild(499).isVisible()];
            }), [true, false]);
        });
    }

    test(renderer + " | offscreen clipping skips even newly moved descendants until clipping is removed", async t => {
        const page = await batch(t, renderer, { clip: "hidden" });
        assert.deepEqual(await page.evaluate(() => {
            const { box, reads } = window.scene;
            const host = box();
            reads.clear();
            host.getChild(0).val("y", -1330);
            const result = [host.calcVisibility(), reads.size];
            host.val("overflow", "visible");
            return [...result, host.calcVisibility()];
        }), [false, 0, true]);
    });

    test(renderer + " | changing visibility and scale updates just the affected child", async t => {
        const page = await batch(t, renderer);
        const result = await page.evaluate(() => {
            const { box, reads } = window.scene;
            const host = box();
            const item = host.getChild(4);
            reads.clear();
            item.val("y", -1200);
            const flags = [host.calcVisibility()];
            for (const [key, value] of [["scale", 20], ["isVisible", false], ["isVisible", undefined], ["scale", 1]]) {
                item.val(key, value);
                flags.push(host.calcVisibility());
            }
            return { flags, read: [...reads] };
        });
        assert.deepEqual(result.flags, [false, true, false, true, false]);
        assert.equal(result.read.length, 1);
        assert.deepEqual(result.read, [4]);
    });

    test(renderer + " | an explicitly visible offscreen host is registered only once during child layout", async t => {
        const page = await openScene(t, renderer);
        await page.evaluate(() => {
            const s = window.scene;
            s.mount({
                width: 320, height: 160, overflowY: "scroll",
                branch: {
                    width: 250, height: 240, y: 1400, isVisible: true,
                    addChildren: s.children(5)
                },
                onVisibleChildrenChange() { s.record(...this.visibleChildren.map(c => c.oid)); }
            });
        });
        await page.waitForFunction(() => window.scene.root.getChild("branch")?.hasDom() && window.scene.root.isComplete());
        // Capture every event, since a subsequent layout could hide an initial duplicate.
        assert.deepEqual(await page.evaluate(() => window.scene.trace), [["branch"]]);
    });

    test(renderer + " | an offscreen move can settle without keeping layout awake on later scrolls", async t => {
        const page = await batch(t, renderer, { count: 100 });
        await page.evaluate(() => {
            const { api, box } = window.scene;
            box().getChild(3).val("y", 15);
            api.getRunScheduler().schedule(0, "move");
        });
        await page.waitForFunction(() => {
            const { api, box } = window.scene;
            return !api.getLocationManager().calcBusy && box().getChild(3).absY === 1415;
        });
        await page.evaluate(() => { window.scene.visits = 0; window.scene.reads.clear(); });
        await scroll(page, 200);
        await scroll(page, 310);
        assert.deepEqual(await page.evaluate(() => [window.scene.visits, window.scene.reads.size]), [0, 0]);
        await scroll(page, 1400);
        await page.waitForFunction(() => window.scene.box().hasDom() && window.scene.box().isComplete());
        assert.equal(await page.evaluate(() => window.scene.box().getChild(3).isVisible()), true);
    });

    test(renderer + " | a distant batch of overflowing children is rejected together", async t => {
        const page = await batch(t, renderer);
        const result = await page.evaluate(() => {
            const { api, box, reads } = window.scene;
            const host = box();
            host.getChildren().forEach((c, i) => c.val("y", -250 - i));
            host.calcVisibility();
            reads.clear();
            const v = api.VisibilityUtil;
            const overlaps = v.rectsOverlap;
            let checks = 0;
            v.rectsOverlap = (...args) => { checks++; return overlaps(...args); };
            try {
                const visible = host.calcVisibility();
                const misses = checks;
                host.getChild(1).val("y", -1330);
                const hit = host.calcVisibility();
                host.getChild(1).val("y", -251);
                return { visible, misses, hit, visibleAgain: host.calcVisibility(), reads: reads.size };
            } finally {
                v.rectsOverlap = overlaps;
            }
        });
        assert.ok(result.misses < 10, "Expected a single batch rejection, got " + result.misses + " checks");
        assert.deepEqual([result.visible, result.hit, result.visibleAgain, result.reads], [false, true, false, 1]);
    });

    test(renderer + " | overflow survives a resize, an explicit clip and restoring the original size", async t => {
        const page = await batch(t, renderer, { count: 50 });
        const flags = await page.evaluate(() => {
            const { box, top } = window.scene;
            const host = box();
            const leaf = host.getChild(0);
            const results = [];
            for (const [model, key, value] of [
                [host, "height", 1600], [leaf, "y", -1330], [host, "overflowY", "clip"],
                [leaf, "y", 5], [host, "overflowY", "visible"], [host, "height", 240], [leaf, "y", -1330]
            ]) {
                model.val(key, value);
                results.push(top().calcVisibility());
            }
            return results;
        });
        assert.deepEqual(flags, [false, true, false, false, false, false, true]);
    });
}

test("gpu | moving a logical group only recomposes the affected draw slots", async t => {
    const page = await openScene(t, "gpu");
    await page.evaluate(() => {
        const s = window.scene;
        const chip = { width: 30, height: 30, x: 10, y: 10, backgroundColor: "red" };
        s.mount({ width: 300, height: 160, overflow: "hidden",
            branch: { renderer: "gpu", width: 200, height: 200, y: 1000,
                left: { width: 80, height: 80, x: 10, y: 0, chip },
                right: { width: 80, height: 80, x: 100, y: 0, chip: { ...chip } }
            }
        });
        s.box = () => s.root.getChild("branch");
    });
    await page.waitForFunction(() => window.scene.box()?.getChild("right")?.getChild("chip") &&
        !window.scene.api.getLocationManager().calcBusy);
    const result = await page.evaluate(() => {
        const host = window.scene.box();
        host.calcVisibility();
        const renderer = host.particleRenderer;
        const compose = renderer.getComposedParticleValues;
        const touched = new Set();
        renderer.getComposedParticleValues = function(child, ...args) {
            touched.add(child.parent.type);
            return compose.call(this, child, ...args);
        };
        try {
            const flags = [host.calcVisibility()];
            for (const y of [-940, 0]) {
                host.getChild("left").val("y", y);
                flags.push(host.calcVisibility());
            }
            return { flags, touched: [...touched] };
        } finally {
            renderer.getComposedParticleValues = compose;
        }
    });
    assert.deepEqual(result, { flags: [false, true, false], touched: ["left"] });
});
