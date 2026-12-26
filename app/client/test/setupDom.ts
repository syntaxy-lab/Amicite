import { Window } from "happy-dom";

let initialized = false;

export function ensureTestDom(): void {
  if (initialized) return;
  initialized = true;
  const win = new Window({ url: "http://localhost:20365/" });
  Object.defineProperty(globalThis, "navigator", {
    value: win.navigator,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: win.localStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: win.sessionStorage,
    configurable: true,
    writable: true,
  });
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    HTMLDivElement: win.HTMLDivElement,
    Element: win.Element,
    SVGElement: win.SVGElement,
    DocumentFragment: win.DocumentFragment,
    Node: win.Node,
    NodeFilter: win.NodeFilter,
    // Radix reads EventTarget.prototype members directly (aria-hidden fork);
    // it must be happy-dom's, not Node's native EventTarget, or calling them
    // on happy-dom elements throws ERR_INVALID_THIS.
    EventTarget: win.EventTarget,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    CustomEvent: win.CustomEvent,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  });
}

ensureTestDom();
