import { test } from "node:test";
import assert from "node:assert/strict";
import { openScene } from "./harness.mjs";

// Dispatch through the browser so both the pad and document listeners participate.
// Synthetic events let us put competing streams in either order, even within one frame.
async function surface(t, mouseOnly = false) {
    const page = await openScene(t, "dom", { hasTouch: true });
    await page.evaluate(mouseOnly => {
        if (mouseOnly) window.PointerEvent = undefined;
        const { api, record } = window.scene;
        const events = api.getEvents();
        window.scene.mount({
            pad: {
                width: 240, height: 180, x: 0, y: 0, touchAction: "none",
                onStart() { record("start"); },
                onSwipe() { record("swipe", events.swipeX()); },
                onPinch() {
                    if (events.pinchDelta()) record("pinch", events.pinchDelta());
                },
                onEnd() { record("end"); },
                onClick() { record("click"); }
            }
        });
        const pad = () => document.getElementById("pad");
        const point = (x, buttons) => ({
            clientX: x, clientY: 60, buttons, bubbles: true, cancelable: true
        });
        let previous = [];
        window.input = {
            events,
            state: () => [events.getTouchCount(), events.cursorX()],
            pointer(type, pointerType, pointerId, x, buttons = 1) {
                pad().dispatchEvent(new PointerEvent(type, { ...point(x, buttons), pointerType, pointerId }));
            },
            mouse(type, x, buttons = 1) {
                pad().dispatchEvent(new MouseEvent(type, point(x, buttons)));
            },
            touch(type, xs) {
                // A null slot keeps the remaining contact's identifier stable.
                const touches = xs.flatMap((x, identifier) => x === null ? [] :
                    [new Touch({ identifier, target: pad(), clientX: x, clientY: 60 })]);
                const difference = (a, b) => a.filter(p => !b.some(q => q.identifier === p.identifier));
                const changedTouches = type === "touchmove" ? touches : type === "touchstart" ?
                    difference(touches, previous) : difference(previous, touches);
                previous = touches;
                pad().dispatchEvent(new TouchEvent(type, {
                    bubbles: true, cancelable: true, touches, targetTouches: touches, changedTouches
                }));
            }
        };
    }, mouseOnly);
    await page.locator("#pad").waitFor();
    await page.waitForFunction(() => window.scene.root.isComplete());
    return page;
}

test("touch owns the swipe even when pointerdown arrives first and the duplicate window expires", async t => {
    const page = await surface(t);
    await page.evaluate(() => {
        const { pointer, touch } = window.input;
        pointer("pointerdown", "touch", 7, 30);
        touch("touchstart", [30]);
        touch("touchmove", [50]);
        window.lastMove = performance.now();
    });
    await page.waitForFunction(() => performance.now() - window.lastMove > 60);
    assert.deepEqual(await page.evaluate(() => {
        const { state, pointer, touch } = window.input;
        pointer("pointermove", "touch", 7, 130);
        const during = state();
        pointer("pointerup", "touch", 7, 130, 0);
        const afterPointerUp = state();
        touch("touchmove", [75]);
        return [during, afterPointerUp, state()];
    }), [[1, 50], [1, 50], [1, 75]]);
    await page.evaluate(() => window.input.touch("touchend", []));
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "end"));
    const trace = await page.evaluate(() => window.scene.trace);
    assert.deepEqual(trace.filter(([key]) => key !== "swipe"), [["start"], ["end"]]);
});

test("a touch-first pinch ignores a competing pointer start, move and cancel", async t => {
    const page = await surface(t);
    assert.deepEqual(await page.evaluate(() => {
        const { pointer, touch, state, events } = window.input;
        touch("touchstart", [40, 100]);
        pointer("pointerdown", "touch", 5, 100);
        pointer("pointermove", "touch", 5, 160);
        pointer("pointercancel", "touch", 5, 160, 0);
        const before = state();
        touch("touchmove", [40, 160]);
        return [before, state(), events.pinchDelta()];
    }), [[2, 40], [2, 40], 1]);
    await page.waitForFunction(() => window.scene.trace.some(([key, delta]) => key === "pinch" && delta === 1));
});

