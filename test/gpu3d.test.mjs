import { test } from "node:test";
import assert from "node:assert/strict";
import { gpuScene, frame, near } from "./gpu-frame.mjs";

const red = [255, 0, 0, 255];
const clear = [0, 0, 0, 0];

async function scene3D(t, faces, perspective = 500) {
    const page = await gpuScene(t);
    await page.evaluate(({ faces, perspective }) => {
        const { draw, children } = window.scene;
        draw({
            perspective,
            addChildren: children(faces.length, i => ({
                width: 40, height: 40, x: 60, y: 40, backgroundColor: "#ff0000", ...faces[i]
            }))
        });
    }, { faces, perspective });
    return page;
}

async function render(page, points) {
    const result = await frame(page, points);
    assert.equal(result.threeD, true, "Expected the depth-tested WebGPU pipeline");
    return result;
}

test("gpu 3D | positive and negative Z project about the viewport center", async t => {
    const page = await scene3D(t, [
        { x: 50, y: 50, width: 20, height: 20, translateZ: 250 },
        { x: 110, y: 50, width: 20, height: 20, z: -500, backgroundColor: "#0000ff" }
    ]);
    // f / (f - z) gives scale factors 2 and 0.5 about (80, 60).
    const f = await render(page, [[21, 41], [59, 79], [62, 60], [96, 56], [106, 60]]);
    assert.deepEqual(f.samples, [red, red, clear, [0, 0, 255, 255], clear]);
    near(f.bounds, [20, 40, 105, 80]);
});

test("gpu 3D | a short focal length keeps z=0 visible and clips behind the camera", async t => {
    const page = await scene3D(t, [{}, { z: 130, backgroundColor: "#0000ff" }], 120);
    const f = await render(page, [[80, 60], [52, 60]]);
    assert.deepEqual(f.samples, [red, clear]);
    near(f.bounds, [60, 40, 100, 80]);
});

for (const axis of ["X", "Y"]) {
    test("gpu 3D | rotate" + axis + " foreshortens one axis and projects the near edge larger", async t => {
        const horizontal = axis === "X";
        const page = await scene3D(t, [{
            width: 100, height: 100, x: 30, y: 10, ["rotate" + axis]: 60
        }], 400);
        // At 60 degrees half the original length remains before perspective.
        // Positive X rotation brings the bottom nearer, positive Y the left.
        const f = await render(page, horizontal ?
            [[80, 60], [80, 22], [28, 82], [28, 40]] :
            [[80, 60], [42, 60], [58, 8], [100, 8]]);
        assert.deepEqual(f.samples, [red, clear, red, clear]);
        near(f.bounds, horizontal ? [24, 37, 136, 88] : [52, 4, 103, 116], 2);
    });
}

test("gpu 3D | rotateZ uses a noncentral percentage origin", async t => {
    const page = await scene3D(t, [{ x: 70, y: 30, height: 20, transformOrigin: "0% 0%", rotateZ: 90 }]);
    const f = await render(page, [[60, 60], [95, 40]]);
    near(f.bounds, [50, 30, 70, 70]);
    assert.deepEqual(f.samples, [red, clear]);
});

test("gpu 3D | a non-unit rotate3d axis and nonuniform scale compose in declared order", async t => {
    const page = await scene3D(t, [{
        rotate3DX: 0, rotate3DY: 0, rotate3DZ: 4, rotate3DAngle: 90,
        scale3DX: 2, scale3DY: 0.5, scale3DZ: 1, transformOrder: ["rotate3d", "scale3d"]
    }]);
    const f = await render(page, [[80, 25], [110, 60]]);
    near(f.bounds, [70, 20, 90, 100]);
    assert.deepEqual(f.samples, [red, clear]);
});

