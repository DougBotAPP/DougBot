import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";

/** Per-element reference counts for boolean attributes so overlapping mounts never clear each other prematurely. */
const flagCounts = new WeakMap<Element, Map<string, number>>();
/** Per-element stack of valued attributes so restoring an earlier owner keeps its value intact. */
const attrStacks = new WeakMap<Element, Map<string, Array<{ owner: symbol; value: string }>>>();

function retainFlag(el: Element, attr: string) {
  let map = flagCounts.get(el);
  if (!map) {
    map = new Map();
    flagCounts.set(el, map);
  }
  const next = (map.get(attr) ?? 0) + 1;
  map.set(attr, next);
  if (next === 1) el.setAttribute(attr, "");
}

function releaseFlag(el: Element, attr: string) {
  const map = flagCounts.get(el);
  if (!map) return;
  const next = (map.get(attr) ?? 1) - 1;
  if (next <= 0) {
    map.delete(attr);
    el.removeAttribute(attr);
  } else {
    map.set(attr, next);
  }
}

function pushAttr(el: Element, attr: string, owner: symbol, value: string) {
  let map = attrStacks.get(el);
  if (!map) {
    map = new Map();
    attrStacks.set(el, map);
  }
  let stack = map.get(attr);
  if (!stack) {
    stack = [];
    map.set(attr, stack);
  }
  const idx = stack.findIndex((entry) => entry.owner === owner);
  if (idx >= 0) stack[idx] = { owner, value };
  else stack.push({ owner, value });
  el.setAttribute(attr, value);
}

function popAttr(el: Element, attr: string, owner: symbol) {
  const map = attrStacks.get(el);
  const stack = map?.get(attr);
  if (!map || !stack) return;
  const idx = stack.findIndex((entry) => entry.owner === owner);
  if (idx >= 0) stack.splice(idx, 1);
  const top = stack.at(-1);
  if (top) {
    el.setAttribute(attr, top.value);
  } else {
    map.delete(attr);
    el.removeAttribute(attr);
  }
}

function rootElement(target: "html" | "body"): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return target === "html" ? document.documentElement : document.body;
}

/** Synchronously maintains a ref-counted boolean `data-*` attribute on `<html>` or `<body>`. */
export function useDomFlag(target: "html" | "body", attr: string, active = true) {
  useLayoutEffect(() => {
    if (!active) return;
    const el = rootElement(target);
    if (!el) return;
    retainFlag(el, attr);
    return () => releaseFlag(el, attr);
  }, [target, attr, active]);
}

/** Synchronously maintains a valued `data-*` attribute on `<html>` or `<body>`. */
export function useDomAttr(target: "html" | "body", attr: string, value: string | null) {
  const owner = useRef(Symbol(attr));
  useLayoutEffect(() => {
    if (value === null) return;
    const el = rootElement(target);
    if (!el) return;
    const token = owner.current;
    pushAttr(el, attr, token, value);
    return () => popAttr(el, attr, token);
  }, [target, attr, value]);
}

/** Synchronously maintains a ref-counted boolean `data-*` attribute on the closest matching ancestor of `ref`. */
export function useAncestorFlag(ref: RefObject<Element | null>, selector: string, attr: string, active = true) {
  useLayoutEffect(() => {
    if (!active) return;
    const ancestor = ref.current?.closest(selector);
    if (!ancestor) return;
    retainFlag(ancestor, attr);
    return () => releaseFlag(ancestor, attr);
  }, [ref, selector, attr, active]);
}

/** Synchronously maintains a valued `data-*` attribute on the closest matching ancestor of `ref`. */
export function useAncestorAttr(ref: RefObject<Element | null>, selector: string, attr: string, value: string | null) {
  const owner = useRef(Symbol(attr));
  useLayoutEffect(() => {
    if (value === null) return;
    const ancestor = ref.current?.closest(selector);
    if (!ancestor) return;
    const token = owner.current;
    pushAttr(ancestor, attr, token, value);
    return () => popAttr(ancestor, attr, token);
  }, [ref, selector, attr, value]);
}

/**
 * Marks `.shell__main` (`data-page-split`) and every intermediate wrapper between `.page-split` and `.shell__main`
 * (`data-page-split-wrap`) so `over-pages.css` never needs ancestor `:has(.page-split)` selectors.
 */
export function usePageSplitRef<T extends HTMLElement = HTMLDivElement>(active = true) {
  const nodeRef = useRef<T | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const apply = useCallback((el: T | null, isActive: boolean) => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    if (!el || !isActive) return;
    const main = el.closest(".shell__main");
    if (!main) return;
    const wraps: Element[] = [];
    for (let p = el.parentElement; p && p !== main; p = p.parentElement) wraps.push(p);
    retainFlag(main, "data-page-split");
    for (const w of wraps) retainFlag(w, "data-page-split-wrap");
    cleanupRef.current = () => {
      releaseFlag(main, "data-page-split");
      for (const w of wraps) releaseFlag(w, "data-page-split-wrap");
    };
  }, []);

  useLayoutEffect(() => {
    apply(nodeRef.current, active);
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, [active, apply]);

  return useCallback(
    (el: T | null) => {
      nodeRef.current = el;
      apply(el, active);
    },
    [active, apply],
  );
}

/** Non-text input types that do not raise a phone's on-screen keyboard. */
const NON_TEXT_INPUT_TYPES = new Set(["checkbox", "radio", "range", "button", "submit"]);

/** Whether focusing `el` should hide the phone tab bar (matches `.ac-composer`, text fields and contenteditable). */
export function isTextFocusTarget(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") {
    const type = (el.getAttribute("type") ?? "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  if (el.getAttribute("contenteditable") === "true") return true;
  return Boolean(el.closest(".ac-composer"));
}
