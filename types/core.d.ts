import type { TModel } from "./tmodel.js";
import type { StyleTargetName, TransformTargetName, ColorStyleTargetName, UnitStyleTargetName } from "./styles.js";
import type { AttributeTargetName, AttributeTargetValue } from "./attributes.js";
import type { EventTargetName, UserEventMap } from "./events.js";
import type { ParticleChild } from "./particles.js";
import type { $Dom } from "./dom.js";

export type Renderer = "gpu" | "dom";
export type CompletionScope = "all" | "visible" | "none";
export type EasingFunction = (progress: number) => number;
export type EasingValue = string | EasingFunction;
export type ExecutionName<K extends string> = K | `${K}$` | `${K}$$` | `${K}$$$`;
export type TargetNames = string | readonly string[];

/** Inside a target the framework supplies the executing model as this. */
export type TargetFunction<Result = unknown, Args extends unknown[] = any[]> =
  (this: TModel, ...args: Args) => Result;

export type Sequence<T> = T | readonly T[];
type Computed<T> = T | TargetFunction<T, [cycle: number]>;
type StepCallback<T> = TargetFunction<void, [current: T, to: T, step: number, steps: number]>;
type PropertyCallbacks = {
  [K in StyleTargetName as `on${Capitalize<K>}${"Step" | "End"}`]?: StepCallback<StyleValue<K>>;
};

interface FetchEndpoint {
  url: string;
  // An API parameter called id need not be a model ID.
  id?: unknown;
}

export interface FetchOptions extends FetchEndpoint {
  method?: string;
  cacheId?: string;
  dataType?: string;
  [parameter: string]: unknown;
}

export interface FetchResult<T = unknown> {
  success: true;
  result: T;
  order: number;
  fetchingPeriod: number;
}

export interface FetchError {
  success: false;
  error: unknown;
  order: number;
  fetchingPeriod: number;
}

export type TargetControls<T = unknown> = PropertyCallbacks & {
  active?: boolean;
  initialValue?: T | TargetFunction<T>;
  steps?: Computed<Sequence<number>>;
  interval?: Computed<Sequence<number>>;
  cycles?: number | TargetFunction<number, [cycle: number, previous: number]>;
  easing?: Sequence<EasingValue> | TargetFunction<Sequence<EasingValue>, [cycle: number]>;
  loop?: Computed<boolean | "passive">;
  enabledOn?: boolean | string | TargetFunction<unknown>;
  pauseOn?: boolean | "hidden" | "noDom" | TargetFunction<boolean, [key: string]>;
  completionScope?: CompletionScope;
  instances?: Computed<number>;
  maxDomInstances?: number;
  renderer?: Renderer;
  asChild?: boolean;
  onComplete?: TargetFunction<void, []>;
  onVisibleComplete?: TargetFunction<void, []>;
  onUpdate?: TargetFunction<void, [model: TModel, key: string]>;
  onStepsEnd?: TargetFunction<void, [cycle: number]>;
  onValueChange?(this: TModel, value: T, previous: T | undefined, cycle: number): void;
  onImperativeStep?: TargetFunction<void, [key: string, current: unknown, to: unknown, step: number, steps: number]>;
  onImperativeEnd?: TargetFunction<void, [key: string, current: unknown]>;
  onSuccess?: TargetNames | TargetFunction<void, [response: FetchResult]>;
  onError?: TargetNames | TargetFunction<void, [response: FetchError]>;
} & ThisType<TModel>;

// Use method variance so a reusable numeric animation also fits dimensions
// whose static values can be CSS strings.
type ValueMethod<T> = {
  value(this: TModel, cycle: number, previous: T | undefined): Sequence<T>;
}["value"];

export type TargetOptions<T = unknown> = TargetControls<T> & {
  value?: Sequence<T> | ValueMethod<T>;
  list?: readonly T[];
};

type CompactTarget<T> =
  | readonly [T, number, number?, number?]
  | readonly [T, number, number, EasingValue, number?];

export type TargetInput<T = unknown> =
  | Sequence<T> | CompactTarget<T> | TargetOptions<T>
  | TargetFunction<Sequence<T> | CompactTarget<T>, [cycle: number, previous: T | undefined]>;

export type StyleTargetValue = string | number | boolean | Record<string, unknown>;
type StyleValue<K> =
  K extends TransformTargetName | "opacity" | "zIndex" ? number :
  K extends ColorStyleTargetName ? string :
  K extends UnitStyleTargetName | "dim" ? number | string :
  K extends "style" | "attributes" ? Record<string, unknown> :
  string | number;

export type StyleTargets = {
  [K in StyleTargetName as ExecutionName<K>]?: TargetInput<StyleValue<K>>;
};
export type AttributeTargets = {
  [K in AttributeTargetName as ExecutionName<K>]?: TargetInput<AttributeTargetValue>;
};

