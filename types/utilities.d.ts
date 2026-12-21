import { TModel, type ActivationOptions, type CancelOptions, type ModelNode } from "./tmodel.js";
import type { CompletionScope, EasingFunction, TargetDefinition } from "./core.js";
import type { ModelSnapshot } from "./state.js";
import type { $Dom } from "./dom.js";

export class Easing {
  static readonly LINEAR: "linear";
  static readonly EASE: "ease";
  static readonly EASE_IN: "ease-in";
  static readonly EASE_OUT: "ease-out";
  static readonly EASE_IN_OUT: "ease-in-out";
  static readonly STEP_START: "step-start";
  static readonly STEP_END: "step-end";
  static easeMap: Map<string, EasingFunction>;
  static isEasing(value: unknown): boolean;
  static easingFunction(value: string): EasingFunction;
  static cubicBezier(x1: number, y1: number, x2: number, y2: number): EasingFunction;
}

export interface BounceOptions {
  xStart?: number; yStart?: number; widthStart?: number; heightStart?: number;
  bFactor?: number; cFactor?: number; rotationStart?: number; rIncrement?: number;
}

type Motion<K extends string> = Record<K, { list: number[] }>;
export class Moves {
  static bounce(from: number, to: number, options?: BounceOptions):
    Motion<"x" | "y" | "width" | "height" | "rotate">;
  static bounceSimple(model: TModel, options?: BounceOptions & { from?: number; to?: number }):
    Motion<"x" | "y" | "width" | "height" | "rotate">;
  static shake(model: TModel, options?: {
    xStart?: number; width?: number; height?: number; bFactor?: number; cFactor?: number; strength?: number;
  }): Motion<"x" | "width">;
  static spiral(options?: {
    startAngle?: number; endAngle?: number; angleStep?: number;
    x?: number; y?: number; width?: number; height?: number;
  }): Motion<"x" | "y" | "rotate">;
}

export class SearchUtil {
  static clear(): void;
  static find(oid: string): TModel | undefined;
  static findByType(type: string): TModel | undefined;
  static findByTarget(target: string): TModel | undefined;
  static findParentByType(child: TModel, type: string): TModel | undefined;
  static findParentByTarget(child: TModel, target: string, value?: unknown): TModel | undefined;
  static findEventHandler(model: TModel, name: string): TModel | undefined;
  static findFirstHandler(model: TModel, name: string): TModel | undefined;
  static findFirstClickHandler(model: TModel): TModel | undefined;
  static findFirstSwipeHandler(model: TModel): TModel | undefined;
  static findFirstPinchHandler(model: TModel): TModel | undefined;
}

export class TUtil {
  static webGpuDeviceFailed?: boolean;
  static webGpuAvailable: boolean;
  static webGpuInitPromise?: Promise<boolean>;
  static initWebGpu(): Promise<boolean>;
  static hasWebGpu(): boolean;
  static contains(parent: TModel, model: TModel): boolean;
  static uniqueTModels(models: TModel[]): TModel[];
  static getDeepList(parent: TModel): TModel[];
  static list2map<T>(list: readonly string[], defaultValue: T): Record<string, T>;
  static areEqual(a: unknown, b: unknown, deepEquality?: boolean): boolean;
  static momentum(past: number, current: number, time?: number, deceleration?: number, maxDistance?: number):
    { distance: number; duration: number; momentumDistance: number };
  static isDefined<T>(value: T): value is NonNullable<T>;
  static hasProperty(object: object, key: PropertyKey): boolean;
  static isNumber(value: unknown): value is number;
  static limit(value: number, low: number, high: number): number;
  static capitalizeFirstLetter(value: string): string;
  static getLoadTargetName(name: string): string;
  static formatNum(value: number, precision?: number): string | 0;
  static now(): number;
  static distance(x1: number, y1: number, x2: number, y2: number): number;
  static getFullLink(link: string): string;
  static isStringBooleanOrNumber(value: unknown): value is string | boolean | number;
  static logTree(model?: TModel, tab?: string): void;
  static logBranch(model: TModel): void;
  static cloneTargetDefinition<T>(definition: T): T;
}

