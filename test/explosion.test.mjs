import { test } from "node:test";
import assert from "node:assert/strict";
import { gpuScene, frame, near } from "./gpu-frame.mjs";

const red = [255, 0, 0, 255];
const green = [0, 255, 0, 255];
const blue = [0, 0, 255, 255];
const yellow = [255, 255, 0, 255];
const clear = [0, 0, 0, 0];

// A separate source with four different quadrants catches swapped axes,
// missing crops and pieces sampling the destination instead of the source.
async function quadrants(t) {
    const page = await gpuScene(t);
    await page.evaluate(() => {
        const source = document.createElement("canvas");
        source.width = 80;
        source.height = 60;
        source.style.cssText = "position:absolute;left:200px;top:0";
        document.body.appendChild(source);
        const ctx = source.getContext("2d");
        ["#ff0000", "#00ff00", "#0000ff", "#ffff00"].forEach((color, i) => {
            ctx.fillStyle = color;
            ctx.fillRect(i % 2 * 40, Math.floor(i / 2) * 30, 40, 30);
        });
        window.scene.burst = {
            renderer: "gpu",
            source() { return source; },
            value() { return { width: 40, height: 30 }; }
        };
    });
    return page;
}

test("gpu explosion | an automatic grid clips partial rows and columns without gaps or a texture", async t => {
    const page = await gpuScene(t);
    await page.evaluate(() => {
        window.scene.draw({
            explodeChildren$$: {
                renderer: "gpu",
                value() { return { width: 60, height: 50, backgroundColor: "#00ff00" }; }
            }
        });
    });
    const f = await frame(page, [[0, 0], [59, 49], [60, 50], [159, 119]]);
    assert.equal(f.textured, false);
    assert.equal(f.count, 9);
    assert.equal(f.pixels, 160 * 120);
    assert.deepEqual(f.samples, [green, green, green, green]);
    assert.deepEqual(await page.evaluate(() => {
        const { root } = window.scene;
        const last = root.getChild(8);
        return [last.getX(), last.getY(), last.getWidth(), last.getHeight(), !!root.explodeCapturePromise];
    }), [120, 100, 40, 20, false]);
});

test("gpu explosion | explicit instances crop the requested source regions and call the factory once per tile", async t => {
    const page = await quadrants(t);
    await page.evaluate(() => {
        const { draw, burst, record } = window.scene;
        draw({
            explodeChildren$$: {
                ...burst, instances: 2,
                value(i) {
                    record(i);
                    return { x: i ? 0 : 40, y: i ? 0 : 30, width: 40, height: 30 };
                }
            }
        });
    });
    const f = await frame(page, [[20, 15], [60, 15], [20, 45], [60, 45]]);
    assert.deepEqual(f.trace, [[0], [1]]);
    assert.equal(f.textured, true);
    assert.equal(f.count, 2);
    assert.deepEqual(f.samples, [red, clear, clear, yellow]);
});

test("gpu explosion | image:false opts out per fragment even when its neighbors need a capture", async t => {
    const page = await quadrants(t);
    await page.evaluate(() => {
        const { draw, burst } = window.scene;
        draw({
            explodeChildren$$: {
                ...burst,
                value(i) {
                    const overrides = [{}, { image: false }, { backgroundColor: "#ff0000" }, {}];
                    return { width: 40, height: 30, ...overrides[i] };
                }
            }
        });
    });
    const f = await frame(page, [[20, 15], [60, 15], [20, 45], [60, 45]]);
    assert.deepEqual(f.samples, [red, clear, red, yellow]);
});

test("gpu explosion | 3D fragments retain their texture, projection and orientation", async t => {
    const page = await quadrants(t);
    await page.evaluate(() => {
        const { draw, burst } = window.scene;
        draw({
            perspective: 500,
            explodeChildren$$: {
                ...burst,
                value(i) {
                    return { width: 40, height: 30, rotateZ: i === 0 ? 90 : 0, translateZ: i === 3 ? -500 : 0 };
                }
            }
        });
    });
    const f = await frame(page, [[2, 12], [10, 10], [60, 15], [20, 45], [50, 45], [70, 52]]);
    assert.equal(f.threeD, true);
    assert.equal(f.textured, true);
    // Rotation narrows the first tile. The last shrinks toward (80,60).
    assert.deepEqual(f.samples, [clear, red, green, blue, clear, yellow]);
});

