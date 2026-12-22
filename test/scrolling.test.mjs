import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

// Three 40px rows fit the viewport. TargetJS keeps a 20px visibility
// margin, so at most one extra full row is visible at either edge.
async function list(t, renderer, options = {}) {
    const page = await openScene(t, renderer);
    const count = options.count ?? 16;
    await page.evaluate(({ renderer, count, options }) => {
        const { record, animation } = window.scene;
        const { horizontal, keep, plain, animate, scope, append, bracket, nested } = options;
        const definition = {
            width: horizontal ? 120 : 160, height: horizontal ? 160 : 120,
            containerOverflowMode: horizontal ? "never" : "always",
            overflowY: horizontal ? "hidden" : "scroll",
            overflowX: horizontal ? "scroll" : "hidden",
            bracketSize: 4, bracketThreshold: bracket ? 5 : 40,
            addChildren: {
                renderer, instances: count, completionScope: scope ?? "all",
                value(i) {
                    const row = {
                        width: horizontal ? 40 : 120, height: horizontal ? 120 : 40,
                        backgroundColor: i % 2 ? "purple" : "teal"
                    };
                    if (keep && renderer === "dom") row.dom = "required";
                    if (animate && (i === 0 || i === 6)) {
                        row.opacity = {
                            ...animation(1, 0.5, 12),
                            pauseOn() {
                                if (i === 6 && !this.isVisible()) window.scene.paused = true;
                                return !this.isVisible();
                            },
                            onComplete() { record("animated", i, this.val("opacity")); }
                        };
                    }
                    return row;
                }
            }
        };
        if (animate) definition.finished$$ = function() { record("finished"); };
        if (!plain) Object.assign(definition, {
            onContainerScroll() {
                record("scroll", this.getScrollLeft(), this.getScrollTop());
                if (append && this.getScrollTop() + this.getHeight() >= this.getContentHeight() &&
                        this.getChildren().length === count) this.activateTarget("addChildren");
            },
            onContainerScrollTopEnd() { record("end-y", this.getScrollTop()); },
            onContainerScrollLeftEnd() { record("end-x", this.getScrollLeft()); },
            onVisibleChildrenChange() {
                record("visible", this.visibleChildren.map(c => this.getChildren().indexOf(c)));
            }
        });
        window.scene.mount(nested ? { width: 180, height: 80, overflowY: "hidden", pane: definition } : definition);
        window.scene.list = () => nested ? window.scene.root.getChild("pane") : window.scene.root;
    }, { renderer, count, options });
    await page.waitForFunction(({ renderer, count }) => {
        const { list, api } = window.scene;
        const host = list();
        if (!host?.$dom?.element?.isConnected || host.getChildren().length !== count ||
            !host.visibleChildren.length) return false;
        if (renderer === "gpu") {
            return host.getChild(0) instanceof api.ParticleChild && host.particleRenderer?.canvas?.isConnected &&
                host.particleRenderer.context instanceof GPUCanvasContext && host.particleRenderer.particleCount === count;
        }
        return host.getChild(0) instanceof api.TModel && host.getChild(0).$dom?.element?.isConnected;
    }, { renderer, count });
    return page;
}

// Layout can yield between branches. Read the row array and individual
// visibility flags in one browser task after the whole pass has completed.
async function snapshot(page, expected) {
    const handle = await page.waitForFunction(indices => {
        const { list, api } = window.scene;
        const h = list();
        if (api.getLocationManager().calcBusy || h.visibilityDirty) return false;
        const el = h.$dom.element, children = h.getChildren();
        const visible = h.visibleChildren.map(c => children.indexOf(c));
        if (indices && (visible.length !== indices.length || indices.some((id, i) => id !== visible[i]))) return false;
        return {
            extent: [h.getContentHeight(), el.scrollHeight, el.clientHeight],
            offset: [h.getScrollLeft(), h.getScrollTop()],
            visible,
            flags: children.flatMap((c, i) => c.isVisible() ? [i] : []),
            bracketed: !!api.BracketGenerator.bracketMap[h.oid],
            mounted: children.filter(c => c.$dom?.element?.isConnected).length
        };
    }, expected);
    try {
        return await handle.jsonValue();
    } finally {
        await handle.dispose();
    }
}