export class TargetData {
  static defaultActualValues(): Record<string, unknown>;
  static styleTargetMap: Record<string, boolean>;
  static gpuTargetMap: Record<string, boolean>;
  static asyncStyleTargetMap: Record<string, boolean>;
  static attributeTargetMap: Record<string, boolean>;
  static allEventMap: Record<string, unknown>;
  static internalEventMap: Record<string, unknown>;
  static targetToEventsMapping: Record<string, string[]>;
  static lifecycleMethodSet: Set<string>;
  static eventSet: Set<string>;
  static styleSet: Set<string>;
  static reservedKeywordSet: Set<string>;
  static activationKeywordSet: Set<string>;
  static toCanonicalKey(key: string): string;
  static isLifeCycleMethod(name: string): boolean;
  static isWaapiSupported(key: string): boolean;
  static isTransformKey(key: string): boolean;
  static affectsVisibility(key: string): boolean;
  static requiresDom(name: string): boolean;
}

export class TargetParser {
  static isPlainObject(value: unknown): value is Record<string, unknown>;
  static hasLifecycle(value: unknown): boolean;
  static hasTargetSuffix(key: string): boolean;
  static isTargetKey(key: string): boolean;
  static scoreChild(value: unknown): boolean;
  static classifyEntry(key: string, value: unknown): string;
  static isTargetSpecObject(value: unknown): boolean;
  static getTargetInstances(model: TModel, key: string, target?: unknown, cycle?: number): number;
  static isChildrenTarget(key: string, value: unknown): boolean;
  static isChildTarget(key: string, value: unknown): boolean;
  static isChildObjectTarget(key: string, value: unknown): boolean;
  static hasNestedChildren(definition: unknown): boolean;
  static getNestedChildren(definition: TargetDefinition): [string, unknown][];
  static hasChildValues(key: string, value: unknown): boolean;
  static isListTarget(value: unknown): boolean;
  static isFetchTarget(key: string, value: unknown): boolean;
  static isFetchImageTarget(key: string, value: unknown): boolean;
  static isObjectTarget(key: string, value: unknown): boolean;
  static isIntervalTarget(value: unknown): boolean;
  static isPrimitiveArray(value: unknown): boolean;
  static isValueStepsCycleArray(value: unknown): boolean;
  static getInitialTargetValue(model: TModel, key: string, target: unknown, cycle?: number): unknown;
  static isExplodeChildrenTarget(key: string): boolean;
}

export class TargetUtil {
  static currentTargetName?: string;
  static currentTModel?: TModel;
  static isSafeTargetKey(key: unknown): boolean;
  static getOwnTarget<T>(targets: Record<string, T>, key: string): T | undefined;
  static getTargetName(name: string): string | undefined;
  static withContext<T>(model: TModel, key: string, run: () => T): T;
  static isTModelComplete(model: ModelNode, scope?: CompletionScope): boolean;
  static getCompletionBlockers(model: ModelNode, scope?: CompletionScope): { name: string; value: unknown }[];
  static isTargetTreeComplete(model: TModel, key: string, scope?: CompletionScope): true | string;
  static isTargetFullyCompleted(model: TModel, key: string): boolean;
  static arePreviousTargetsComplete(model: TModel, key: string): true | string;
  static isTargetUpdating(model: TModel, key: string): boolean;
  static getResetOptions(options?: ActivationOptions): { shouldReset: boolean; clearChildActions: boolean };
  static resetTargetState(model: TModel, key: string, options?: ReturnType<typeof TargetUtil.getResetOptions>): void;
}

export class TargetExecutor {
  static createTModel(key: string, targets: TargetDefinition): TModel;
  static executeDeclarativeTarget(model: TModel, key: string, options?: { prepare?: boolean; schedule?: boolean }): void;
  static executeImperativeTarget(model: TModel, key: string, value: unknown, steps?: number, interval?: number,
    easing?: string, originalName?: string, originalModel?: TModel, cycles?: number, options?: object): void;
  static resolveTargetValue(model: TModel, key: string, cycle: number): unknown;
  static requiresCss3DTransform(definition: TargetDefinition): boolean;
}