test("gpu explosion | a GPU child supplies rounded, translucent pixels without a source DOM", async t => {
    const page = await gpuScene(t);
    await page.evaluate(() => {
        const { draw, children } = window.scene;
        draw({ addChildren: children(1, () => ({
            width: 60, height: 60, borderRadius: 30, backgroundColor: "#0000ff", opacity: 0.5
        })) });
    });
    await frame(page);
    await page.evaluate(() => {
        const s = window.scene;
        const source = s.root.getChild(0);
        if (!(source instanceof s.api.ParticleChild) || source.$dom) throw new Error("Expected a GPU-only source");
        s.draw({
            explodeChildren$$: {
                renderer: "gpu", source() { return source; },
                value() { return { width: 30, height: 30 }; }
            }
        });
    });
    const f = await frame(page, [[1, 1], [24, 28], [58, 58]]);
    assert.equal(f.count, 4);
    assert.equal(f.textured, true);
    assert.deepEqual([f.samples[0], f.samples[2]], [clear, clear]);
    near(f.samples[1], [0, 0, 255, 128]);
});

test("gpu explosion | $$ waits for every moving fragment and texture coordinates follow the pieces", async t => {
    const page = await quadrants(t);
    await page.evaluate(() => {
        const { draw, burst, animation, record } = window.scene;
        draw({
            explodeChildren$$: burst,
            scatter$$() {
                record("scatter", this.getChildren().length, this.particleRenderer.explodeTextureReady);
                this.getChildren().forEach((tile, i) => {
                    tile.setTarget("x", animation(tile.getX(), tile.getX() + 80, 6 + i * 3));
                });
            },
            landed$$() { record("landed", this.getChildren().map(tile => tile.getX())); }
        });
    });
    await page.waitForFunction(() => window.scene.trace.some(([k]) => k === "landed"));
    const f = await frame(page, [[20, 15], [100, 15], [140, 15], [100, 45], [140, 45]]);
    assert.deepEqual(f.trace, [["scatter", 4, true], ["landed", [80, 120, 80, 120]]]);
    assert.deepEqual(f.samples, [clear, red, green, blue, yellow]);
});

test("gpu explosion | removing a fragment preserves each surviving tile's original image region", async t => {
    const page = await quadrants(t);
    await page.evaluate(() => window.scene.draw({ explodeChildren$$: window.scene.burst }));
    const points = [[20, 15], [60, 15], [20, 45], [60, 45]];
    assert.deepEqual((await frame(page, points)).samples, [red, green, blue, yellow]);
    await page.evaluate(() => {
        const { root } = window.scene;
        root.removeChild(root.getChild(0));
    });
    await page.waitForFunction(() => window.scene.root.particleRenderer.particleCount === 3);
    assert.deepEqual((await frame(page, points)).samples, [clear, green, blue, yellow]);
});

test("gpu explosion | an effect added at runtime finishes, removes itself and leaves its sibling intact", async t => {
    const page = await gpuScene(t);
    await page.evaluate(() => {
        const { record, animation } = window.scene;
        window.scene.mount({
            label: { width: 110, height: 20, html: "untouched" },
            spawn$$() {
                this.addChild({
                    otype: "effect", width: 80, height: 60, renderer: "gpu",
                    explodeChildren$$: {
                        renderer: "gpu",
                        value() { return { width: 40, height: 30, backgroundColor: "#0000ff" }; }
                    },
                    scatter$$() {
                        const r = this.particleRenderer;
                        record("scatter", r.canvas.isConnected, r.particleCount);
                        this.getChildren().forEach(child => child.setTarget("opacity", animation(1, 0, 8)));
                    },
                    clear$$() {
                        record("clear", this.getChildren().map(c => c.val("opacity")));
                        window.scene.removed = this;
                        this.parent.removeChild(this);
                    }
                });
            }
        });
    });
    await page.waitForFunction(() => window.scene.removed && !document.querySelector("[data-targetjs-gpu-children]"));
    assert.deepEqual(await page.evaluate(() => {
        const { trace, root, removed } = window.scene;
        return [trace, root.getChildren().length, removed.particleRuntime.disposed, removed.particleRenderer.disposed];
    }), [[["scatter", true, 4], ["clear", [0, 0, 0, 0]]], 1, true, true]);
    assert.equal(await page.locator("#label").textContent(), "untouched");
});
