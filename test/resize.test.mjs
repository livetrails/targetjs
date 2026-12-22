import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";
import { frame } from "./gpu-frame.mjs";

async function scene(t, renderer) {
    const page = await openScene(t, renderer);
    // Keep clientWidth/Height independent of browser margins and scrollbars.
    // Leave the initial viewport alone so the first native resize is observable.
    await page.evaluate(() => {
        document.body.style.margin = "0";
        document.documentElement.style.overflow = "hidden";
    });
    return page;
}

// Wait for the resize to be consumed and layout to settle, without waiting for
// the expected geometry. A stale position should fail with its actual value.
async function settled(page) {
    await page.waitForFunction(({ width, height }) => {
        const s = window.scene;
        const scheduler = s.api.getRunScheduler();
        const idle = s.api.getScreenWidth() === width && s.api.getScreenHeight() === height &&
            s.root.isComplete() && !s.api.getLocationManager().calcBusy && !scheduler.runningFlag &&
            !scheduler.domProcessing && !scheduler.slicePending && !scheduler.sliceQueued &&
            !scheduler.rerunId && !scheduler.getSnapshot().length;
        const stable = idle && s.lastIdle === scheduler.runStartTime;
        s.lastIdle = idle ? scheduler.runStartTime : undefined;
        return stable;
    }, page.viewportSize());
}

async function checkTile(page, renderer, expected, name = "") {
    const tile = await page.evaluate(name => {
        const { root, api } = window.scene;
        const host = name ? root.getChild(name) : root;
        const child = host.getChild(0);
        const box = host.$dom.element.getBoundingClientRect();
        const rect = child.$dom?.element?.getBoundingClientRect();
        return {
            size: [host.getWidth(), host.getHeight()], css: [box.width, box.height],
            position: [child.getX(), child.getY()],
            dom: child instanceof api.TModel && rect && [rect.x - box.x, rect.y - box.y, rect.width, rect.height]
        };
    }, name);
    const [w, h, x, y] = expected;
    assert.deepEqual(tile.size, [w, h]);
    assert.deepEqual(tile.css, tile.size);
    assert.deepEqual(tile.position, [x, y]);
    if (renderer === "dom") {
        assert.deepEqual(tile.dom, [x, y, 32, 32]);
    } else {
        const result = await frame(page, [], name);
        assert.deepEqual(result.size, [w, h]);
        assert.deepEqual(result.bounds, [x, y, x + 32, y + 32]);
    }
}

