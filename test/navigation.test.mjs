import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

// A single document per test. Each new route gets the same App definition,
// just as on the site, including the application's onPopState handler.
async function site(t, setup, renderer = "dom") {
    const page = await openScene(t, renderer);
    await page.evaluate(() => {
        const s = window.scene;
        s.pager = s.api.getPager();
        s.current = () => s.api.tRoot().getChild(0);
        s.initialLength = history.length;
        s.start = extra => s.mount({
            start() { this.path = location.pathname; s.record("start", this.path); },
            ...extra,
            onPopState(e) {
                if (e.state) {
                    s.record("pop", location.pathname);
                    s.pager.openLinkFromHistory(e.state);
                }
            }
        });
    });
    await page.evaluate(setup ?? (() => window.scene.start()));
    await ready(page, "/");
    return page;
}

async function ready(page, path) {
    await page.waitForFunction(path => {
        const s = window.scene;
        const model = s.current();
        return location.pathname === path && model?.path === path && s.api.isRunning() &&
            model.$dom?.element?.isConnected && s.pager.currentLink === history.state.link;
    }, path);
}

async function visit(page, path) {
    await page.evaluate(path => window.scene.pager.openLink(path), path);
    await ready(page, path);
}

async function frames(page, count = 3) {
    await page.evaluate(async n => {
        for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
    }, count);
}

test("navigation | opening B creates a distinct page and pushing the same link is a no-op", async t => {
    const page = await site(t);
    await visit(page, "/b");
    await visit(page, "/b");
    assert.deepEqual(await page.evaluate(() => {
        const { current, root, initialLength, trace } = window.scene;
        return [current() !== root, window.t(root.oid) === current(), root.$dom.element.isConnected,
            history.length - initialLength, history.state.link, trace];
    }), [true, true, false, 1, "http://localhost/b", [["start", "/"], ["start", "/b"]]]);
});

test("history | pager.back dispatches onPopState and restores the original model", async t => {
    const page = await site(t);
    await visit(page, "/b");
    await page.evaluate(() => window.scene.pager.back());
    await ready(page, "/");
    assert.deepEqual(await page.evaluate(() => {
        const { current, root, trace, initialLength } = window.scene;
        return [current() === root, history.length - initialLength, trace];
    }), [true, 1, [["start", "/"], ["start", "/b"], ["pop", "/"]]]);
});

test("history | browser Forward reuses B without adding history entries", async t => {
    const page = await site(t);
    await visit(page, "/b");
    await page.evaluate(() => {
        window.scene.b = window.scene.current();
        history.back();
    });
    await ready(page, "/");
    await page.evaluate(() => history.forward());
    await ready(page, "/b");
    assert.deepEqual(await page.evaluate(() => {
        const { b, current, trace, initialLength } = window.scene;
        return [current() === b, history.length - initialLength, trace.filter(([k]) => k === "pop")];
    }), [true, 1, [["pop", "/"], ["pop", "/b"]]]);
});

test("cache | pages with identical OIDs retain independent model values, rendered text and input edits", async t => {
    const page = await site(t, () => window.scene.start({
        html: "initial",
        field: { element: "input", type: "text", width: 160, height: 36, y: 60 }
    }));
    for (const [path, value] of [["/", "alpha"], ["/b", "beta"]]) {
        await visit(page, path);
        await page.evaluate(value => {
            const model = window.scene.current();
            model.val("saved", value);
            model.setTarget("html", value);
        }, value);
        await page.waitForFunction(value => document.querySelector("#App").textContent === value, value);
        await page.locator("#field").fill(value + " edit");
    }
    for (const [path, value] of [["/", "alpha"], ["/b", "beta"]]) {
        await visit(page, path);
        assert.deepEqual(await page.evaluate(() => [window.t("App").val("saved"),
            document.querySelector("#App").textContent, document.querySelectorAll("#App").length]), [value, value, 1]);
        assert.equal(await page.locator("#field").inputValue(), value + " edit");
    }
});

test("cache | window and nested scroller recover their own scroll offsets", async t => {
    const page = await site(t, () => window.scene.start({
        height: 1800,
        pane: { width: 150, height: 100, overflow: "scroll", content: { width: 550, height: 650 } }
    }));
    await page.waitForFunction(() => document.querySelector("#pane")?.scrollHeight >= 650);
    await page.evaluate(() => {
        window.scrollTo(0, 260);
        document.querySelector("#pane").scrollTo(65, 140);
    });
    const offsets = () => [scrollY, document.querySelector("#pane").scrollLeft, document.querySelector("#pane").scrollTop];
    await frames(page);
    assert.deepEqual(await page.evaluate(offsets), [260, 65, 140]);
    await visit(page, "/b");
    await page.waitForSelector("#pane");
    await page.evaluate(() => {
        window.scrollTo(0, 80);
        document.querySelector("#pane").scrollTo(17, 29);
    });
    await visit(page, "/");
    await frames(page);
    assert.deepEqual(await page.evaluate(offsets), [260, 65, 140]);
    await visit(page, "/b");
    await frames(page);
    assert.deepEqual(await page.evaluate(offsets), [80, 17, 29]);
});

