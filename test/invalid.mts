import TargetJS, { App, state, type StateCheckpoint, type StoreOptions } from "targetj";
const model = App({ width: 10 });

// @ts-expect-error A default save returns HTML.
const checkpoint: StateCheckpoint = await state().store();
// @ts-expect-error Memory saves return a local checkpoint.
const text: string = await state().store("demo", { format: "memory" });
// @ts-expect-error A portable save has a JSON object result.
const portable: string = await state().store("demo", { portable: true });
declare const options: StoreOptions;
// @ts-expect-error An unknown choice of format cannot guarantee HTML.
const guaranteedHtml: string = await state().store("demo", options);
// @ts-expect-error JSON is selected with portable, not a third format.
await state().store("demo", { format: "json" });
// @ts-expect-error Scope requires a mounted model.
await state().restore("demo", { root: "app" });
// @ts-expect-error Unrecognized restore payload.
await state().restore({ snapshot: "demo" });
// @ts-expect-error Scope goes in the options object.
await state().store("demo", model, { portable: true });
// @ts-expect-error Only the available renderers are supported.
App({ renderer: "canvas" });
// @ts-expect-error Invalid completion scope.
App({ addChildren: { completionScope: "sometimes", instances: 10 } });
// @ts-expect-error Steps must be numeric.
App({ x: { value: 10, steps: "fast" } });
// @ts-expect-error Catch invalid steps on imperative targets too.
model.setTarget("x", { value: 5, steps: "fast" });
// @ts-expect-error Invalid reset mode.
model.activateTarget("task", 2, { reset: "everything" });
// @ts-expect-error No catch-all export index.
TargetJS.UnknownModule();
// @ts-expect-error The runtime method takes a string key.
model.activateChild(123);
// @ts-expect-error Invalid renderer on a named child.
App({ button: { renderer: "canvas" } });
// @ts-expect-error Invalid step count on a nested style.
App({ button: { scale: { steps: "fast" } } });
// @ts-expect-error Invalid completion scope on a named target.
App({ motion: { completionScope: "sometimes", value() {} } });
