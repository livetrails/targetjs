import type { TModel } from "./tmodel.js";

export interface UserEventMap {
  onStart: MouseEvent | TouchEvent;
  onEnd: MouseEvent | TouchEvent;
  onKey: KeyboardEvent;
  onKeyDown: KeyboardEvent;
  onAnyKey: KeyboardEvent;
  onBlur: FocusEvent;
  onFocus: FocusEvent;
  onClick: MouseEvent;
  onAnyClick: MouseEvent;
  onHover: MouseEvent;
  onSwipe: MouseEvent | TouchEvent;
  onAnySwipe: MouseEvent | TouchEvent;
  onPinch: TouchEvent | WheelEvent;
  onEnter: MouseEvent;
  onLeave: MouseEvent;
  onScroll: WheelEvent | TouchEvent | MouseEvent;
  onScrollLeft: WheelEvent | TouchEvent | MouseEvent;
  onScrollTop: WheelEvent | TouchEvent | MouseEvent;
  onScrollLeftEnd: Event;
  onScrollTopEnd: Event;
  onContainerScroll: Event;
  onContainerScrollTopEnd: Event;
  onContainerScrollLeftEnd: Event;
  onPopState: PopStateEvent;
  onChange: Event;
  onInput: InputEvent;
  onSubmit: SubmitEvent;
}

export type UserEventTargetName = keyof UserEventMap;
export type InternalEventTargetName =
  | "onDomEvent" | "onDomReady" | "onVisible" | "onInvisible"
  | "onChildrenChange" | "onVisibleChildrenChange";
export type EventTargetName = UserEventTargetName | InternalEventTargetName | "onResize";
export type StandardEventTargetName = Exclude<EventTargetName, "onResize">;

export interface TargetEvents {
  cursor: { x: number; y: number };
  touchCount: number;
  cursorX(): number;
  cursorY(): number;
  deltaX(): number;
  deltaY(): number;
  swipeX(model?: TModel): number;
  swipeY(model?: TModel): number;
  pinchDelta(): number;
  getTouchCount(): number;
  getEventName(): string | undefined;
  getEventType(): string | undefined;
  getEventTModel(): TModel | undefined;
  getCurrentOriginalEvent(): Event | undefined;
  getOrientation(): string;
  getWindowScrollX(): number;
  getWindowScrollY(): number;
  getWindowEpoch(): number;
  getScrollLeftHandler(): TModel | undefined;
  getScrollTopHandler(): TModel | undefined;
  getClickHandler(): TModel | undefined;
  getPinchHandler(): TModel | undefined;
  isClickEvent(): boolean;
  isMoveEvent(): boolean;
  isResizeEvent(): boolean;
  isSwipeEvent(): boolean;
  isScrollEvent(): boolean;
  hasDelta(): boolean;
  isEndEvent(): boolean;
  isStartEvent(): boolean;
  isScrolling(): boolean;
  isContainerScrolling(): boolean;
  hasFocus(model: TModel): boolean;
  isCurrentSource(source: string): boolean;
}