async function scroll(page, top, left = 0) {
    // Check the physical range immediately. Polling until newly mounted rows
    // extend that range would hide a scrollbar that only moves one row at a time.
    const actual = await page.evaluate(([x, y]) => {
        const el = window.scene.list().$dom.element;
        el.scrollTo(x, y);
        return [el.scrollLeft, el.scrollTop];
    }, [left, top]);
    assert.deepEqual(actual, [left, top]);
    await page.waitForFunction(([x, y]) => {
        const host = window.scene.list();
        return host.getScrollTop() === y && host.getScrollLeft() === x && !host.visibilityDirty;
    }, [left, top]);
}

async function visible(page, expected) {
    const state = await snapshot(page, expected);
    assert.deepEqual(state.visible, expected);
    assert.deepEqual(state.flags, expected);
}

const events = (page, key) => page.evaluate(k => window.scene.trace.filter(([name]) => name === k), key);

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | jump to the last row and back across a large list without mounting the whole list", async t => {
        const page = await list(t, renderer, { count: 48, bracket: true });
        await visible(page, [0, 1, 2, 3]);
        const initial = await snapshot(page);
        assert.equal(initial.bracketed, renderer === "dom");
        assert.deepEqual(initial.extent, [1920, 1920, 120]);
        assert.ok(initial.mounted < 48);
        await scroll(page, 1800);
        await visible(page, [44, 45, 46, 47]);
        await scroll(page, 0);
        await visible(page, [0, 1, 2, 3]);
    });

    test(renderer + " | horizontal scrolling updates only the horizontal offset and end handler", async t => {
        const page = await list(t, renderer, { horizontal: true });
        await scroll(page, 0, 240);
        await visible(page, [5, 6, 7, 8, 9]);
        await page.waitForFunction(() => window.scene.trace.some(([k]) => k === "end-x"));
        assert.deepEqual(await events(page, "scroll"), [["scroll", 240, 0]]);
        assert.deepEqual(await events(page, "end-x"), [["end-x", 240]]);
        assert.deepEqual(await events(page, "end-y"), []);
    });

    test(renderer + " | overflow clips offscreen rows before the first scroll without an event handler", async t => {
        const page = await list(t, renderer, { plain: true, keep: true });
        assert.deepEqual((await snapshot(page)).visible, [0, 1, 2, 3]);
        await scroll(page, 160);
        await visible(page, [3, 4, 5, 6, 7]);
        await scroll(page, 0);
        await visible(page, [0, 1, 2, 3]);
    });

    test(renderer + " | visible children change when the same number of different rows enter", async t => {
        const page = await list(t, renderer, { keep: true });
        await scroll(page, 120);
        await visible(page, [2, 3, 4, 5, 6]);
        await page.evaluate(() => { window.scene.trace.length = 0; });
        await scroll(page, 280);
        await visible(page, [6, 7, 8, 9, 10]);
        await page.waitForFunction(() => window.scene.trace.some(([k, y]) => k === "end-y" && y === 280));
        assert.deepEqual(await events(page, "visible"), [["visible", [6, 7, 8, 9, 10]]]);
    });

    test(renderer + " | a vertical scroll burst ends once at the final position", async t => {
        const page = await list(t, renderer, { keep: true });
        // Deliver three distinct positions in one turn. Waiting for a
        // Playwright round trip per move can exceed the debounce on busy CI.
        await page.evaluate(() => {
            const el = window.scene.list().$dom.element;
            for (const top of [40, 80, 120]) {
                el.scrollTop = top;
                el.dispatchEvent(new Event("scroll"));
            }
        });
        await page.waitForFunction(() => window.scene.trace.some(([k, y]) => k === "end-y" && y === 120));
        assert.deepEqual(await events(page, "end-y"), [["end-y", 120]]);
        assert.deepEqual(await events(page, "end-x"), []);
        assert.deepEqual((await events(page, "scroll")).at(-1), ["scroll", 0, 120]);
    });

    test(renderer + " | appending at the bottom preserves the first batch, offset and new scroll range", async t => {
        const page = await list(t, renderer, { count: 12, append: true, bracket: true, keep: true });
        await page.evaluate(() => { window.scene.first = window.scene.list().getChildren().slice(); });
        await scroll(page, 360);
        await page.waitForFunction(() => window.scene.list().getChildren().length === 24 &&
            window.scene.list().getContentHeight() === 960);
        await checkTree(page, renderer === "dom");
        assert.equal(await page.evaluate(() => window.scene.first.every((row, i) =>
            row === window.scene.list().getChild(i))), true);
        const state = await snapshot(page);
        assert.deepEqual(state.offset, [0, 360]);
        assert.deepEqual(state.extent, [960, 960, 120]);
        await scroll(page, 840);
        await visible(page, [20, 21, 22, 23]);
    });

    for (const scope of ["all", "visible"]) {
        test(renderer + " | completionScope " + scope + " with pauseOn and a row entering on scroll", async t => {
            const page = await list(t, renderer, { animate: true, scope, keep: true });
            await page.waitForFunction(() => window.scene.paused &&
                window.scene.trace.some(([key, i]) => key === "animated" && i === 0));
            if (scope === "visible") await page.waitForFunction(() => window.scene.trace.some(([k]) => k === "finished"));
            assert.deepEqual(await events(page, "animated"), [["animated", 0, 0.5]]);
            assert.deepEqual(await events(page, "finished"), scope === "visible" ? [["finished"]] : []);
            await scroll(page, 200);
            await page.waitForFunction(() => window.scene.trace.some(([k, i]) => k === "animated" && i === 6) &&
                window.scene.trace.some(([k]) => k === "finished"));
            assert.deepEqual(await events(page, "animated"), [["animated", 0, 0.5], ["animated", 6, 0.5]]);
            assert.deepEqual(await events(page, "finished"), [["finished"]]);
        });
    }

    test(renderer + " | an outer clip limits the visible rows of a nested scrolling pane", async t => {
        const page = await list(t, renderer, { nested: true, keep: true });
        await visible(page, [0, 1, 2]);
        await scroll(page, 160);
        await visible(page, [3, 4, 5, 6]);
        assert.equal(await page.evaluate(() => window.scene.root.getScrollTop()), 0);
    });

    test(renderer + " | resizing a scrolled viewport reveals and hides rows without changing its offset", async t => {
        const page = await list(t, renderer, { keep: true });
        await scroll(page, 160);
        for (const [height, indices] of [[200, [3, 4, 5, 6, 7, 8, 9]], [80, [3, 4, 5, 6]]]) {
            await page.evaluate(h => {
                window.scene.list().setTarget("height", h);
                window.scene.api.getRunScheduler().schedule(0, "resize");
            }, height);
            await page.waitForFunction(h => window.scene.list().$dom.element.clientHeight === h, height);
            await visible(page, indices);
            assert.deepEqual((await snapshot(page)).offset, [0, 160]);
        }
    });
}

