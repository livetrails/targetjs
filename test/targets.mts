import TargetJS, {
  App, Easing, TModel, type TargetDefinition, type TModel as Model
} from "targetj";

const views: TargetJS.TModel[] = [];
const button = new TModel("button", {
  html: "Drag me",
  x() { return this.getCenterX(); },
  onKey(e) {
    if (e.key === "Enter") this.activateTarget("onClick");
  }
});
views.push(button);

App({
  width: "100%",
  children: views,
  onClick() {
    this.setTarget({
      x: { value: [0, 140], steps: 30, easing: Easing.EASE_IN_OUT },
      y: { list: [0, 10, 0], interval: 8 },
      scale: { value: 1.2, steps: 90 }
    });
  },
  multi: {
    instances: 4,
    value(i) {
      const index: number = i;
      // @ts-expect-error Instance index is numeric.
      i.toUpperCase();
      return { width: (index + 1) * 30, height: 40 };
    }
  },
  scroller: {
    overflowY: "scroll",
    addChildren: {
      instances: 30,
      value(i) {
        return {
          x: { value() { return [this.getCenterX(), 0]; }, steps: 50 },
          height: 32,
          html: i,
          onKeyDown(event) {
            if (event.key === "Escape") this.$dom?.blur();
            // @ts-expect-error A keyboard event has no wheel delta.
            event.deltaY;
          }
        };
      }
    },
    onContainerScroll() {
      const top = this.getScrollTop();
      if (this.getContentHeight() - top <= this.getHeight() + 120) this.activateTarget("addChildren");
    }
  },
  done$$() {
    const children: Model[] = this.getChildren();
    for (const child of children) child.setTarget("x", child.getCenterX());
  }
});

const targets = {
  children() { return new TModel("row", { height: 24 }); },
  onEnter() { this.setTarget("opacity", 0.8); },
  onLeave() { this.setTarget("opacity", 1); }
} satisfies TargetDefinition;
TargetJS.App(targets);
