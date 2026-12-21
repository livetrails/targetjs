import type { TModel } from "./tmodel.js";

export class $Dom<E extends Element | Window | Document | DocumentFragment = HTMLElement> {
  constructor(element?: string | E);
  element: E | null | undefined;
  create(tag: string): void;
  exists(): boolean;
  getElement(): E | null | undefined;
  clone(): Node;
  supportsWAAPI(): boolean;
  getTagName(): string | undefined;
  getComputedStyle(): CSSStyleDeclaration | undefined;
  getComputedStyle(name: string): string | undefined;
  contains(element: Element): boolean;
  ensureId(id: string): void;
  getId(): string | null | undefined;
  focus(): void;
  blur(): void;
  attr(name: string): string | null | undefined;
  attr(name: string, value: string | number | boolean): void;
  /** Setting an input also returns its previous value. */
  value(value?: string | number): string | undefined;
  select(): void;
  width(): number;
  width(width: number | string): void;
  height(): number;
  height(height: number | string): void;
  css(): string;
  css(className: string): void;
  style(): CSSStyleDeclaration;
  style(name: string): string;
  style(name: string, value: string | number): void;
  getStyleValue(name: string): number;
  getBoundingClientRect(): DOMRect;
  isXYWithinElement(x: number, y: number): boolean;
  parent(): Element | null;
  detach(): void;
  child(index: number): Element | null;
  elementCount(): number;
  appendElement(element: Node): void;
  removeElement(element: Node): boolean | undefined;
  html(html: string | number): void;
  text(text: string): void;
  clearContent(): void;
  deleteAll(): void;
  outerHTML(html: string): void;
  isEmpty(): boolean;
  innerHTML(): string;
  innerHTML(html: string): void;
  innerText(): string;
  innerText(text: string): void;
  addClass(className: string): void;
  addEvent(type: string, fn: EventListener, capture?: boolean, passive?: boolean): void;
  detachEvent(type: string, fn: EventListener, capture?: boolean): void;
  transform(value: string): void;
  animate(frames: Keyframe[], options?: KeyframeAnimationOptions): Animation;
  getContext(type: "2d", selector?: string): CanvasRenderingContext2D | null | undefined;
  getContext(type: string, selector?: string): RenderingContext | null | undefined;
  query(selector: string): Element | null;
  queryAll(selector: string): NodeListOf<Element>;
  findFirstByClass(name: string): Element | null;
  findFirstByTag(name: string): Element | null;
  getScrollTop(): number;
  getScrollLeft(): number;
  static createTemplate(html: string): $Dom<HTMLTemplateElement>;
  cloneTemplate(): $Dom;
  static createDocumentFragment(): DocumentFragment;
  static findNearestParentWithId(element: Element): string | undefined;
  static query(selector: string): Element | null;
  static querySelector(selector: string): Element | null;
  static findById(id: string): HTMLElement | null;
  static findFirstByClass(name: string, element?: Element): Element | null;
  static findFirstByTag(name: string, element?: Element): Element | null;
  static findByClass(name: string, element?: Element): HTMLCollectionOf<Element>;
  static findByTag(name: string, element?: Element): HTMLCollectionOf<Element>;
  static detach(element: Element): void;
  static hasFocus(model: TModel): boolean;
  static getWindowScrollTop(): number;
  static getWindowScrollLeft(): number;
  static getScreenWidth(): number;
  static getScreenHeight(): number;
  static ready(callback: () => void): void;
  static ajax(query: Record<string, unknown>): void;
}

export class DomInit {
  static mount(model: TModel, element: Element | string): void;
  static initPageDoms(dom: $Dom): void;
  static parseString(value: string): unknown;
  static snapshotDomState(element: Element): unknown;
  static restoreDomState(element: Element, state: unknown): void;
}

export interface CanvasCapture {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  pixelRatio: number;
}

export class HtmlToCanvas {
  static captureSource(element: Element, width: number, height: number,
    excludeGpuLayer?: () => Element | undefined): Promise<CanvasCapture>;
  static captureImage(image: HTMLImageElement, width: number, height: number): CanvasCapture;
  static getBackgroundImageUrl(value: string, allowLayers?: boolean): string | undefined;
  static getBackgroundPosition(position: string, containerSize: number, imageSize: number): number;
  static loadBackgroundImage(src: string): Promise<HTMLImageElement>;
  static drawElement(context: CanvasRenderingContext2D, element: Element, rect: DOMRect,
    excludeGpuLayer?: () => Element | undefined): Promise<void>;
}
