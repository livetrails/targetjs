import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

// Chromium has no portable switch to cause an unexpected device loss.
// Destroy real devices and change only the reason presented to the framework.
// Adapter requests, canvas configuration, buffers and drawing are all real.
async function sceneWithDeviceLoss(t, loseOnOpen = 0) {
    const page = await openScene(t, "gpu");
    await page.evaluate(loseOnOpen => {
        const scene = window.scene;
        const request = GPUAdapter.prototype.requestDevice;
        const unexpected = new WeakSet();
        scene.requests = 0;
        scene.lose = device => {
            unexpected.add(device);
            device.destroy();
        };
        GPUAdapter.prototype.requestDevice = async function(...args) {
            const device = await request.apply(this, args);
            const lost = device.lost.then(info => unexpected.has(device)
                ? { reason: "unknown", message: "Simulated external device loss" } : info);
            Object.defineProperty(device, "lost", { value: lost });
            if (++scene.requests <= loseOnOpen) {
                scene.lose(device);
                await lost;
            }
            return device;
        };
        const { children, record } = scene;
        scene.mount({
            width: 160, height: 120, overflowY: "scroll", containerOverflowMode: "always",
            addChildren: {
                ...children(30, () => ({ width: 120, height: 40, backgroundColor: "teal" })),
                onComplete() { record("created"); }
            },
            onContainerScroll() { record("scroll", this.getScrollTop()); }
        });
    }, loseOnOpen);
    return page;
}

async function rendered(page, count = 1) {
    await page.waitForFunction(n => {
        const { root, api, requests } = window.scene;
        const r = root.particleRenderer;
        if (api.TUtil.webGpuDeviceFailed) throw new Error("WebGPU disabled after transient loss");
        return requests === n && r?.canvas?.isConnected && r.particleCount === 30 &&
            r.context instanceof GPUCanvasContext && r.device === api.ParticleRenderer.deviceGroup?.device;
    }, count);
    await page.evaluate(() => window.scene.root.particleRenderer.device.queue.onSubmittedWorkDone());
}

// Check the WebGPU readback too. A live canvas can still be blank.
async function checkPixels(page) {
    const painted = await page.evaluate(async () => {
        const image = await window.scene.root.particleRenderer.captureBitmap();
        const context = document.createElement("canvas").getContext("2d");
        context.drawImage(image, 0, 0);
        image.close();
        return context.getImageData(10, 10, 1, 1).data[3] > 0;
    });
    assert.equal(painted, true, "the row should be painted");
}

async function scrollTo(page, y) {
    await page.evaluate(y => { window.scene.root.$dom.element.scrollTop = y; }, y);
    await page.waitForFunction(y => window.scene.trace.some(([k, value]) => k === "scroll" && value === y), y);
}

test("gpu | a lost device redraws the scrolled list without recreating children or rerunning callbacks", async t => {
    const page = await sceneWithDeviceLoss(t);
    await rendered(page);
    await scrollTo(page, 280);
    await page.evaluate(() => {
        const s = window.scene;
        s.items = s.root.getChildren().slice();
        s.original = s.root.particleRenderer;
        s.lose(s.original.device);
    });
    await rendered(page, 2);
    assert.deepEqual(await page.evaluate(() => {
        const { root, items, original, trace } = window.scene;
        return [
            items.every((child, i) => root.getChild(i) === child),
            root.$dom.element.scrollTop, root.getScrollTop(), original.disposed,
            document.querySelectorAll("[data-targetjs-gpu-children]").length,
            trace.filter(([k]) => k === "created").length
        ];
    }), [true, 280, 280, true, 1, 1]);
    await checkPixels(page);
    await scrollTo(page, 440);
});

test("gpu | a device already lost at startup gets one replacement and releases pending children", async t => {
    const page = await sceneWithDeviceLoss(t, 1);
    await rendered(page, 2);
    await page.waitForFunction(() => window.scene.root.isComplete());
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["created"]]);
});