type Handler<K> = K extends keyof UserEventMap
  ? TargetFunction<unknown, [event: UserEventMap[K], cycle: number, previous: unknown]>
  : TargetFunction<unknown, [cycle: number, previous: unknown]>;
export type EventTargets = {
  [K in EventTargetName as ExecutionName<K>]?:
    | boolean | TargetNames | Handler<K>
    | (TargetControls & { value?: Handler<K> | TargetNames });
};

export type ChildDefinition = TModel | TargetDefinition;
type ChildResult = Sequence<ChildDefinition>;
type ChildFactory = TargetFunction<ChildResult, [index: number, cycle: number, previous: unknown]>;
export type ExplodeSource = TModel | ParticleChild | Element | $Dom;
export type ChildrenTargetOptions = TargetControls<ChildResult> & {
  value?: ChildResult | ChildFactory;
  source?: ExplodeSource | TargetFunction<ExplodeSource | undefined, []>;
};
type DirectChild = TargetDefinition & { value?: never; instances?: never; completionScope?: never };
type ChildrenTargets = {
  [K in ExecutionName<"child" | "children" | "addChildren" | "explodeChildren">]?:
    TModel | DirectChild | readonly ChildDefinition[] | ChildFactory | ChildrenTargetOptions;
};

export type FetchRequest = string | readonly string[] | FetchOptions;
type LoadingTargets = {
  [K in ExecutionName<"fetch">]?: FetchRequest | TargetFunction<FetchRequest> | TargetOptions<FetchRequest>;
} & {
  [K in ExecutionName<"fetchImage">]?: Sequence<string> | TargetFunction<Sequence<string>> | TargetOptions<string>;
};

export interface ModelOptions {
  completionScope?: CompletionScope;
  instances?: Computed<number>;
  maxDomInstances?: number;
  asChild?: boolean;
  value?: CustomTarget["value"];
  id?: string;
  otype?: string;
  element?: string;
  renderer?: Renderer;
  dom?: "required";
  $dom?: $Dom;
  html?: TargetInput<string | number | null>;
  gap?: TargetInput<number>;
  topMargin?: TargetInput<number>;
  leftMargin?: TargetInput<number>;
  bottomMargin?: TargetInput<number>;
  rightMargin?: TargetInput<number>;
  marginTop?: TargetInput<number>;
  marginLeft?: TargetInput<number>;
  marginBottom?: TargetInput<number>;
  marginRight?: TargetInput<number>;
  scrollTop?: TargetInput<number>;
  scrollLeft?: TargetInput<number>;
  bracketThreshold?: TargetInput<number>;
  bracketSize?: TargetInput<number>;
  textOnly?: boolean;
  defaultStyling?: boolean;
  domIsland?: boolean;
  reuseDomDefinition?: boolean;
  isInFlow?: TargetInput<boolean>;
  isVisible?: TargetInput<boolean>;
  isIncluded?: TargetInput<boolean>;
  preventDefault?: TargetInput<boolean>;
  canHaveDom?: TargetInput<boolean>;
  shouldBeBracketed?: TargetInput<boolean>;
  domHolder?: boolean | $Dom;
  styling?: boolean;
  transformOrder?: readonly string[];
  useTargetTransformOrder?: boolean;
  containerOverflowMode?: TargetInput<string>;
  itemOverflowMode?: TargetInput<string>;
  active?: boolean;
  start?: TargetFunction<void, []>;
}

export type TargetEntry =
  | string | number | boolean | null | undefined | readonly unknown[]
  | TargetFunction | CustomTarget | TargetDefinition | FetchEndpoint
  | TModel | Pick<$Dom, "element" | "getElement">;

// A named target may produce a child, a scalar, or an application-defined value.
// Keeping a single contextual signature lets TypeScript infer the instance index.
type CustomTarget = TargetControls<unknown> & {
  value?: TargetFunction<TargetEntry | void, [cycle: number, previous: unknown]> | string | number | boolean | null | object;
  list?: readonly unknown[];
};

export type TargetDefinition = ModelOptions & StyleTargets & Omit<AttributeTargets, "value"> &
  EventTargets & ChildrenTargets & LoadingTargets & {
    [targetName: string]: TargetEntry;
  } & ThisType<TModel>;

/** Keep custom target names extensible, while checking built-in properties. */
export type SetTargetMap = StyleTargets & AttributeTargets & {
  [targetName: string]: unknown;
};

export type ImperativeTiming =
  | [steps?: Sequence<number>, interval?: Sequence<number>, easing?: Sequence<EasingValue>]
  | [steps: Sequence<number>, easing: string];
