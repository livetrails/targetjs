import { TModel, type CancelOptions, type ModelNode, type TargetValue } from "./tmodel.js";
import type { CanvasCapture } from "./dom.js";
import type { CompletionScope, ImperativeTiming, Renderer, TargetDefinition } from "./core.js";

/** A logical GPU child doesn't own a DOM element. */
export interface ParticleChild extends ModelNode {}
export class ParticleChild {
  constructor(parent: ParticleTModel, index: number);
  parent: ParticleTModel | ParticleChild;
  gpuOwner: ParticleTModel;
  index: number;
  logicalChildren: ParticleChild[];
  isGpuGroup: boolean;
  disposed: boolean;
  isLightweightChild: true;
  targets: TargetDefinition;
  getParent(): ParticleTModel | ParticleChild;
  getRealParent(): ParticleTModel | ParticleChild;
  getChildren(): ParticleChild[];
  getChild(name: number | string): ParticleChild | undefined;
  addChild(definition: TargetDefinition, name?: string): ParticleChild | undefined;
  removeChild(child: ParticleChild): ParticleTModel;
  activateTarget(key: string): this;
  cancelAnimation(options?: CancelOptions): boolean;
}

export class ParticleTModel extends TModel {
  childHandles: ParticleChild[];
  gpuTreeRoots: ParticleChild[];
  childActualValues: Record<string, unknown>[];
  particleRenderer?: ParticleRenderer;
  particleRuntime?: ParticleRuntime;
  getInstances(): (ParticleChild | TModel)[];
  getGpuLogicalRoots(): ParticleChild[];
  getGpuDrawOrder(): number[];
  getChildrenRenderer(definition: TargetDefinition, key?: string): Renderer | "auto";
  getChildValue<T = unknown>(index: number, key: string): T | undefined;
  setChildValue(index: number, key: string, value: unknown, invalidateLayout?: boolean): boolean;
  setChildTarget(index: number, key: string, target: unknown, ...timing: ImperativeTiming): void;
  getChildTargetValues(key: string): TargetValue[] | undefined;
  addGpuChild(definition: TargetDefinition, parent?: ParticleTModel | ParticleChild, name?: string): ParticleChild | false;
  removeChild(child: TModel | ParticleChild, options?: { reset?: boolean }): this | undefined;
  removeGpuLogicalChild(child: ParticleChild): this;
  activateGpuChildTarget(index: number, key: string): void;
  invalidateLayout(): void;
  requestParticleRender(): void;
}

export class ParticleRenderer {
  constructor(model: ParticleTModel);
  tmodel: ParticleTModel;
  canvas?: HTMLCanvasElement;
  static getBackgroundImageUrl(value: string): string | undefined;
  init(): Promise<boolean>;
  render(): void;
  captureBitmap(): Promise<ImageBitmap | undefined>;
  captureExplodeSourceBitmap(): Promise<ImageBitmap | undefined>;
  setExplodeSource(source: CanvasCapture): Promise<boolean>;
  destroy(): void;
}

export class ParticleRuntime {
  constructor(model: ParticleTModel);
  tmodel: ParticleTModel;
  hasPending(key: string, scope?: CompletionScope): boolean;
  hasPendingAny(scope?: CompletionScope): boolean;
  recordChildExecution(index: number, key: string, notify?: boolean): void;
  reportActiveChildExecutions(): void;
  removeChild(index: number): void;
  resumeRestored(): void;
}

export class ParticleUtil {
  static affectsChildLayout(key: string): boolean;
  static affectsChildFlowLayout(key: string): boolean;
  static isChildrenTarget(key: string): boolean;
  static getTargetName(key: string): string;
  static isGpuTarget(key: string): boolean;
  static getTargetMode(key: string): "immediate" | "reactive" | "deferred";
  static isTransientRuntimeField(key: string): boolean;
  static isFunctionBasedTarget(target: unknown): boolean;
  static getInitialValue(target: unknown): unknown;
  static setInitialValue(child: ParticleChild, key: string, value: unknown): void;
  static requiresRuntime(key: string, target: unknown): boolean;
}
