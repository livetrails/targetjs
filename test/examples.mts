import { App, ParticleTModel, TModel, state, type TargetDefinition, type TargetOptions } from "targetj";

// A GPU model can be mounted, passed through App, or used as a save scope.
const particles = new ParticleTModel("scene", { renderer: "gpu" });
const same: ParticleTModel = App(particles);
const root: TModel = same;
await state().store("scene", { root: particles });
particles.getChildren().forEach(child => child.setTarget("opacity", 0.5));

const input = new TModel("item", {
  value: "",
  onKeyDown(e) { this.setTarget("value", e.key); }
});
input.setTarget<number>("count", 20);

const motion: TargetOptions<number> = { value: [50, 100], steps: 20 };
App({
  width: motion, height: 60, lineHeight: 60, textAlign: "center",
  borderRadius: 10, backgroundColor: "#f5f5f5", cursor: "pointer", userSelect: "none",
  role: "button", tabIndex: 0,
  html: "Like",
  onClick() { this.setTarget("scale", { value: [1.2, 1], steps: 8, interval: 12 }); },
  heart$$: {
    html: "♥", color: "crimson", fontSize: 20,
    fly() { this.setTarget("x", 34); }
  },
  fetch$$: { method: "POST", id: 123, url: "/api/like" },
  removeHearts$$() { this.removeChildren(); },
  onKey(e) { if (e.key === "Enter") this.activateTarget("onClick"); }
});

const tasks: TargetDefinition = {
  task: {
    active: false,
    value(text: string) {
      return { html: text, onClick() { this.removeChildren(); } };
    }
  },
  item: {
    onClick: {
      value(e) { this.setTarget("x", e.clientX); },
      onComplete() { this.activateTarget("task"); }
    }
  }
};
App(tasks).activateChild("task", "example");
App({ children: { x: 10, height: 25 } });
App({ children: { value(i) { return { width: i * 20, x() { return this.getCenterX(); } }; } } });
