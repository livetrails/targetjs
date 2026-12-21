import type { FetchOptions, FetchRequest, FetchResult, TargetDefinition } from "./core.js";
import type { TModel } from "./tmodel.js";
import type { TargetEvents } from "./events.js";
import type { SnapshotConfig, StateManager } from "./state.js";
import type { AnimationManager } from "./utilities.js";
import type { $Dom } from "./dom.js";

export function App<M extends TModel>(tmodel: M): M;
export function App(targets: TargetDefinition): TModel;

export namespace App {
  /** Resolves to true when startup resumed an embedded snapshot. */
  const ready: Promise<boolean>;
  let snapshot: SnapshotConfig | undefined;
  let oids: Record<string, number>;
  let tmodelIdMap: Record<string, TModel>;
  function getOid(type: string): { oid: string; num: number };
  function unmount(): Promise<void>;
}

export interface PageManager {
  initHistory(): void;
  initPage(html: string): void;
  openLinkFromHistory(state: unknown): Promise<void>;
  openLink(link: string, updateHistory?: boolean): Promise<void>;
  back(): void;
  getStateKey(link: string): string;
  storePage(link: string): Promise<void>;
  restorePage(link: string): Promise<boolean>;
}

export interface LoadingEntry {
  entryCount: number;
  resultCount: number;
  errorCount: number;
  accessIndex: number;
  cycle?: number;
}

export interface LoadingManager {
  fetch: typeof fetch;
  fetchImage: typeof fetchImage;
  getFetchKey(model: TModel, url: string, query?: unknown): string;
  getLoadingEntry(model: TModel, key: string): LoadingEntry | undefined;
  isLoadingSuccessful(model: TModel, key: string): boolean;
  isAllLoadingComplete(model: TModel, key: string): boolean;
  isNextLoadingItemSuccessful(model: TModel, key: string): boolean;
  resetLoadingError(model: TModel, key: string): void;
  getLoadingItemValue<T = unknown>(model: TModel, previous: string, current: string): T;
  isFetched(cacheId: string): boolean;
  getFetchingPeriod(fetchId: string): number | undefined;
  fetchCache<T = unknown>(cacheId: string): Omit<FetchResult<T>, "order"> | undefined;
  isBatchRequest(model: TModel, key: string): boolean;
  clear(): void;
  clearAll(): void;
}

export interface RunScheduler {
  schedule(delay: number, runId: string): void;
  scheduleOnlyIfEarlier(delay: number, runId: string): void;
  run(delay: number, runId: string): Promise<void>;
  resetRuns(): Promise<void>;
  getSnapshot(): { runId: string; delay: number }[];
  restoreSnapshot(snapshot?: readonly { runId: string; delay: number }[]): void;
}

export interface TModelManager {
  visibleOidMap: Record<string, TModel>;
  targetMethodMap: Record<string, Record<string, string[]>>;
  getVisibles(): TModel[];
  getAvailableDoms(): TModel[];
  clearAll(): void;
}

export interface TargetManager {
  applyTargetValues(model: TModel, keys?: string[]): void;
  applyTargetValue(model: TModel, key: string): void;
  setActualValues(model: TModel, keys: string[]): void;
  calculateTargetStatus(model: TModel, key: string): string;
  setActualValue(model: TModel, key: string): void;
  canUpdateTarget(model: TModel, key: string): boolean;
}

export interface LocationManager {
  clear(): void;
  calcChildren(container: TModel): void;
  calculateVisibility(model: TModel): void;
  calculateTargets(model: TModel): void;
  runEventTargets(model: TModel, keys: string[]): void;
}

export interface TargetApplication {
  throttle: number;
  debugLevel: number;
  runningFlag: boolean;
  resizeLastUpdate: number;
  $window: $Dom<Window>;
  tRoot: TModel;
  loader: LoadingManager;
  pager: PageManager;
  stateManager: StateManager;
  events: TargetEvents;
  locationManager: LocationManager;
  targetManager: TargetManager;
  animationManager: AnimationManager;
  manager: TModelManager;
  runScheduler: RunScheduler;
  start(options?: { skipSchedulerReset?: boolean }): Promise<this>;
  stop(options?: { discardState?: boolean }): Promise<this>;
  reset(options?: {
    discardState?: boolean; skipSchedulerReset?: boolean; preserveCachedModels?: boolean;
  }): Promise<void>;
  isRunning(): boolean;
  find(oid: string): TModel | undefined;
}

/** The application and its services are unavailable before startup and after unmount. */
export const tApp: TargetApplication | undefined;
export function tRoot(): TModel | undefined;
export function isRunning(): boolean;
export function getEvents(): TargetEvents | undefined;
export function getPager(): PageManager | undefined;
export function getLoader(): LoadingManager | undefined;
export function getManager(): TModelManager | undefined;
export function getTargetManager(): TargetManager | undefined;
export function getAnimationManager(): AnimationManager | undefined;
export function getRunScheduler(): RunScheduler | undefined;
export function getLocationManager(): LocationManager | undefined;
export function getScreenWidth(): number;
export function getScreenHeight(): number;
export function getVisibles(): TModel[] | undefined;
export function getResizeLastUpdate(): number | undefined;
export function getTModelById(id: string): TModel | undefined;
export function getDomTModelById(id: string): TModel | undefined;
export function fetch(model: TModel, url: FetchRequest, query?: Omit<FetchOptions, "url">, cacheId?: string): void;
export function fetchImage(model: TModel, src: string | readonly string[], cacheId?: string): void;
