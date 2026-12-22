import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

async function surface(t, mode) {
    const page = await openScene(t, "dom", { hasTouch: mode === "pinch" });
    await page.evaluate(mode => {
        const { api, record } = window.scene;
        const pad = {
            width: 240, height: 180, backgroundColor: "purple",
            tabIndex: 0, preventDefault: true, html: "Ready",
            onClick() { record("click"); this.setTarget("html", "Clicked"); }
        };
        if (mode === "drag") {
            pad.onSwipe = () => record("swipe", api.getEvents().swipeX());
            pad.onEnd = () => record("end");
        } else if (mode === "pinch") {
            pad.touchAction = "none";
            pad.onPinch = () => record(window.scene.moved ? "pinchMove" : "pinch", api.getEvents().pinchDelta());
        } else if (mode === "wheel") {
            pad.onScroll = () => record("wheel", api.getEvents().deltaY());
        } else {
            pad.onKey = e => record("key", e.key);
        }
        window.scene.mount({ pad });
    }, mode);
    await page.locator("#pad").waitFor();
    await page.waitForFunction(() => window.scene.root.isComplete());
    return page;
}

test("click updates the DOM and Enter reaches the focused target", async t => {
    const page = await surface(t, "keyboard");
    await page.locator("#pad").click();
    await page.getByText("Clicked", { exact: true }).waitFor();
    await page.locator("#pad").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "key"));
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["click"], ["key", "Enter"]]);
});

test("dragging the pointer fires onSwipe without a click", async t => {
    const page = await surface(t, "drag");
    await page.mouse.move(30, 60);
    await page.mouse.down();
    await page.mouse.move(160, 60, { steps: 8 });
    await page.waitForFunction(() => window.scene.trace.some(([key, x]) => key === "swipe" && x > 50));
    await page.mouse.up();
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "end"));
    const trace = await page.evaluate(() => window.scene.trace);
    assert.ok(!trace.some(([key]) => key === "click"), JSON.stringify(trace));
});

test("onScroll receives the direction of a real wheel event", async t => {
    const page = await surface(t, "wheel");
    await page.mouse.move(60, 60);
    await page.mouse.wheel(0, 30);
    await page.mouse.wheel(0, 80);
    await page.waitForFunction(() => window.scene.trace.some(([key, dy]) => key === "wheel" && dy !== 0));
    const delta = await page.evaluate(() => window.scene.trace.find(([key]) => key === "wheel")[1]);
    assert.ok(delta > 0, String(delta));
});

test("the first two-finger movement reports the change in span", async t => {
    const page = await surface(t, "pinch");
    const client = await page.context().newCDPSession(page);
    const touch = (type, xs) => client.send("Input.dispatchTouchEvent", {
        type, touchPoints: xs.map((x, id) => ({ id, x, y: 80 }))
    });
    await touch("touchStart", [90, 140]);
    // Wait until the framework has both contacts before expanding their span.
    await page.waitForFunction(() => window.scene.api.getEvents().getTouchCount() === 2);
    // Start at 50 px separation. A single move to 130 px should yield 130 / 50 - 1.
    await page.evaluate(() => {
        document.addEventListener("touchmove", () => { window.scene.moved = true; }, { capture: true, once: true });
    });
    await touch("touchMove", [50, 180]);
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "pinchMove"));
    await touch("touchEnd", []);
    const deltas = await page.evaluate(() => window.scene.trace.filter(([k]) => k === "pinchMove").map(e => e[1]));
    assert.ok(deltas.every(Number.isFinite));
    assert.ok(deltas.some(delta => Math.abs(delta - 1.6) < 0.001), JSON.stringify(deltas));
});