async function resizeParent(page, width, height) {
    await page.evaluate(({ width, height }) => {
        const { root, api } = window.scene;
        root.setTarget({ width, height });
        api.getRunScheduler().schedule(0, "resize parent");
    }, { width, height });
    await settled(page);
}

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | the first window resize recenters the child and fires once per changed size", async t => {
        const page = await scene(t, renderer);
        await page.evaluate(() => {
            const s = window.scene;
            s.mount({
                width() { return s.api.getScreenWidth() - 40; },
                height() { return s.api.getScreenHeight() - 40; },
                overflow: "clip",
                addChildren: s.children(1, () => ({
                    x() { return (this.parent.getWidth() - this.getWidth()) / 2; },
                    y() { return (this.parent.getHeight() - this.getHeight()) / 2; },
                    onResize: ["x", "y"]
                })),
                onResize() {
                    s.record(s.api.getScreenWidth(), s.api.getScreenHeight());
                    return ["width", "height"];
                }
            });
        });
        await settled(page);
        const sizes = [[460, 320], [680, 320], [680, 530]];
        const seen = [];
        for (const [width, height] of sizes) {
            await page.setViewportSize({ width, height });
            await settled(page);
            seen.push([width, height]);
            assert.deepEqual(await page.evaluate(() => window.scene.trace), seen);
            await checkTile(page, renderer, [width - 40, height - 40, width / 2 - 36, height / 2 - 36]);
        }
        await page.evaluate(() => window.dispatchEvent(new Event("resize")));
        await settled(page);
        assert.deepEqual(await page.evaluate(() => window.scene.trace), sizes);

        // Browsers may coalesce intermediate events during a drag.
        for (const width of [570, 590, 430, 640]) {
            await page.setViewportSize({ width, height: 400 });
        }
        await settled(page);
        assert.deepEqual(await page.evaluate(() => window.scene.trace.at(-1)), [640, 400]);
        await checkTile(page, renderer, [600, 360, 284, 164]);
    });

    test(renderer + " | a parent-only resize rewraps rows at the exact gap boundary without recreating children", async t => {
        const page = await scene(t, renderer);
        await page.evaluate(renderer => {
            window.scene.mount({
                width: 325, height: 260, gap: 8, overflow: "clip",
                addChildren: { renderer, instances: 6, value() {
                    return { width: 92, height: 32, backgroundColor: "red" };
                } }
            });
        }, renderer);
        await settled(page);
        await page.evaluate(() => { window.scene.original = window.scene.root.getChildren().slice(); });
        for (const [width, columns] of [[300, 3], [299, 2], [199, 1], [600, 6], [300, 3]]) {
            await resizeParent(page, width, 260);
            const layout = await page.evaluate(() => {
                const { root, original } = window.scene;
                const kids = root.getChildren();
                return {
                    same: kids.every((c, i) => c === original[i]),
                    height: root.getContentHeight(),
                    positions: kids.map(c => [c.getX(), c.getY()]),
                    painted: kids.map(c => {
                        const rect = c.$dom?.element?.getBoundingClientRect();
                        return rect && [rect.x, rect.y];
                    })
                };
            });
            const positions = Array.from({ length: 6 }, (_, i) => [i % columns * 100, Math.floor(i / columns) * 40]);
            assert.equal(layout.same, true);
            assert.equal(layout.height, 240 / columns);
            assert.deepEqual(layout.positions, positions);
            if (renderer === "dom") {
                assert.deepEqual(layout.painted, positions);
            } else {
                const pixels = await frame(page, positions.map(([x, y]) => [x + 10, y + 10]));
                assert.deepEqual(pixels.size, [width, 260]);
                assert.equal(pixels.pixels, 6 * 92 * 32);
                assert.deepEqual(pixels.samples.map(p => p[3]), Array(6).fill(255));
            }
        }
    });

    test(renderer + " | nested percentage and calc dimensions follow parent changes without a window event", async t => {
        const page = await scene(t, renderer);
        await page.evaluate(() => {
            const s = window.scene;
            s.mount({
                width: 720, height: 480,
                panel: {
                    width: "calc(50% - 20px)", height: "50%", overflow: "clip",
                    addChildren: s.children(1, () => ({
                        x() { return this.parent.getWidth() - 42; },
                        y() { return this.parent.getHeight() - 42; },
                        onResize: ["x", "y"]
                    }))
                }
            });
        });
        await settled(page);
        await checkTile(page, renderer, [340, 240, 298, 198], "panel");
        for (const [w, h] of [[400, 320], [800, 320], [800, 560]]) {
            await resizeParent(page, w, h);
            await checkTile(page, renderer, [w / 2 - 20, h / 2, w / 2 - 62, h / 2 - 42], "panel");
        }
    });

    test(renderer + " | a fixed scroller has its full range on mount and follows the screen clip without onResize", async t => {
        const page = await scene(t, renderer);
        await page.evaluate(() => {
            const s = window.scene;
            // Observe the first mounted row or GPU surface. Waiting for idle
            // alone would hide a scrollbar that is too short for one frame.
            const observer = new MutationObserver(() => {
                const host = s.root;
                const surface = host.gpuChildrenEnabled ? host.particleRenderer.canvas : host.getChild(0)?.$dom?.element;
                if (surface?.isConnected) {
                    s.initialWidth = host.$dom.element.scrollWidth;
                    observer.disconnect();
                }
            });
            observer.observe(document.body, { childList: true, subtree: true });
            s.mount({
                width: 640, height: 120, overflowX: "scroll", overflowY: "hidden", containerOverflowMode: "never",
                addChildren: s.children(5, i => ({ x: 15 + i * 220, y: 12 })),
                onVisibleChildrenChange() { s.record(...this.visibleChildren.map(c => this.getChildren().indexOf(c))); }
            });
        });
        await settled(page);
        const extent = 15 + 4 * 220 + 32;
        assert.equal(await page.evaluate(() => window.scene.initialWidth), extent);
        for (const [width, expected] of [[320, [0, 1]], [170, [0]], [560, [0, 1, 2]]]) {
            await page.setViewportSize({ width, height: 460 });
            await settled(page);
            const result = await page.evaluate(() => {
                const { root, trace } = window.scene;
                const kids = root.getChildren();
                return {
                    visible: root.visibleChildren.map(c => kids.indexOf(c)),
                    flags: kids.flatMap((c, i) => c.isVisible() ? [i] : []),
                    event: trace.at(-1), gpu: !!root.gpuChildrenEnabled,
                    extent: root.$dom.element.scrollWidth
                };
            });
            assert.deepEqual(result, { visible: expected, flags: expected, event: expected, gpu: renderer === "gpu", extent });
        }
    });

    test(renderer + " | resizing during a child animation preserves progress and releases both $$ targets once", async t => {
        const page = await scene(t, renderer);
        await page.evaluate(() => {
            const s = window.scene;
            s.mount({
                width() { return s.api.getScreenWidth() - 20; },
                height: 100, overflow: "clip", onResize: "width",
                addChildren: s.children(1, () => ({
                    x: {
                        ...s.animation(0, 180, 40),
                        // Hold a real intermediate sample so CPU speed cannot decide
                        // whether the browser resize arrives before completion.
                        pauseOn() {
                            if (s.release || !(this.getX() > 0)) return false;
                            s.held = this.getX();
                            return true;
                        }
                    },
                    done$$() { s.record("child", this.getX()); }
                })),
                finish$$() { s.record("parent", this.getChild(0).getX()); }
            });
        });
        await page.waitForFunction(() => window.scene.held > 0);
        const before = await page.evaluate(() => window.scene.held);
        assert.ok(before < 180);
        await page.setViewportSize({ width: 440, height: 320 });
        await page.waitForFunction(() => window.scene.api.getScreenWidth() === 440 &&
            !window.scene.api.getLocationManager().calcBusy && window.scene.root.$dom.element.clientWidth === 420);
        assert.deepEqual(await page.evaluate(() => [window.scene.root.getChild(0).getX(), window.scene.trace]), [before, []]);
        await page.evaluate(() => {
            window.scene.release = true;
            window.scene.api.getRunScheduler().schedule(0, "resume after resize");
        });
        await settled(page);
        assert.deepEqual(await page.evaluate(() => window.scene.trace), [["child", 180], ["parent", 180]]);
        await checkTile(page, renderer, [420, 100, 180, 0]);
    });
}