for (const release of ["touchend", "touchcancel"]) {
    test(release + " with one contact left continues the same gesture and rebases the swipe", async t => {
        const page = await surface(t);
        await page.evaluate(() => window.input.touch("touchstart", [30]));
        await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "start"));
        await page.evaluate(() => window.input.touch("touchstart", [30, 90]));
        await page.waitForFunction(() => window.input.events.getTouchCount() === 2);
        assert.deepEqual(await page.evaluate(release => {
            const { touch, pointer, state, events } = window.input;
            touch("touchmove", [30, 150]);
            const delta = events.pinchDelta();
            touch(release, [null, 150]);
            const remaining = state();
            pointer("pointermove", "mouse", 1, 215, 0);
            touch("touchmove", [null, 170]);
            return [delta, remaining, state(), events.pinchDelta(), events.swipeX()];
        }, release), [1, [1, 150], [1, 170], 0, 20]);
        await page.waitForFunction(() => window.scene.trace.some(([key, x]) => key === "swipe" && x === 20));
        await page.evaluate(() => window.input.touch("touchend", []));
        await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "end"));
        assert.deepEqual(await page.evaluate(() => window.scene.trace.filter(([key]) => key !== "swipe")),
            [["start"], ["end"]]);
    });
}

test("a pen drag stays with its pointer ID across other starts, moves, releases and cancellations", async t => {
    const page = await surface(t);
    assert.deepEqual(await page.evaluate(() => {
        const { pointer, touch, state } = window.input;
        pointer("pointerdown", "pen", 3, 24);
        pointer("pointerdown", "pen", 4, 120);
        pointer("pointermove", "pen", 4, 150);
        const first = state();
        pointer("pointerup", "pen", 4, 150, 0);
        pointer("pointercancel", "pen", 4, 150, 0);
        touch("touchstart", [180]);
        touch("touchend", []);
        const second = state();
        pointer("pointermove", "pen", 3, 64);
        return [first, second, state()];
    }), [[1, 24], [1, 24], [1, 64]]);
});

test("compatibility mouse events cannot move or release a pointer drag", async t => {
    const page = await surface(t);
    assert.deepEqual(await page.evaluate(() => {
        const { pointer, mouse, state } = window.input;
        pointer("pointerdown", "mouse", 1, 20);
        mouse("mousemove", 180, 0);
        mouse("mouseup", 180, 0);
        const active = state();
        pointer("pointermove", "mouse", 1, 60);
        const moved = state();
        // A missed release from the owning pointer must still end the gesture.
        pointer("pointermove", "mouse", 1, 65, 0);
        return [active, moved, state()[0]];
    }), [[1, 20], [1, 60], 0]);
});

test("a mouse-only browser keeps its drag when a touch stream appears", async t => {
    const page = await surface(t, true);
    assert.deepEqual(await page.evaluate(() => {
        const { touch, mouse, state } = window.input;
        mouse("mousedown", 20);
        touch("touchstart", [60]);
        touch("touchcancel", []);
        mouse("mousemove", 120);
        const moved = state();
        mouse("mouseup", 120, 0);
        return [moved, state()[0]];
    }), [[1, 120], 0]);
});

test("wheel and click cannot reset an active drag, and clicks work again after release", async t => {
    const page = await surface(t);
    assert.deepEqual(await page.evaluate(() => {
        const { touch, state } = window.input;
        const pad = document.getElementById("pad");
        touch("touchstart", [20]);
        pad.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true, cancelable: true }));
        const afterWheel = state();
        pad.click();
        touch("touchmove", [55]);
        return [afterWheel, state()];
    }), [[1, 20], [1, 55]]);
    await page.evaluate(() => window.input.touch("touchend", []));
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "end"));
    await page.locator("#pad").click();
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "click"));
    assert.equal(await page.evaluate(() => window.scene.trace.filter(([key]) => key === "click").length), 1);
});

test("pointer-only touch works and each cancellation frees the next input source", async t => {
    const page = await surface(t);
    assert.deepEqual(await page.evaluate(() => {
        const { touch, pointer, state } = window.input;
        pointer("pointerdown", "touch", 2, 30);
        pointer("pointermove", "touch", 2, 45);
        const fallback = state();
        pointer("pointercancel", "touch", 2, 45, 0);
        const canceled = state()[0];
        touch("touchstart", [80, 120]);
        const pair = state();
        touch("touchcancel", []);
        const released = state()[0];
        pointer("pointerdown", "pen", 9, 95);
        return [fallback, canceled, pair, released, state()];
    }), [[1, 45], 0, [2, 80], 0, [1, 95]]);
});

