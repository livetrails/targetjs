import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

// Use an explicit viewport so probes are in scene coordinates. Require the
// actual WebGPU path. A successful DOM fallback would hide renderer bugs.
export async function gpuScene(t) {
    const page = await openScene(t, "gpu");
    await page.evaluate(() => {
        const s = window.scene;
        s.draw = definition => s.mount({
            renderer: "gpu", width: 160, height: 120, overflow: "clip", ...definition
        });
    });
    return page;
}

export async function frame(page, points = [], name = "") {
    await page.waitForFunction(name => {
        const { root, api } = window.scene;
        const host = name ? root.getChild(name) : root;
        const r = host?.particleRenderer;
        if (r?.failed || api.TUtil.webGpuDeviceFailed) throw new Error("WebGPU renderer failed");
        return host?.isComplete() && r?.canvas?.isConnected && r.particleCount > 0;
    }, name);
    return page.evaluate(async ({ name, points }) => {
        const { root, api, trace } = window.scene;
        const host = name ? root.getChild(name) : root;
        const r = host.particleRenderer;
        if (!(host instanceof api.ParticleTModel) || !(r.context instanceof GPUCanvasContext) ||
            !host.childHandles.length || host.childHandles.some(c => !(c instanceof api.ParticleChild))) {
            throw new Error("Expected live GPU particles and a WebGPU context");
        }
        // Read a real render pass. A submitted draw, a matrix or a model
        // value alone cannot tell us whether a face is visible.
        const bitmap = await r.captureBitmap();
        const canvas = document.createElement("canvas");
        const w = canvas.width = bitmap.width;
        const h = canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        const data = ctx.getImageData(0, 0, w, h).data;
        const samples = points.map(([x, y]) => {
            const px = Math.floor((x - r.canvasX) * w / r.canvasBounds.width);
            const py = Math.floor((y - r.canvasY) * h / r.canvasBounds.height);
            if (px < 0 || px >= w || py < 0 || py >= h) throw new Error("Probe outside the canvas");
            const offset = (py * w + px) * 4;
            return Array.from(data.subarray(offset, offset + 4));
        });
        let left = w, top = h, right = 0, bottom = 0, pixels = 0;
        for (let i = 0; i < w * h; i++) {
            if (data[i * 4 + 3] < 16) continue;
            const x = i % w, y = Math.floor(i / w);
            left = Math.min(left, x);
            top = Math.min(top, y);
            right = Math.max(right, x + 1);
            bottom = Math.max(bottom, y + 1);
            pixels++;
        }
        return {
            samples, pixels, bounds: pixels ? [left, top, right, bottom] : [],
            size: [w, h], count: r.particleCount, trace, threeD: !!r.renderer3D,
            textured: r.explodeTextureReady
        };
    }, { name, points });
}

// Rasterization at a sloping edge and normalized 8-bit color blending can
// differ by a pixel or one channel level between GPUs.
export function near(actual, expected, tolerance = 1) {
    assert.equal(actual.length, expected.length, JSON.stringify({ actual, expected }));
    assert.ok(expected.every((n, i) => Math.abs(actual[i] - n) <= tolerance),
        JSON.stringify({ actual, expected, tolerance }));
}