test("gpu | repeated startup loss stops retrying and allows later models to use DOM", async t => {
    const page = await sceneWithDeviceLoss(t, 3);
    await page.waitForFunction(() => window.scene.api.TUtil.webGpuDeviceFailed && window.scene.root.isComplete());
    const result = await page.evaluate(() => {
        const { root, requests, api, children, trace } = window.scene;
        const next = api.TargetExecutor.createTModel("later", { addChildren: children(2) });
        return [requests, !!api.ParticleRenderer.deviceGroup, root.particleRenderer.failed,
            next instanceof api.ParticleTModel, trace];
    });
    assert.deepEqual(result, [2, false, true, false, [["created"]]]);
});

test("gpu | leaving a document retires its device without disabling WebGPU", async t => {
    const page = await sceneWithDeviceLoss(t);
    await rendered(page);
    const status = await page.evaluate(async () => {
        const { root, api } = window.scene;
        const old = root.particleRenderer;
        const device = old.device;
        window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
        const released = !api.ParticleRenderer.deviceGroup && old.disposed;
        if (!released) return { released };
        await device.lost;
        return { released, available: api.TUtil.webGpuAvailable };
    });
    assert.deepEqual(status, { released: true, available: true });
});

test("gpu | a back-forward cache return restores the scene once and keeps the offset", async t => {
    const page = await sceneWithDeviceLoss(t);
    await rendered(page);
    await scrollTo(page, 200);
    assert.equal(await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
        return !!window.scene.api.ParticleRenderer.deviceGroup;
    }), false);
    await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await rendered(page, 2);
    assert.deepEqual(await page.evaluate(() => {
        const { root, trace, requests } = window.scene;
        return [requests, root.$dom.element.scrollTop, trace.filter(([k]) => k === "created").length];
    }), [2, 200, 1]);
    await checkPixels(page);
    await scrollTo(page, 360);
});

test("gpu | overlapping layers share one replacement while a pending animation completes once", async t => {
    const page = await sceneWithDeviceLoss(t);
    await rendered(page);
    await page.evaluate(() => {
        const { root, children, api, record } = window.scene;
        window.scene.layer = api.TargetExecutor.createTModel("overlay", {
            width: 160, height: 120, isInFlow: false, x: 0, y: 0,
            addChildren: children(2, () => ({
                x: { value: [0, 50], steps: 15, interval: 16,
                    pauseOn() { return !window.scene.resume; },
                    onComplete() { record("moved", this.getX()); }
                }
            }))
        });
        root.addChild(window.scene.layer);
        api.getRunScheduler().schedule(0, "overlay");
    });
    await page.waitForFunction(() => window.scene.layer.particleRenderer?.particleCount === 2);
    assert.equal(await page.evaluate(() => {
        const { root, layer, lose } = window.scene;
        const shared = layer.particleRenderer.device === root.particleRenderer.device;
        lose(root.particleRenderer.device);
        return shared;
    }), true);
    await rendered(page, 2);
    await page.waitForFunction(() => {
        const { root, layer } = window.scene;
        return layer.particleRenderer.particleCount === 2 &&
            layer.particleRenderer.device === root.particleRenderer.device;
    });
    await page.evaluate(() => {
        window.scene.resume = true;
        window.scene.api.getRunScheduler().schedule(0, "resume");
    });
    await page.waitForFunction(() => window.scene.trace.filter(([key]) => key === "moved").length === 2);
    assert.deepEqual(await page.evaluate(() => [window.scene.requests, window.scene.trace]),
        [2, [["created"], ["moved", 50], ["moved", 50]]]);
});

test("gpu | losing the device during an explosion source readback returns a painted bitmap", async t => {
    const page = await sceneWithDeviceLoss(t);
    await rendered(page);
    const result = await page.evaluate(async () => {
        const { root, lose } = window.scene;
        const r = root.particleRenderer;
        const pending = r.captureBitmap();
        lose(r.device);
        const bitmap = await pending;
        const context = document.createElement("canvas").getContext("2d");
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        return context.getImageData(10, 10, 1, 1).data[3];
    });
    assert.ok(result > 0);
    await rendered(page, 2);
});
