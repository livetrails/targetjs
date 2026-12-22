import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

// Wait for actual mounts and detachments. Collection checks run in later
// browser tasks so the task that constructed a WeakRef no longer pins it.
async function mounted(t, setup, renderer = "dom") {
    const page = await openScene(t, renderer);
    await page.evaluate(setup);
    await page.waitForFunction(() => window.scene.root.$dom?.element?.isConnected);
    return page;
}

async function collected(page) {
    let live;
    for (let i = 0; i < 4; i++) {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
        await page.requestGC();
        live = await page.evaluate(() => window.scene.refs.filter(ref => ref.deref()).length);
        if (!live) break;
    }
    assert.equal(live, 0, "Objects still reachable after removal and repeated garbage collection");
}

test("cleanup | repeated add/remove releases the models, nodes and listener registrations", async t => {
    const page = await mounted(t, () => {
        const s = window.scene;
        s.mount({});
        s.refs = [];
        s.counts = () => {
            const e = s.api.getEvents();
            return [e.attachedEventMap, e.eventTargetMap, s.api.App.tmodelIdMap].map(map => Object.keys(map).length);
        };
    });
    const baseline = await page.evaluate(() => window.scene.counts());
    for (let i = 0; i < 6; i++) {
        await page.evaluate(() => {
            const { api, root } = window.scene;
            root.addChild(new api.TModel("control", { width: 40, height: 30, onClick() {}, onEnter() {} }));
            api.getRunScheduler().schedule(0, "insert control");
        });
        await page.waitForFunction(() => window.scene.root.getChild(0)?.$dom?.element.isConnected);
        const id = await page.evaluate(() => {
            const { refs, root } = window.scene;
            const item = root.getChild(0);
            refs.push(new WeakRef(item), new WeakRef(item.$dom.element));
            root.removeChild(item);
            return item.oid;
        });
        await page.waitForFunction(id => !document.getElementById(id), id);
    }
    assert.deepEqual(await page.evaluate(() => window.scene.counts()), baseline);
    await collected(page);
});

test("cleanup | a search after deletion returns the surviving sibling of the same type", async t => {
    const page = await mounted(t, () => window.scene.mount({
        start() {
            for (let i = 0; i < 2; i++) this.addChild(new window.scene.api.TModel("card", { width: 50, height: 25 }));
        }
    }));
    await page.waitForFunction(() => window.scene.root.getChild(1)?.hasDom());
    assert.equal(await page.evaluate(() => {
        const { root, api: { SearchUtil } } = window.scene;
        const old = root.getChild(0);
        const found = SearchUtil.findByType("card") === old && SearchUtil.find(old.oid) === old;
        root.removeChild(old);
        return found;
    }), true);
    await page.waitForFunction(() => !document.getElementById("card"));
    assert.deepEqual(await page.evaluate(() => {
        const { root, api: { SearchUtil } } = window.scene;
        return [!SearchUtil.find("card"), SearchUtil.findByType("card") === root.getChild(0)];
    }), [true, true]);
});

test("cleanup | removing the active drag target relinquishes document input before pointerup", async t => {
    const page = await mounted(t, () => {
        const { record } = window.scene;
        window.scene.mount({
            pad: { width: 120, height: 80, onStart() { record("start"); }, onSwipe() { record("stale"); } },
            other: { width: 80, height: 60, x: 150, y: 0, onClick() { record("click"); } }
        });
    });
    await page.locator("#pad").hover();
    await page.mouse.down();
    await page.waitForFunction(() => window.scene.trace.length === 1 && !!window.scene.api.getEvents().gestureOwner);
    await page.evaluate(() => { const { root } = window.scene; root.removeChild(root.getChild("pad")); });
    await page.waitForFunction(() => !document.getElementById("pad"));
    assert.equal(await page.evaluate(() => {
        const e = window.scene.api.getEvents();
        return !e.gestureOwner && !Object.values(e.currentHandlers).some(m => m?.oid === "pad");
    }), true);
    await page.mouse.move(220, 180);
    await page.mouse.up();
    await page.locator("#other").click();
    await page.waitForFunction(() => window.scene.trace.some(([k]) => k === "click"));
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["start"], ["click"]]);
});

