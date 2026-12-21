// Compile as an application, using only the published entry point.
import TargetJS, {
  App, Easing, TModel, Moves, getEvents, getPager, getScreenWidth, state,
  ParticleTModel, ParticleChild, ParticleUtil, HtmlToCanvas, TargetExecutor, TUtil,
  type StateCheckpoint, type PortableSnapshot, type TargetDefinition, type TargetOptions,
  type StoreOptions
} from "targetj";

const app = App({ width: 120, height: 40 });
const resumed: boolean = await App.ready;
const page: string = await state().store("home");
const checkpoint: StateCheckpoint = await state().store("demo", { root: app, format: "memory" });
await state().restore("demo", { root: app });
app.getChildren();
app.activateChild("item", "example");
app.unmount();

App.snapshot = { build: "v1", bindings: { ease: Math.sin }, reuseResources: true };
const html: string = await state().store();
const scoped: string = await state().store("demo", { root: app, compact: true });
const json: PortableSnapshot = await state().store("home", { portable: true });
const memory: StateCheckpoint = await state().store("home", { portable: false });
const explicit: string = await state().store("home", { portable: true, format: "html" });
const restored: boolean = await TargetJS.state().restore();
await state().restore(page);
await state().restore(checkpoint);
await state().restore(JSON.stringify(json));
await state().restore(json, { app: { width: 120 }, definitions: { button: { html: "Go" } } });
await state().restore(scoped, { root: app, reuseDom: true });
const toggled: boolean | StateCheckpoint = await state().toggle("item", { root: app, format: "memory" });
const local: StateCheckpoint | undefined = state().get("demo", { root: app });
if (state().has("demo", { root: app })) state().clear("demo", { root: app });
const choice: StoreOptions = Math.random() ? { format: "memory" } : { portable: true };
const dynamic: string | PortableSnapshot | StateCheckpoint = await state().store("demo", choice);

const animation: TargetOptions<number> = {
  value(cycle) { return [this.getX(), cycle * 50]; },
  initialValue: 0,
  interval: 10,
  steps: [10, 40],
  easing: Easing.EASE_IN_OUT,
  onValueChange(value, previous) { this.setTarget("html", value + (previous ?? 0)); },
  onComplete() { this.activateTarget(this.key); }
};

const definition: TargetDefinition = {
  width() { return Math.min(300, getScreenWidth()); },
  height: 60, x: animation, x$$: [120, 40, 10, Easing.EASE_OUT],
  scale: { value: [1, 1.2, 1], steps: 20, pauseOn() { return !this.isVisible(); } },
  width$$$: { value: 200, steps: 20, onValueChange(value) { this.setTarget("html", String(value)); } },
  onResize: ["width", "height"],
  onKeyDown(e) {
    if (e.key === "Enter") this.activateTarget("onClick");
    // @ts-expect-error KeyboardEvent is not a mouse event
    e.clientX;
  },
  onClick: {
    value(e) { this.setTarget("x", e.clientX, 10, Easing.EASE_OUT); },
    onComplete() { this.activateTarget("follow", { reset: "tree" }); }
  },
  onSwipe() { this.setTarget({ x: getEvents()!.swipeX(this), y: getEvents()!.swipeY(this) }); },
  follow: {
    active: false, completionScope: "none",
    value() { this.getChildren().forEach(child => child.setTarget("opacity", 1)); }
  },
  fetch$$: {
    value() { return { url: "/items", method: "GET" }; },
    onSuccess(res) { this.val("items", res.result); },
    onError(res) { this.val("error", res.error); }
  },
  button: {
    element: "button",
    width() { return this.getParentValue<number>("width") / 2; },
    onKey(e) { if (e.key === "Enter") this.activateTarget("onClick"); },
    onClick() { this.setTarget("html", "OK"); }
  },
  addChildren$$: {
    instances() { return this.getChildren().length + 1; },
    renderer: "gpu", completionScope: "visible", maxDomInstances: 50,
    value(i) {
      return {
        width: 30, height: 30, html: i,
        x: i * 5, y: { value: [0, 50], steps: 50 },
        onClick() { this.setTarget("opacity", 0.5); }
      };
    }
  },
  explodeChildren$$: { source() { return this; }, instances: 25, value(i) { return { x: i * 5 }; } },
  onVisibleChildrenChange() { this.visibleChildren.forEach(child => child.setTarget("scale", 1)); }
};

const model = new TModel("demo", definition);
model.val("count", 1).activateTarget("refresh").setTarget("x", animation);
model.setTarget({ x: { list: [0, 1], steps: [1, 2] }, y: 50 }, 20, 16, Easing.LINEAR);
model.setTarget(Moves.shake(model, { strength: 5 }));
model.setTarget("x", model.getCenterX(), 20, Easing.EASE_IN);
const count: number = model.val<number>("count");
model.getChild(0)?.$dom?.focus();
model.addChild({ width: 120 }).removeChildren();
model.addTargets({ onEnd() { this.activateTarget("reset"); } });
model.getChildren().forEach(child => child.cancelAnimation({ mode: "finish" }));
const completed: boolean = model.isTargetTreeComplete("move$$", "visible");
const created = new TargetJS.TModel({ width() { return this.getCenterY(); } });
const root = TargetJS.App(created).mount("#app");
const gpu = new ParticleTModel("particles", { renderer: "gpu" });
const items = gpu.getInstances();
items.forEach(item => item.setTarget("scale", 1));
const particle = new ParticleChild(gpu, 0);
const immediate = ParticleUtil.getTargetMode("x");
const url = HtmlToCanvas.getBackgroundImageUrl("url(image.png)");
const child = TargetExecutor.createTModel("button", { html: "Go" });
window.TargetJS.App({ children() { return [child, model]; } });
const fraction: number = Easing.cubicBezier(0, 0, 1, 1)(0.5);
getPager()?.openLink("/docs");
if (TUtil.webGpuAvailable) gpu.requestParticleRender();
await App.unmount();