// Verify the index ranges used for culling against the public child order.
// A stale leaf can look fine at the top and only fail after a later scroll.
async function checkTree(page, expected) {
    const result = await page.evaluate(() => {
        const { list, api } = window.scene;
        const h = list(), rows = h.getChildren(), leaves = [], seen = new Set();
        function walk(branches, parent) {
            for (const b of branches) {
                if (seen.has(b) || b.getRealParent() !== h || b.parent !== parent ||
                        b.startIndex !== leaves.length || !b.getChildren().length || b.getChildren().length > h.getBracketSize()) return false;
                seen.add(b);
                for (const row of b.getChildren()) {
                    if (row instanceof api.Bracket) {
                        if (!walk([row], b)) return false;
                    } else {
                        if (row.bracket !== b || row.parent !== h) return false;
                        leaves.push(row);
                    }
                }
                if (b.endIndex !== leaves.length) return false;
            }
            return true;
        }
        const tree = api.BracketGenerator.bracketMap[h.oid] ?? [];
        const ranges = walk(tree, h);
        const retained = Object.values(api.BracketGenerator.all).filter(b => b.realParent === h && !seen.has(b));
        return {
            tree: tree.length > 0, ranges,
            ordered: tree.length ? rows.length === leaves.length && rows.every((row, i) => row === leaves[i]) :
                rows.every(row => !row.bracket),
            retained: retained.length
        };
    });
    assert.deepEqual(result, { tree: expected, ranges: true, ordered: true, retained: 0 });
}

test("dom | crossing the bracket threshold in both directions detaches the old tree", async t => {
    const page = await list(t, "dom", { count: 5, bracket: true, keep: true });
    await checkTree(page, false);
    for (let i = 0; i < 2; i++) {
        await page.evaluate(() => {
            window.scene.list().addChild({ width: 120, height: 40 });
            window.scene.api.getRunScheduler().schedule(0, "threshold");
        });
        await page.waitForFunction(() => window.scene.list().getContentHeight() === 240);
        await checkTree(page, true);
        await page.evaluate(() => {
            const h = window.scene.list();
            h.removeChild(h.getChild(5));
        });
        await page.waitForFunction(() => window.scene.list().getContentHeight() === 200);
        await checkTree(page, false);
    }
});