test("gpu 3D | a ring face orbits only when translateZ precedes rotation in local space", async t => {
    const face = { width: 20, height: 20, x: 70, y: 50, rotateY: 45, translateZ: 60 };
    const page = await scene3D(t, [
        { ...face, transformOrder: ["rotateY", "translateZ"] },
        { ...face, transformOrder: ["translateZ", "rotateY"], backgroundColor: "#00ff00" }
    ]);
    const f = await render(page, [[126, 60], [80, 60], [105, 60]]);
    assert.deepEqual(f.samples, [red, [0, 255, 0, 255], clear]);
});

test("gpu 3D | nested faces inherit group rotation, opacity and visibility", async t => {
    const page = await gpuScene(t);
    await page.evaluate(() => {
        const chip = { width: 20, height: 20, x: 40, y: 20, backgroundColor: "#ff0000" };
        window.scene.draw({
            perspective: 500,
            arm: { width: 60, height: 60, x: 50, y: 30, rotateZ: 90, opacity: 0.5, chip },
            hidden: { width: 60, height: 60, x: 0, y: 0, isVisible: false, chip: { ...chip } }
        });
    });
    const f = await render(page, [[80, 80], [100, 60], [50, 30]]);
    near(f.samples[0], [255, 0, 0, 128]);
    assert.deepEqual(f.samples.slice(1), [clear, clear]);
    near(f.bounds, [70, 70, 90, 90]);
});

test("gpu 3D | opaque faces occlude rear layers and translucent faces blend back to front", async t => {
    const page = await scene3D(t, [
        { z: 80, opacity: 0.5 },
        { z: 30, opacity: 0.5, backgroundColor: "#00ff00" },
        { z: 0, backgroundColor: "#0000ff" },
        { z: -40, backgroundColor: "#ffffff" },
        { z: -20, opacity: 0.75, backgroundColor: "#ffffff" }
    ]);
    const f = await render(page, [[80, 60]]);
    near(f.samples[0], [128, 64, 64, 255], 2);
});

test("gpu 3D | a box rotated edge-on exposes its depth as a shaded side", async t => {
    const page = await scene3D(t, [{ depth: 30, rotateY: 90 }]);
    const f = await render(page, [[95, 60], [70, 60]]);
    assert.ok(f.samples[0][0] > 100 && f.samples[0][0] < 255);
    assert.deepEqual(f.samples[0].slice(1), [0, 0, 255]);
    assert.deepEqual(f.samples[1], clear);
    near(f.bounds, [80, 39, 111, 81]);
});

test("gpu 3D | $$ observes the final rotation and depth after concurrent imperative targets", async t => {
    const page = await gpuScene(t);
    await page.evaluate(() => {
        const { children, draw, animation, record } = window.scene;
        draw({
            perspective: 500,
            addChildren: children(1, () => ({
                x: 60, y: 50, width: 40, height: 20, rotateZ: 0, translateZ: 0
            })),
            turn$$() {
                this.getChild(0).setTarget({ rotateZ: animation(0, 90, 9), translateZ: animation(0, 250, 15) });
            },
            done$$() {
                const tile = this.getChild(0);
                record("done", tile.val("rotateZ"), tile.val("translateZ"));
            }
        });
    });
    await page.waitForFunction(() => window.scene.trace.length);
    const f = await render(page, []);
    assert.deepEqual(f.trace, [["done", 90, 250]]);
    near(f.bounds, [60, 20, 100, 100]);
});

test("gpu 3D | resizing the host updates the depth buffer and the projection center", async t => {
    const page = await scene3D(t, [{ x: 70, y: 50, width: 20, height: 20, translateZ: 250 }]);
    near((await render(page, [])).bounds, [60, 40, 100, 80]);
    await page.evaluate(() => window.scene.root.setTarget("width", 240));
    await page.waitForFunction(() => window.scene.root.$dom.element.offsetWidth === 240);
    const f = await render(page, [[40, 60], [80, 60]]);
    assert.deepEqual(f.size, [240, 120]);
    assert.deepEqual(f.samples, [red, clear]);
    near(f.bounds, [20, 40, 60, 80]);
});