for (const renderer of ["dom", "gpu"]) {
    test("cache | " + renderer + " animation pauses away from the page and resumes once", async t => {
        const page = await site(t, () => {
            const { start, children, api, animation, record } = window.scene;
            start({
                children() {
                    if (this.path !== "/") return [];
                    return [api.TargetExecutor.createTModel("host", {
                        width: 200, height: 80,
                        addChildren: children(1, () => ({
                            x: animation(0, 120, 100),
                            moved$$() { record("moved", this.getX(), location.pathname); }
                        }))
                    })];
                }
            });
        }, renderer);
        await page.waitForFunction(renderer => {
            const host = window.scene.root.getChild("host");
            const child = host?.getChild(0);
            return child?.getX() > 0 && child.getX() < 100 && (renderer === "gpu" ?
                host.particleRenderer?.canvas?.isConnected : child.animatingMap?.has("x"));
        }, renderer);
        await visit(page, "/b");
        const position = () => window.scene.root.getChild("host").getChild(0).getX();
        const paused = await page.evaluate(position);
        assert.ok(paused > 0 && paused < 120);
        await frames(page, 6);
        assert.equal(await page.evaluate(position), paused, "a cached child must stay paused");
        await visit(page, "/");
        await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "moved"));
        await frames(page);
        assert.deepEqual(await page.evaluate(() => window.scene.trace.filter(([k]) => k === "moved")),
            [["moved", 120, "/"]]);
        if (renderer === "dom") {
            assert.equal(await page.evaluate(() => {
                const child = window.scene.current().getChild("host").getChild(0);
                return new DOMMatrix(getComputedStyle(child.$dom.element).transform).m41;
            }), 120);
        } else {
            assert.equal(await page.evaluate(() => {
                const host = window.scene.current().getChild("host");
                return host.particleRenderer.canvas.isConnected && document.querySelectorAll("canvas").length === 1;
            }), true);
        }
    });
}

test("cache | pending $$ waits for both imperative animations and continues once", async t => {
    const page = await site(t, () => {
        const { start, animation, record } = window.scene;
        start({
            x: 0, opacity: 1,
            begin() {
                if (this.path === "/") {
                    this.setTarget("x", animation(0, 80, 45));
                    this.setTarget("opacity", animation(1, 0.5, 75));
                }
            },
            finish$$() { record("finish", this.path, this.getX(), this.val("opacity")); }
        });
    });
    await page.waitForFunction(() => window.scene.root.animatingMap?.has("x+") &&
        window.scene.root.animatingMap?.has("opacity+"));
    await visit(page, "/b");
    await page.waitForFunction(() => window.scene.trace.some(([k, path]) => k === "finish" && path === "/b"));
    await visit(page, "/");
    await page.waitForFunction(() => window.scene.root.isComplete());
    assert.deepEqual(await page.evaluate(() => window.scene.trace.filter(([k, path]) => k === "finish" && path === "/")),
        [["finish", "/", 80, 0.5]]);
});

test("cache | completed targets and their continuations do not replay on repeated restores", async t => {
    const page = await site(t, () => {
        const { start, record } = window.scene;
        start({ initialize() { record("once", this.path); }, next$$() { record("next", this.path); } });
    });
    for (const path of ["/", "/b", "/", "/b", "/"]) {
        await visit(page, path);
        await page.waitForFunction(() => window.scene.current().isComplete());
    }
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [
        ["start", "/"], ["once", "/"], ["next", "/"], ["start", "/b"], ["once", "/b"], ["next", "/b"]
    ]);
});

test("cache | each real click reaches the active page exactly once after multiple restores", async t => {
    const page = await site(t, () => window.scene.start({
        element: "button", type: "button", html: "click",
        onClick() { window.scene.record("click", this.path); }
    }));
    const paths = ["/", "/b", "/", "/b", "/"];
    for (const [i, path] of paths.entries()) {
        await visit(page, path);
        await page.locator("#App").click();
        await page.waitForFunction(i => window.scene.trace.filter(([k]) => k === "click").length > i, i);
    }
    await frames(page);
    assert.deepEqual(await page.evaluate(() => window.scene.trace.filter(([k]) => k === "click")),
        paths.map(path => ["click", path]));
});

test("cache | dynamic children survive a round trip and newly added siblings get distinct OIDs", async t => {
    const page = await site(t);
    const add = label => {
        const { api, current } = window.scene;
        current().addChild(new api.TModel("row", { width: 120, height: 32, html: label }));
        api.getRunScheduler().schedule(0, "added-row");
    };
    await page.evaluate(add, "first");
    await page.waitForSelector("#row");
    await visit(page, "/b");
    await page.evaluate(add, "other");
    await page.waitForSelector("#row");
    await visit(page, "/");
    await page.evaluate(add, "second");
    await page.waitForSelector("#row1");
    assert.deepEqual(await page.evaluate(() => window.scene.current().getChildren().map(child =>
        [child.oid, child.$dom.element.textContent, window.t(child.oid) === child])),
        [["row", "first", true], ["row1", "second", true]]);
});