test("window blur releases captured input and a new gesture can start", async t => {
    const page = await surface(t);
    assert.deepEqual(await page.evaluate(() => {
        const { touch, pointer, state } = window.input;
        touch("touchstart", [20, 60]);
        window.dispatchEvent(new Event("blur"));
        const afterBlur = state()[0];
        pointer("pointerdown", "mouse", 1, 55);
        pointer("pointermove", "mouse", 1, 95);
        return [afterBlur, state()];
    }), [0, [1, 95]]);
});

test("clearing events detaches the document drag listeners and frees ownership", async t => {
    const page = await surface(t);
    assert.deepEqual(await page.evaluate(() => {
        const { touch, pointer, events, state } = window.input;
        touch("touchstart", [40]);
        events.clearAll();
        document.dispatchEvent(new PointerEvent("pointermove", { clientX: 160, pointerType: "mouse", pointerId: 1 }));
        const afterReset = state();
        pointer("pointerdown", "pen", 7, 75);
        return [afterReset, state()];
    }), [[0, 40], [1, 75]]);
});

test("a browser pinch produces one start and one end, then hands control back to the mouse", async t => {
    const page = await surface(t);
    const client = await page.context().newCDPSession(page);
    const dispatch = (type, xs) => client.send("Input.dispatchTouchEvent", {
        type, touchPoints: xs.map((x, id) => ({ id, x, y: 60 }))
    });
    await dispatch("touchStart", [190]);
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "start"));
    // The second contact lands outside the original 240px pad.
    await page.evaluate(() => {
        document.addEventListener("touchstart", () => { window.secondDown = true; }, { capture: true, once: true });
    });
    await dispatch("touchStart", [190, 270]);
    await page.waitForFunction(() => window.secondDown);
    assert.equal(await page.evaluate(() => window.input.events.getTouchCount()), 2);
    await dispatch("touchMove", [110, 270]);
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "pinch"));
    await dispatch("touchEnd", []);
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "end"));
    assert.deepEqual(await page.evaluate(() => window.scene.trace), [["start"], ["pinch", 1], ["end"]]);

    await page.mouse.move(30, 60);
    await page.mouse.down();
    await page.mouse.move(90, 60);
    await page.waitForFunction(() => window.scene.trace.some(([key]) => key === "swipe"));
    await page.mouse.up();
    await page.waitForFunction(() => window.scene.trace.filter(([key]) => key === "end").length === 2);
    assert.deepEqual(await page.evaluate(() => window.scene.trace.slice(3)), [["start"], ["swipe", 60], ["end"]]);
});

test("a real drag can leave the pad, release outside and start a fresh drag inside", async t => {
    const page = await surface(t);
    for (const [i, end] of [310, 85].entries()) {
        await page.mouse.move(25, 60);
        await page.mouse.down();
        await page.waitForFunction(n => window.scene.trace.filter(([k]) => k === "start").length === n, i + 1);
        await page.mouse.move(end, 60);
        await page.waitForFunction(n => window.scene.trace.filter(([k]) => k === "swipe").length >= n, i + 1);
        await page.mouse.up();
        await page.waitForFunction(n => window.scene.trace.filter(([k]) => k === "end").length === n, i + 1);
    }
    assert.deepEqual(await page.evaluate(() => window.scene.trace),
        [["start"], ["swipe", 285], ["end"], ["start"], ["swipe", 60], ["end"]]);
});

test("reusing a pen pointer ID from a different device cannot cancel or move the pen", async t => {
    const page = await surface(t);
    assert.deepEqual(await page.evaluate(() => {
        const { pointer, state } = window.input;
        pointer("pointerdown", "pen", 5, 28);
        pointer("pointermove", "touch", 5, 145);
        pointer("pointercancel", "touch", 5, 145, 0);
        const before = state();
        pointer("pointermove", "pen", 5, 90);
        const during = state();
        pointer("pointerup", "pen", 5, 90, 0);
        return [before, during, state()[0]];
    }), [[1, 28], [1, 90], 0]);
});

test("a second pinch after cancel measures its own span even with reused contact IDs", async t => {
    const page = await surface(t);
    const deltas = await page.evaluate(() => {
        const { touch, events, state } = window.input;
        touch("touchstart", [10, 50]);
        touch("touchmove", [10, 90]);
        const first = events.pinchDelta();
        touch("touchcancel", []);
        const released = state()[0];
        touch("touchstart", [20, 180]);
        touch("touchmove", [20, 100]);
        const second = events.pinchDelta();
        touch("touchend", []);
        return [first, released, second, state()[0]];
    });
    assert.deepEqual(deltas, [1, 0, -0.5, 0]);
});
