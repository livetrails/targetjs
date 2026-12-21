import type {
  AttributeTargets, ChildDefinition, CompletionScope, EasingValue, ImperativeTiming,
  Sequence, SetTargetMap, StyleTargets, TargetDefinition, TargetInput
} from "./core.js";
import type { $Dom, CanvasCapture } from "./dom.js";
import type { ModelSnapshot } from "./state.js";
import type { ParticleChild } from "./particles.js";

export interface ActivationOptions {
  reset?: boolean | "tree" | "pipeline" | "all";
  asChild?: boolean;
}

export interface CancelOptions {
  mode?: "hold" | "resume" | "finish";
  commitStyle?: boolean;
}

export interface TargetValue<T = unknown> {
  value?: T;
  actual?: T;
  initialValue?: T;
  status?: string;
  step: number;
  steps: number;
  cycle: number;
  cycles: number;
  executionCount?: number;
  originalTargetName?: string;
  originalTModel?: TModel;
  isImperative?: boolean;
  [key: string]: unknown;
}

type KnownInputs = StyleTargets & AttributeTargets & { html?: TargetInput<string | number | null> };
type InputFor<K extends string> = K extends keyof KnownInputs ? KnownInputs[K] : unknown;

/** Operations available on both models and lightweight GPU children. */
export interface ModelNode {
  type: string;
  oid: string;
  x: number;
  y: number;
  absX: number;
  absY: number;
  actualValues: Record<string, unknown>;
  targetValues: Record<string, TargetValue>;
  activeTargetList: string[];
  updatingTargetList: string[];
  state(): Record<string, unknown>;
  val<T = unknown>(name: string): T;
  val<T>(name: string, value: T): this;
  pval<T = unknown>(name: string): T;
  getParentValue<T = unknown>(name: string): T;
  setTarget<M extends ModelNode, K extends string>(
    this: M, key: K, value: InputFor<K>, ...timing: ImperativeTiming
  ): M;
  /** Preserve explicit setTarget<T> calls without weakening checks for known keys. */
  setTarget<T = never>(key: string, value: [T] extends [never] ? never : TargetInput<T>, ...timing: ImperativeTiming): this;
  setTarget<M extends ModelNode>(this: M, targets: SetTargetMap, ...timing: ImperativeTiming): M;
  exists(): boolean;
  hasChildren(): boolean;
  hasActiveChildren(): boolean;
  hasUpdatingChildren(): boolean;
  hasAnimatingChildren(): boolean;
  hasAnimatingTargets(): boolean;
  isTargetImperative(key: string): boolean;
  isComplete(): boolean;
  isVisible(): boolean;
  isInFlow(): boolean;
  isIncluded(): boolean;
  isDomIsland(): boolean;
  getWidth(): number;
  getHeight(): number;
  getX(): number;
  getY(): number;
  getContentWidth(): number;
  getContentHeight(): number;
  getLayoutWidth(): number;
  getLayoutHeight(): number;
  getBaseWidth(): number;
  getBaseHeight(): number;
  getMinWidth(): number;
  getTopBaseHeight(): number;
  getMeasuringScale(): number;
  getMarginTop(): number;
  getMarginLeft(): number;
  getMarginRight(): number;
  getMarginBottom(): number;
  getPaddingTop(): number;
  getPaddingLeft(): number;
  getPaddingRight(): number;
  getPaddingBottom(): number;
  getBoxSizing(): string;
  getItemOverflowMode(): string;
  getContainerOverflowMode(): string;
  getHtml(): string | number | undefined;
}

type ChildOf<M> = M extends { childHandles: ParticleChild[] } ? TModel | ParticleChild : TModel;

export interface TModel<TTargets extends TargetDefinition = TargetDefinition> extends ModelNode {}

export class TModel<TTargets extends TargetDefinition = TargetDefinition> {
  constructor(targets: TTargets);
  constructor(type: string, targets?: TTargets, oid?: string, options?: {
    restoringRuntime?: boolean; usesExistingDom?: boolean;
  });

  oidNum: number;
  originalId?: string;
  targets: TTargets;
  targetDefinitions: TTargets;
  parent?: TModel;
  $dom: $Dom | null;
  key: string;
  value: unknown;
  prevTargetValue: unknown;
  isPrevTargetUpdated(): boolean;
  lastActualValues: Record<string, unknown>;
  targetExecutionCount: number;
  targetMethodMap: Record<string, string[]>;
  passiveTargetList: string[];
  visibleChildren: (TModel | ParticleChild)[];
  allChildrenList: TModel[];
  allChildrenMap: Record<string, TModel>;

  mount(element: string | Element): this;
  unmount(): void;
  hasDom(): boolean;
  getDomParent(): TModel | undefined;
  getDomHolder(): $Dom | null | undefined;
  getParent(): TModel | undefined;
  getRealParent(): TModel | undefined;
  getParentValueAtMyIndex<T = unknown>(name: string): T;
  getLoadedItems<T = unknown>(name: string): T[] | undefined;
  lastVal<T = unknown>(name: string): T;
  delVal(key: string): void;
  floorVal(key: string): number;
  setActual(key: string, value: unknown): void;