// Hold a real XHR at the network boundary. Replaying a navigation must
// never resubmit a request, especially if the application uses POST.
async function pendingPage(t) {
    const page = await site(t);
    const requests = [];
    await page.route("**/pending", route => { requests.push(route); });
    const sent = page.waitForRequest("**/pending");
    await page.evaluate(() => {
        const { api, current, record } = window.scene;
        current().addChild(new api.TModel("request", {
            width: 30, height: 30,
            fetch: {
                value: { url: "/pending", method: "POST" },
                onSuccess(res) { record("response", res.result.id, location.pathname); }
            },
            finish$$() { record("finish", this.val("fetch").id, location.pathname); }
        }));
        api.getRunScheduler().schedule(0, "load-page-data");
    });
    await sent;
    await visit(page, "/b");
    const reply = async () => {
        assert.equal(requests.length, 1);
        assert.equal(requests[0].request().method(), "POST");
        const finished = page.waitForEvent("requestfinished", req => req.url().endsWith("/pending"));
        await requests[0].fulfill({ json: { id: 17 } });
        await finished;
        await frames(page);
    };
    return { page, requests, reply };
}

async function checkResponse(page, requests) {
    await page.waitForFunction(() => window.scene.trace.some(([k]) => k === "finish"));
    assert.equal(requests.length, 1);
    assert.deepEqual(await page.evaluate(() => window.scene.trace.filter(([k]) => k !== "start")),
        [["response", 17, "/"], ["finish", 17, "/"]]);
}

test("navigation | a pending POST still completes once after leaving and returning", async t => {
    const { page, requests, reply } = await pendingPage(t);
    await visit(page, "/");
    await reply();
    await checkResponse(page, requests);
});

test("cache | late callbacks stay off B and run on A when it becomes active again", async t => {
    const { page, requests, reply } = await pendingPage(t);
    await reply();
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["start", "/"], ["start", "/b"]]);
    await visit(page, "/");
    await checkResponse(page, requests);
});

test("history | rapid A to B to C to A keeps every entry and the last requested page", async t => {
    const page = await site(t);
    const result = await page.evaluate(async () => {
        const { pager, initialLength } = window.scene;
        await Promise.all(["/b", "/c", "/"].map(path => pager.openLink(path)));
        return [location.pathname, history.length - initialLength, pager.currentLink, history.state.link];
    });
    assert.deepEqual(result, ["/", 3, "http://localhost", "http://localhost"]);
    for (const path of ["/c", "/b", "/"]) {
        await page.evaluate(() => history.back());
        await ready(page, path);
    }
    assert.equal(await page.evaluate(() => window.scene.current() === window.scene.root), true);
});

test("cache | repeated DOM and GPU navigation keeps one live, painted canvas on the GPU page only", async t => {
    const page = await site(t, () => {
        const { start, api, children } = window.scene;
        start({
            children() {
                return this.path === "/" ? [new api.TModel("label", { width: 80, height: 40, html: "menu" })] :
                    [api.TargetExecutor.createTModel("list", { width: 120, height: 120, addChildren: children(3) })];
            }
        });
    }, "gpu");
    for (let i = 0; i < 3; i++) {
        await visit(page, "/gpu");
        await page.waitForFunction(() => window.scene.current().getChild("list")?.particleRenderer?.particleCount === 3);
        await frames(page);
        assert.deepEqual(await page.evaluate(async () => {
            const host = window.scene.current().getChild("list");
            const renderer = host.particleRenderer;
            const count = document.querySelectorAll("canvas").length;
            if (!renderer.canvas.isConnected) return [count, false, false];
            const image = await renderer.captureBitmap();
            const ctx = document.createElement("canvas").getContext("2d");
            ctx.drawImage(image, 0, 0);
            image.close();
            return [count, renderer.context instanceof GPUCanvasContext, ctx.getImageData(10, 10, 1, 1).data[3] > 0];
        }), [1, true, true]);
        await visit(page, "/");
        assert.equal(await page.locator("canvas").count(), 0);
        assert.equal(await page.locator("#label").textContent(), "menu");
        if (i === 1) {
            // The browser can also park this whole document while the GPU
            // route is detached in TargetJS's own cache. Retire the real device.
            await page.evaluate(() => {
                const { ParticleRenderer } = window.scene.api;
                window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
                if (ParticleRenderer.deviceGroup) throw new Error("GPU device group was not released");
                window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
            });
            assert.equal(await page.locator("canvas").count(), 0);
        }
    }
});