test("cleanup | removeChildren unregisters nested descendants and keeps the host usable", async t => {
    const page = await mounted(t, () => window.scene.mount({
        panel: { width: 120, height: 90, label: { width: 80, height: 20, html: "old", onClick() {} } }
    }));
    await page.waitForFunction(() => window.scene.root.getChild("panel")?.getChild("label")?.hasDom());
    await page.evaluate(() => { window.scene.root.removeChildren(); });
    await page.waitForFunction(() => !document.getElementById("panel") && !window.scene.api.getManager().deletedTModelRoots.size);
    assert.deepEqual(await page.evaluate(() => {
        const { api, root } = window.scene;
        const m = api.getManager();
        return ["panel", "label"].filter(id => window.t(id) || m.visibleOidMap[id] || m.domPolicyMap.has(id));
    }), []);
    await page.evaluate(() => {
        const { api, root } = window.scene;
        root.addChild({ width: 60, height: 20, html: "new" });
        api.getRunScheduler().schedule(0, "reuse host");
    });
    await page.waitForFunction(() => window.scene.root.$dom.element.innerText.trim() === "new");
});

test("cleanup | removing a running DOM animation cancels its browser animation and polling record", async t => {
    const page = await mounted(t, () => {
        const { animation, record } = window.scene;
        window.scene.mount({
            box: { width: 25, height: 25, x: animation(0, 200, 2000), done$$() { record("late"); } }
        });
    });
    await page.waitForFunction(() => window.scene.root.getChild("box")?.animatingMap?.has("x"));
    await page.evaluate(() => {
        const s = window.scene;
        const box = s.root.getChild("box");
        s.animations = box.$dom.element.getAnimations();
        s.root.removeChild(box);
    });
    await page.waitForFunction(() => !document.getElementById("box"));
    assert.deepEqual(await page.evaluate(() => {
        const { animations, api, trace } = window.scene;
        return [animations.length > 0, animations.every(a => a.playState === "idle"),
            api.getAnimationManager().recordMap.size, trace];
    }), [true, true, 0, []]);
});

test("cleanup | a removed fetch subscriber cannot receive a late response or disrupt its sibling", { timeout: 20000 }, async t => {
    const page = await openScene(t);
    const pending = new Map();
    const both = Promise.withResolvers();
    await page.route("**/data/*", route => {
        pending.set(route.request().url().split("/").pop(), route);
        if (pending.size === 2) both.resolve();
    });
    await page.evaluate(() => {
        const { record } = window.scene;
        const request = name => ({
            width: 60, height: 50, fetch: { value: "/data/" + name, onSuccess() { record(name); } }
        });
        window.scene.mount({ gone: request("gone"), keep: request("keep") });
    });
    await both.promise;
    await page.waitForFunction(() => document.getElementById("gone") && !!document.getElementById("keep"));
    await page.evaluate(() => { const { root } = window.scene; root.removeChild(root.getChild("gone")); });
    await page.waitForFunction(() => !document.getElementById("gone") && !!document.getElementById("keep"));
    const subscribers = await page.evaluate(() => Object.values(window.scene.api.getLoader().fetchingAPIMap)
        .flatMap(request => request.targets.map(target => target.tmodel.oid)));
    await pending.get("gone").fulfill({ json: { ok: true } });
    await pending.get("keep").fulfill({ json: { ok: true } });
    await page.waitForFunction(() => window.scene.trace.some(([name]) => name === "keep"));
    assert.deepEqual(subscribers, ["keep"]);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["keep"]]);
});

test("cleanup | unmount releases all levels of a bracketed list", async t => {
    const page = await mounted(t, () => window.scene.mount({
        width: 160, height: 120, overflowY: "scroll", containerOverflowMode: "always",
        bracketSize: 4, bracketThreshold: 5,
        addChildren: { renderer: "dom", instances: 48, value() { return { width: 120, height: 30 }; } }
    }));
    await page.waitForFunction(() => Object.keys(window.scene.api.BracketGenerator.all).length > 1);
    assert.deepEqual(await page.evaluate(async () => {
        const { api } = window.scene;
        const b = api.BracketGenerator;
        await api.App.unmount();
        return [b.all, b.pageMap, b.bracketMap, api.App.tmodelIdMap].map(map => Object.keys(map).length);
    }), [0, 0, 0, 0]);
});

test("cleanup | remounting cancels old wakeups and delivers one click only to the new app", async t => {
    const page = await mounted(t, () => window.scene.mount({
        width: 100, height: 60, onClick() { window.scene.record("old"); }
    }));
    for (let i = 1; i <= 3; i++) {
        assert.deepEqual(await page.evaluate(async i => {
            const s = window.scene;
            const scheduler = s.api.getRunScheduler();
            scheduler.schedule(60000, "far future");
            const old = s.root.$dom.element;
            await s.api.App.unmount();
            const stopped = [!old.isConnected, !scheduler.delayProcess, scheduler.nextRuns.length, !s.api.isRunning()];
            s.root = s.api.App({ width: 100, height: 60, onClick() { s.record(i); } });
            await s.api.App.ready;
            return stopped;
        }, i), [true, true, 0, true]);
        await page.waitForFunction(() => window.scene.root.hasDom());
    }
    await page.locator("#App").click();
    await page.waitForFunction(() => window.scene.trace.length);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [[3]]);
});