test("dom | batched insertions across bracket boundaries keep layout and the tree in child order", async t => {
    const page = await list(t, "dom", { count: 24, bracket: true, keep: true });
    await checkTree(page, true);
    await page.evaluate(() => {
        const h = window.scene.list();
        for (const index of [1, 5, 10, 20]) h.addChild({ width: 120, height: 40, dom: "required" }, index);
        window.scene.api.getRunScheduler().schedule(0, "insert");
    });
    await page.waitForFunction(() => window.scene.list().getChildren().length === 28 &&
        window.scene.list().getContentHeight() === 1120);
    await checkTree(page, true);
    assert.deepEqual(await page.evaluate(() => window.scene.list().getChildren().map(c => c.getY())),
        Array.from({ length: 28 }, (_, i) => i * 40));
    await scroll(page, 800);
    await visible(page, [19, 20, 21, 22, 23]);
});

test("dom | deleting a complete bracket and moving a row leaves contiguous ranges", async t => {
    const page = await list(t, "dom", { count: 24, bracket: true, keep: true });
    await page.evaluate(() => {
        const h = window.scene.list();
        const rows = h.getChildren().slice();
        for (const row of rows.slice(4, 8)) h.removeChild(row);
        window.scene.moved = rows[2];
        h.moveChild(rows[2], 14);
    });
    await page.waitForFunction(() => window.scene.list().getContentHeight() === 800);
    await checkTree(page, true);
    assert.deepEqual(await page.evaluate(() => {
        const { list, moved } = window.scene;
        return [list().getChildren().indexOf(moved), moved.getY()];
    }), [14, 560]);
    await scroll(page, 520);
    await visible(page, [12, 13, 14, 15, 16]);
});

test("mixed | a bracketed DOM list reveals a GPU row and its active canvas after scrolling", async t => {
    const page = await openScene(t, "gpu");
    await page.evaluate(() => {
        const { children } = window.scene;
        window.scene.mount({
            width: 160, height: 120, containerOverflowMode: "always", overflowY: "scroll",
            bracketSize: 3, bracketThreshold: 5,
            addChildren: {
                renderer: "dom", instances: 12,
                value(i) {
                    const row = { width: 120, height: 40, dom: "required" };
                    if (i === 9) {
                        row.renderer = "gpu";
                        row.addChildren = children(2, j => ({ x: 32 * j, y: 0 }));
                    }
                    return row;
                }
            },
            onContainerScroll() {}
        });
        window.scene.list = () => window.scene.root;
    });
    await page.waitForFunction(() => window.scene.root.$dom?.element?.scrollHeight === 480);
    await checkTree(page, true);
    assert.equal(await page.evaluate(() => window.scene.root.getChild(9).isVisible()), false);
    await scroll(page, 360);
    await visible(page, [8, 9, 10, 11]);
    await page.waitForFunction(() => {
        const { root, api } = window.scene;
        const host = root.getChild(9);
        return host.getChild(0) instanceof api.ParticleChild && host.particleRenderer?.canvas?.isConnected &&
            host.particleRenderer.context instanceof GPUCanvasContext && host.particleRenderer.particleCount === 2;
    });
    await scroll(page, 0);
    await visible(page, [0, 1, 2, 3]);
});

test("mixed | scrolling two independent containers in one frame delivers both scroll-end events", async t => {
    const page = await openScene(t, "gpu");
    await page.evaluate(() => {
        const { record } = window.scene;
        const pane = renderer => ({
            width: 150, height: 120, overflowY: "scroll", containerOverflowMode: "always",
            addChildren: {
                renderer, instances: 10,
                value() { return { width: 120, height: 40, backgroundColor: "teal" }; }
            },
            onContainerScroll() { record("scroll", renderer, this.getScrollTop()); },
            onContainerScrollTopEnd() { record("end", renderer, this.getScrollTop()); }
        });
        window.scene.mount({ left: pane("dom"), right: pane("gpu") });
    });
    await page.waitForFunction(() => window.scene.root.getChild("left")?.$dom?.element?.scrollHeight >= 160 &&
        window.scene.root.getChild("right")?.particleRenderer?.canvas?.isConnected);
    await page.evaluate(() => {
        const { root } = window.scene;
        root.getChild("left").$dom.element.scrollTop = 40;
        root.getChild("right").$dom.element.scrollTop = 160;
    });
    await page.waitForFunction(() => window.scene.trace.filter(([key]) => key === "end").length >= 2);
    for (const key of ["scroll", "end"]) {
        assert.deepEqual((await events(page, key)).sort(), [[key, "dom", 40], [key, "gpu", 160]]);
    }
});
