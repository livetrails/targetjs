import type { TargetDefinition } from "./core.js";
import type { TModel } from "./tmodel.js";

/** The live, in-memory tree. It can contain functions and shared references. */
export interface ModelSnapshot {
  oid: string;
  oidNum: number;
  originalId?: string;
  type: string;
  usesExistingDom?: boolean;
  targets: Record<string, unknown>;
  targetRuntime: unknown;
  runtime: { state: Record<string, unknown>; fields: Record<string, unknown> };
  children: ModelSnapshot[];
  gpu?: { texture: boolean; surfaces: string[] };
  gpuOwnerOid?: string;
}

export interface StateCheckpoint {
  key: string;
  capturedAt: number;
  html: string;
  domTemplate: HTMLTemplateElement;
  domState: unknown;
  oids: Record<string, number>;
  rootSnapshot: ModelSnapshot;
  loaderSnapshot: unknown;
  visibleOids: string[];
  runSnapshot: { runId: string; delay: number }[];
  gpuVisuals: Record<string, {
    bitmap: ImageBitmap;
    left: number; top: number; width: number; height: number;
    clipLeft: number; clipTop: number; clipWidth: number; clipHeight: number;
  }>;
  explodeSources: Record<string, ImageBitmap>;
  /** These three fields are present for scoped saves. */
  scopeOid?: string;
  rootTag?: string | null;
  rootAttributes?: [string, string][];
  /** Window offsets are recorded only for a page save. */
  scrollLeft?: number;
  scrollTop?: number;
}

/** JSON snapshot returned by store(key, { portable: true }). */
export interface PortableSnapshot {
  format: "TargetJS";
  version: number;
  build: string;
  html: string;
  appOid: string | null;
  scopeOid?: string;
  dom: [string, string][];
  state: unknown[];
  [field: string]: unknown;
}

export interface StateScope {
  /** Limit this operation to a mounted model and its descendants. */
  root?: TModel;
}

interface SnapshotBindings {
  build?: string;
  bindings?: Record<string, unknown>;
}

export interface SnapshotConfig extends SnapshotBindings {
  definitions?: Record<string, TargetDefinition>;
  reuseResources?: boolean;
}

export interface StoreOptions extends StateScope, SnapshotBindings {
  /** Defaults to HTML. An explicit format takes priority over portable. */
  format?: "html" | "memory";
  portable?: boolean;
  compact?: boolean;
}

export interface RestoreOptions extends StateScope, SnapshotBindings {
  definitions?: Record<string, TargetDefinition>;
  app?: TargetDefinition;
  reuseDom?: boolean;
}

type StoredFormat<F, P> =
  F extends "html" ? string :
  F extends "memory" ? StateCheckpoint :
  P extends true ? PortableSnapshot :
  P extends false ? StateCheckpoint : string;

/** Preserve the possible results when a caller chooses the format dynamically. */
export type StoredState<O extends StoreOptions = {}> = O extends StoreOptions
  ? StoredFormat<"format" extends keyof O ? O["format"] : undefined,
                 "portable" extends keyof O ? O["portable"] : undefined>
  : never;

export type RestoreSource = string | StateCheckpoint | PortableSnapshot;

export interface StateManager {
  /** Each format also retains a local checkpoint, available through get(). */
  store<O extends StoreOptions = {}>(key?: string, options?: O): Promise<StoredState<O>>;
  /** With no arguments, read the snapshot embedded in the page. */
  restore(): Promise<boolean>;
  /** Accepts a local key, HTML, serialized JSON, or a snapshot object. */
  restore(source: RestoreSource | undefined, options?: RestoreOptions): Promise<boolean>;
  restoreEmbedded(): Promise<boolean>;
  toggle<O extends StoreOptions & RestoreOptions = {}>(
    key?: string, options?: O
  ): Promise<StoredState<O> | boolean>;
  has(key?: string, options?: StateScope): boolean;
  get(key?: string, options?: StateScope): StateCheckpoint | undefined;
  clear(key?: string, options?: StateScope): boolean;
  clearAll(): void;
}

export function state(): StateManager;
