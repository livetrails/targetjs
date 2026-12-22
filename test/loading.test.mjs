import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

// Fulfill local routes ourselves so ordering depends on the test, not a remote API.
test("fetch success is visible to the next $$ target", async t => {
    const page = await openScene(t);
    await page.route("**/fixture/item", route => route.fulfill({ json: { id: 17 } }));
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            fetch: {
                value: "/fixture/item",
                onSuccess(response) { record("success", response.result.id); }
            },
            finish$$() { record("finish", this.val("fetch").id); }
        });
    });
    await page.waitForFunction(() => window.scene.root.isComplete() && window.scene.trace.length);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["success", 17], ["finish", 17]]);
});

test("a failed HTTP request calls onError once and releases the request", async t => {
    const page = await openScene(t, "dom", { expectedHttpError: "http://localhost/fixture/missing" });
    await page.route("**/fixture/missing", route => route.fulfill({ status: 404, body: "Missing" }));
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            fetch: {
                value: "/fixture/missing",
                onSuccess() { record("unexpected success"); },
                onError() { record("error"); }
            }
        });
    });
    await page.waitForFunction(() => window.scene.trace.length && window.scene.root.isComplete());
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["error"]]);
});

test("fetchImage decodes dimensions before its continuation", async t => {
    const page = await openScene(t);
    await page.route("**/fixture/logo.svg", route => route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="19" height="13"><rect width="19" height="13"/></svg>'
    }));
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            fetchImage: "/fixture/logo.svg",
            finish$$() {
                const { width, height } = this.val("fetchImage");
                record(width, height);
            }
        });
    });
    await page.waitForFunction(() => window.scene.trace.length);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [[19, 13]]);
});

test("concurrent responses arriving backwards keep request order and hold $$", { timeout: 18000 }, async t => {
    const page = await openScene(t);
    const routes = new Map();
    const received = Promise.withResolvers();
    await page.route("**/fixture/batch/*", route => {
        routes.set(route.request().url().split("/").at(-1), route);
        if (routes.size === 2) received.resolve();
    });
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            fetch: {
                value: ["/fixture/batch/first", "/fixture/batch/second"],
                onSuccess(res) { record("response", res.result.id); }
            },
            finish$$() { record("finish", this.val("fetch").map(v => v.id)); }
        });
    });
    await received.promise;
    await routes.get("second").fulfill({ json: { id: 2 } });
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "response"));
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["response", 2]]);
    await routes.get("first").fulfill({ json: { id: 1 } });
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "finish"));
    assert.deepEqual(await page.evaluate(() => window.scene.trace),
        [["response", 2], ["response", 1], ["finish", [1, 2]]]);
});

for (const renderer of ["dom", "gpu"]) {
    test(renderer + " | a delayed success starts child animations that must settle before $$", { timeout: 20000 }, async t => {
        const page = await openScene(t, renderer);
        const pending = Promise.withResolvers();
        await page.route("**/fixture/move", route => pending.resolve(route));
        await page.evaluate(() => {
            const { children, record, animation } = window.scene;
            window.scene.mount({
                addChildren: children(2),
                fetch$$: {
                    value: "/fixture/move",
                    onSuccess({ result }) {
                        record("loaded", result.end);
                        this.getChildren().forEach((child, i) => {
                            child.setTarget("x", animation(0, result.end + i, 8 + i * 4));
                        });
                    }
                },
                finish$$() { record("finish", this.getChildren().map(child => child.getX())); }
            });
        });
        const route = await pending.promise;
        assert.deepEqual(await page.evaluate(() => window.scene.trace), []);
        await route.fulfill({ json: { end: 65 } });
        await page.waitForFunction(() => window.scene.root.isComplete() && window.scene.trace.some(([k]) => k === "finish"));
        assert.deepEqual(await page.evaluate(() => window.scene.trace), [["loaded", 65], ["finish", [65, 66]]]);
    });
}

test("independent child requests finish in response order while the parent waits for both", { timeout: 20000 }, async t => {
    const page = await openScene(t);
    const routes = new Map();
    const waiting = Promise.withResolvers();
    await page.route("**/fixture/side/*", route => {
        routes.set(route.request().url().split("/").at(-1), route);
        if (routes.size === 2) waiting.resolve();
    });
    await page.evaluate(() => {
        const { record } = window.scene;
        const part = side => ({
            width: 55, height: 40, fetch: "/fixture/side/" + side,
            loaded$$() { record(side, this.val("fetch").id); }
        });
        window.scene.mount({
            left: part("left"), right: part("right"),
            finish$$() { record("finish", this.getChild("left").val("fetch").id, this.getChild("right").val("fetch").id); }
        });
    });
    await waiting.promise;
    await routes.get("right").fulfill({ json: { id: 2 } });
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "right"));
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["right", 2]]);
    await routes.get("left").fulfill({ json: { id: 1 } });
    await page.waitForFunction(() => window.scene.root.isComplete() && window.scene.trace.length >= 3);
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["right", 2], ["left", 1], ["finish", 1, 2]]);
});

test("reactivating a failed fetch with reset delivers just the successful retry", async t => {
    const page = await openScene(t, "dom", { expectedHttpError: "http://localhost/fixture/retry" });
    let requests = 0;
    await page.route("**/fixture/retry", route => route.fulfill(++requests === 1 ?
        { status: 503, body: "try again" } : { json: { id: 18 } }));
    await page.evaluate(() => {
        const { record } = window.scene;
        window.scene.mount({
            fetch: {
                value: "/fixture/retry",
                onSuccess(res) { record("success", res.result.id); },
                onError() { record("error"); }
            }
        });
    });
    await page.waitForFunction(() => window.scene.trace.length && window.scene.root.isComplete());
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["error"]]);
    await page.evaluate(() => { window.scene.root.activateTarget("fetch", { reset: true }); });
    await page.waitForFunction(() => window.scene.trace.length >= 2 && window.scene.root.isComplete());
    assert.equal(requests, 2);
    assert.deepEqual(await page.evaluate(() => [window.scene.trace, window.scene.root.val("fetch").id]),
        [[["error"], ["success", 18]], 18]);
});