  addChild(child: ChildDefinition, index?: number): this;
  removeChild(child: TModel, options?: { reset?: boolean }): this | undefined;
  moveChild(child: TModel, index: number): this;
  removeChildren(): this;
  addSibling(child: ChildDefinition): void;
  removeSibling(child: TModel): void;
  getChildren<M extends ModelNode>(this: M): ChildOf<M>[];
  getChild<M extends ModelNode>(this: M, id: string | number): ChildOf<M> | undefined;
  getChildIndex(child: TModel): number;
  getChildByOid(oid: string): TModel | undefined;
  getChildrenOids(): string;
  getFirstChild<M extends ModelNode>(this: M): ChildOf<M> | undefined;
  getLastChild<M extends ModelNode>(this: M): ChildOf<M> | undefined;
  findChild<M extends ModelNode>(this: M, type: string): ChildOf<M> | undefined;
  findLastChild<M extends ModelNode>(this: M, type: string): ChildOf<M> | undefined;
  findChildren<M extends ModelNode>(this: M, type: string): ChildOf<M>[];

  addTarget(key: string, value: unknown): void;
  addTargets(targets: TargetDefinition): void;
  activateTarget(key: string, value?: unknown, options?: ActivationOptions): this;
  activateChild(key: string, value?: unknown, options?: ActivationOptions): this;
  activateTargets(keys: string[]): void;
  resetTarget(key: string): this;
  deleteTargetValue(key: string): this;
  resetTargetStep(key: string): void;
  resetTargetCycle(key: string): void;
  resetTargetInitialValue(key: string): void;
  resetTargetExecutionFlag(key: string): void;
  hasUpdatingImperativeTargets(key: string): boolean;
  getUpdatingImperativeTargets(key: string): string[];
  getAnimatingTargets(): string[];
  cancelAnimation(options?: CancelOptions): boolean;
  canTargetBeActivated(key: string, allowActive?: boolean): boolean;
  isTargetActive(key: string): boolean;
  isTargetUpdating(key: string): boolean;
  isTargetDone(key: string): boolean;
  isTargetComplete(key: string): boolean | undefined;
  isTargetTreeComplete(key: string, scope?: CompletionScope): boolean;
  isTargetVisibleTreeComplete(key?: string): boolean;
  isTargetFullyCompleted(key: string): boolean;
  arePreviousTargetsComplete(key: string): boolean;
  isTargetEnabled(key: string): boolean;
  isTargetInLoop(key: string): boolean;
  isTargetPassiveLoop(key: string): boolean;
  isExecuted(key: string): boolean | undefined;
  neverExecuted(key: string): boolean;
  isKeyAnimating(key: string): boolean;
  hasAnyUpdates(): boolean;
  hasTargetUpdates(key?: string): boolean;
  getTargetStatus(key: string): string;
  getTargetExecutionCount(key: string): number;
  getTargetValue<T = unknown>(key: string): T;
  getTargetInitialValue<T = unknown>(key: string): T;
  getTargetStep(key: string): number;
  getTargetStepPercent(key: string, step?: number, steps?: number): number;
  getTargetSteps(key: string): Sequence<number>;
  getTargetCycle(key: string): number;
  getTargetCycles(key: string): number;
  getTargetInterval(key: string): Sequence<number>;
  getTargetEasing(key: string): Sequence<EasingValue> | undefined;
  getTargetActivationTime(key: string): number | undefined;
  getTargetCreationTime(key: string): number | undefined;
  getLastUpdate(key: string): number | undefined;
  getDimLastUpdate(): number;
  getValueListPointer(key: string): number;
  getScheduleTimeStamp(key: string): number | undefined;
  getScheduleRemainingTime(key: string): number | undefined;
  isScheduledPending(key: string): boolean;

  getCenterX(): number;
  getCenterY(): number;
  getZ(): number;
  getPerspective(): number;
  getRotate(): number;
  getRotateX(): number;
  getRotateY(): number;
  getRotateZ(): number;
  getScale(): number;
  getScaleX(): number;
  getScaleY(): number;
  getScaleZ(): number;
  getSkewX(): number;
  getSkewY(): number;
  getSkewZ(): number;
  getZIndex(): number;
  getOpacity(): number;
  getScrollTop(): number;
  getScrollLeft(): number;
  getCss(): string | undefined;
  getStyle(): Record<string, unknown> | undefined;
  getBackground(): string | undefined;
  getBackgroundColor(): string | undefined;
  getAttributes(): Record<string, unknown> | undefined;
  getInputValue(): string | undefined;
  isFormControl(): boolean;
  isOverflowHidden(): boolean;
  markLayoutDirty(key: string, model?: TModel): void;
  createRuntimeSnapshot(): ModelSnapshot;
  captureExplodeSource(width?: number, height?: number, source?: TModel | Element): Promise<CanvasCapture>;
  debug(): Record<string, unknown>[];
  logTree(): void;
}