export class TModelUtil {
  static getRootDom(): $Dom;
  static getPageDom(): $Dom;
  static captureDomState(dom: $Dom): unknown;
  static getMarginValue(model: TModel, side: string): number;
  static getPaddingValue(model: TModel, side: string): number;
  static isWidthDefined(model: TModel): boolean;
  static isHeightDefined(model: TModel): boolean;
  static isXDefined(model: TModel): boolean;
  static isYDefined(model: TModel): boolean;
  static resolveDimension(value: number | string, parentSize: number): number;
  static getTransformOperations(model: TModel, values: Record<string, unknown>): { name: string; args: unknown }[];
  static getTransformString(model: TModel, values: Record<string, unknown>): string;
  static calcAbsolutePositionFromDom(model: TModel): void;
}

export class StateUtil {
  static isPlainObject(value: unknown): boolean;
  static isTModel(value: unknown): value is TModel;
  static isTModelReference(value: unknown): boolean;
  static createTModelReference(model: TModel): { __targetjsTModelRef: string };
  static encodeValue(value: unknown): unknown;
  static decodeValue<T = unknown>(value: unknown, models: Record<string, TModel>): T;
  static createRuntimeSnapshot(model: TModel): ModelSnapshot;
  static fromRuntimeSnapshot(snapshot: ModelSnapshot, model: typeof TModel, options?: object):
    { root: TModel; tmodelIdMap: Record<string, TModel>; models: TModel[] };
}

export class ColorUtil {
  static colors: Record<string, string>;
  static color2Integers(color: string): [number, number, number] | undefined;
}

export class Bracket extends TModel {
  constructor(parent: TModel);
}

export class BracketGenerator {
  static generate(page: TModel, regenerate?: boolean): TModel[];
  static createBracket(page: TModel, startIndex: number, endIndex: number, list: TModel[]): Bracket;
  static reset(): void;
}

export interface AnimationBatch {
  frames: unknown[];
  keyMap: Record<string, unknown>;
  targetValueEpochs: Record<string, number>;
  totalDuration: number;
}

export class AnimationManager {
  isShuttingDown: boolean;
  animate(model: TModel, batch?: AnimationBatch, hooks?: unknown, pausedKeys?: unknown): void;
  cancelTModelAnimation(model: TModel, options?: CancelOptions): boolean;
  cancelKey(model: TModel, key: string): void;
  deleteAnimation(model: TModel): void;
  deleteAll(options?: { discardState?: boolean }): Promise<void>;
  flushOneFrame(): Promise<void>;
}

export class AnimationUtil {
  static emptyBatch(): AnimationBatch;
  static getAnimationHooks(): object;
  static removeKeysFromBatch(batch: AnimationBatch, keys: string[]): void;
  static detachAnimationsOnDeleteDom(model: TModel): void;
}

export interface ViewportRect { x: number; y: number; r: number; b: number; source?: unknown }
export class VisibilityUtil {
  static calcVisibility(child: ModelNode): boolean;
  static checkVisibility(model: ModelNode, rect: ViewportRect): { clip?: ViewportRect; isVisible: boolean };
  static getScreenViewportRect(): ViewportRect;
  static getParentClip(model: ModelNode): ViewportRect;
  static rectsOverlap(a: ViewportRect, b: ViewportRect, verticalOnly?: boolean): boolean;
  static intersectRects(parent: ModelNode, a: ViewportRect, b: ViewportRect): ViewportRect;
  static getUnappliedScroll(model: ModelNode): { x: number; y: number };
}

export class ScheduleUtil {
  static scheduleExecution(model: TModel, key: string): number | undefined;
  static getSchedulingKeys(model: TModel): string[];
  static pauseResumeSchedule(model: TModel): void;
  static pauseSchedule(model: TModel, key: string): void;
  static resumeSchedule(model: TModel, key: string): void;
  static shouldPauseTarget(model: TModel, key: string): boolean;
}