async function gpuHost(t) {
    const page = await mounted(t, () => window.scene.mount({
        renderer: "gpu", width: 180, height: 120, addChildren: window.scene.children(3)
    }), "gpu");
    await page.waitForFunction(() => {
        const r = window.scene.root.particleRenderer;
        return r?.context instanceof GPUCanvasContext && r.canvas.isConnected && r.particleCount === 3;
    });
    return page;
}

test("cleanup | unmount during removal releases the GPU 3D buffers, depth texture and context once", async t => {
    const page = await mounted(t, () => window.scene.mount({
        renderer: "gpu", perspective: 500, addChildren: window.scene.children(2, () => ({ rotateY: 30 }))
    }), "gpu");
    await page.waitForFunction(() => !!window.scene.root.particleRenderer?.renderer3D?.depthTexture);
    assert.deepEqual(await page.evaluate(async () => {
        const { api, root } = window.scene;
        const r = root.particleRenderer;
        await r.device.queue.onSubmittedWorkDone();
        const { buffer, depthTexture, uniformBuffer } = r.renderer3D;
        const canvas = r.canvas;
        const calls = [0, 0, 0, 0];
        // Count real native releases, including accidental double frees.
        [buffer, depthTexture, uniformBuffer, r.context].forEach((resource, i) => {
            const method = i === 3 ? "unconfigure" : "destroy";
            const release = resource[method].bind(resource);
            resource[method] = () => { calls[i]++; return release(); };
        });
        // The scheduler has not had a chance to process the removed tree yet.
        api.tRoot().removeChild(root);
        await api.App.unmount();
        await api.App.unmount();
        return [calls, !canvas.isConnected, !api.ParticleRenderer.deviceGroup];
    }), [[1, 1, 1, 1], true, true]);
});

test("cleanup | bulk deletion stops a nested GPU runtime in mid-animation", async t => {
    const page = await mounted(t, () => {
        const { children, animation, record } = window.scene;
        window.scene.mount({
            layer: { width: 160, height: 100, renderer: "gpu",
                addChildren: children(2, () => ({ x: animation(0, 80, 3000) })),
                done$$() { record("late"); } }
        });
    }, "gpu");
    await page.waitForFunction(() => {
        const layer = window.scene.root.getChild("layer");
        return layer?.particleRuntime?.activeRenderExecutions.size && layer.particleRenderer.canvas?.isConnected;
    });
    await page.evaluate(() => {
        const s = window.scene;
        s.layer = s.root.getChild("layer");
        s.canvas = s.layer.particleRenderer.canvas;
        s.root.removeChildren();
    });
    await page.waitForFunction(() => !window.scene.canvas.isConnected && !window.scene.api.getManager().deletedTModelRoots.size);
    assert.deepEqual(await page.evaluate(() => {
        const { layer, trace, api } = window.scene;
        const rt = layer.particleRuntime;
        return [rt.disposed, rt.activeRenderExecutions.size, rt.animationFrameId === undefined,
            layer.particleRenderer.disposed, !api.ParticleRenderer.deviceGroup, trace];
    }), [true, 0, true, true, true, []]);
});

test("cleanup | clearing a GPU host removes every particle and allows a fresh batch", async t => {
    const page = await gpuHost(t);
    assert.deepEqual(await page.evaluate(() => {
        const { root } = window.scene;
        const old = root.getChildren();
        window.scene.refs = old.map(item => new WeakRef(item));
        root.removeChildren();
        return [old.length, old.every(c => c.disposed), root.getChildren().length, root.childHandles.length,
            root.childRuntimeStates.length, root.childRuntimePrograms.length];
    }), [3, true, 0, 0, 0, 0]);
    await page.waitForFunction(() => !window.scene.root.particleRenderer.particleCount);
    await collected(page);
    await page.evaluate(() => { window.scene.root.activateTarget("addChildren", { reset: true }); });
    await page.waitForFunction(() => {
        const { root } = window.scene;
        return root.getChildren().length === 3 && root.particleRenderer.particleCount === 3 &&
            root.particleRenderer.canvas?.isConnected;
    });
    assert.equal(await page.locator("canvas").count(), 1);
});

test("cleanup | removing one GPU host leaves its sibling drawable until the last client exits", async t => {
    const page = await mounted(t, () => {
        const layer = () => ({ width: 120, height: 100, renderer: "gpu", addChildren: window.scene.children(2) });
        window.scene.mount({ first: layer(), second: layer() });
    }, "gpu");
    await page.waitForFunction(() => ["first", "second"].every(name =>
        window.scene.root.getChild(name)?.particleRenderer?.particleCount === 2));
    assert.equal(await page.evaluate(() => {
        const s = window.scene;
        const first = s.root.getChild("first");
        s.other = s.root.getChild("second").particleRenderer;
        s.device = first.particleRenderer.device;
        s.root.removeChild(first);
        return !!s.device && s.device === s.other.device;
    }), true);
    await page.waitForFunction(() => !document.getElementById("first"));
    assert.deepEqual(await page.evaluate(async () => {
        const { other, device, api, root } = window.scene;
        const bitmap = await other.captureBitmap();
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        const painted = ctx.getImageData(8, 8, 1, 1).data[3] > 0;
        const status = [api.ParticleRenderer.deviceGroup.clients.size, device === other.device, painted];
        root.removeChild(root.getChild("second"));
        return status;
    }), [1, true, true]);
    await page.waitForFunction(() => !document.getElementById("second"));
    assert.equal(await page.evaluate(() => !window.scene.api.ParticleRenderer.deviceGroup), true);
});

test("cleanup | replacing and clearing a GPU checkpoint closes only its own bitmaps", async t => {
    const page = await gpuHost(t);
    assert.deepEqual(await page.evaluate(async () => {
        const state = window.scene.api.state();
        async function save(key) {
            await state.store(key, { format: "memory" });
            return Object.values(state.get(key).gpuVisuals)[0].bitmap;
        }
        const first = await save("a");
        const other = await save("b");
        const live = first.width > 0;
        const replacement = await save("a");
        const replaced = first.width === 0 && replacement.width > 0;
        const cleared = state.clear("a") && !state.clear("a") && replacement.width === 0 && other.width > 0;
        state.clearAll();
        return [live, replaced, cleared, other.width === 0, !state.has("b")];
    }), [true, true, true, true, true]);
});

test("cleanup | unmount closes outstanding GPU snapshots and drops scoped roots", async t => {
    const page = await gpuHost(t);
    assert.deepEqual(await page.evaluate(async () => {
        const { api, root } = window.scene;
        const state = api.state();
        await state.store("page", { format: "memory" });
        await state.store("part", { format: "memory", root });
        const bitmap = Object.values(state.get("page").gpuVisuals)[0].bitmap;
        const saved = bitmap.width > 0 && state.has("part", { root });
        await api.App.unmount();
        return [saved, bitmap.width, state.has("page"), state.has("part", { root })];
    }), [true, 0, false, false]);
});

test("cleanup | unmount releases GPU layers and pending subscribers on both cached and active pages", async t => {
    const page = await openScene(t, "gpu");
    const requests = [];
    await page.route("**/pending", route => { requests.push(route); });
    await page.evaluate(() => {
        const s = window.scene;
        s.pager = s.api.getPager();
        s.pending = () => Object.values(s.api.getLoader().fetchingAPIMap)[0];
        s.mount({
            renderer: "gpu", width: 180, height: 120,
            fetch: { value: "/pending", onSuccess() { s.record("stale"); } },
            addChildren: s.children(3)
        });
    });
    await page.waitForFunction(() => {
        const s = window.scene;
        return s.pending()?.targets.length === 1 && s.root.particleRenderer?.particleCount === 3;
    });
    await page.evaluate(async () => {
        const s = window.scene;
        s.firstRequest = s.pending();
        await s.pager.openLink("/second");
    });
    await page.waitForFunction(() => {
        const s = window.scene;
        const next = s.api.tRoot().getChild(0);
        return next && next !== s.root && next.particleRenderer?.particleCount === 3 && s.pending()?.targets.length === 1;
    });
    const result = await page.evaluate(async () => {
        const { api, root, pager, firstRequest, pending } = window.scene;
        const next = api.tRoot().getChild(0);
        const secondRequest = pending();
        const parked = pager.pageCache.size === 1 && !root.particleRuntime.disposed && firstRequest.targets.length === 1;
        await api.App.unmount();
        return [parked, pager.pageCache.size, root.particleRuntime.disposed, root.particleRenderer.disposed,
            next.particleRuntime.disposed, !api.ParticleRenderer.deviceGroup,
            firstRequest.targets.length, secondRequest.targets.length];
    });
    assert.equal(requests.length, 2);
    await Promise.all(requests.map(route => route.fulfill({ json: { ok: true } })));
    assert.deepEqual(result, [true, 0, true, true, true, true, 0, 0]);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), []);
});
