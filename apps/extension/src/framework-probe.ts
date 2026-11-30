/**
 * Read-only micro-probe injected into the page's MAIN world (`chrome.scripting.executeScript({ world: "MAIN" })`)
 * on a single click during visual annotation mode (docs/adr/doug-0087-browser-annotation-mode.md).
 *
 * Completely self-contained (zero outer closures or imports) so Chrome serializes `probeFrameworkAtPoint.toString()`
 * verbatim. Never mutates the page or reads sensitive input values; only inspects framework metadata attached to the
 * element at `(x, y)` (React Fiber, Vue component, Svelte meta, Web Component, `data-testid`).
 */
export interface FrameworkProbeResult {
  dataTestId?: string;
  framework?: {
    kind?: "react" | "vue" | "svelte" | "angular" | "solid" | "web-component" | "unknown";
    component?: string;
    ancestors?: string[];
    source?: { file: string; line?: number; col?: number };
  };
}

export function probeFrameworkAtPoint(x: number, y: number): FrameworkProbeResult | null {
  try {
    const deepElementAt = (px: number, py: number): Element | null => {
      let el: Element | null = document.elementFromPoint(px, py);
      let guard = 0;
      while (el && guard++ < 10) {
        const sr = (el as HTMLElement).shadowRoot;
        if (!sr) break;
        const inner = sr.elementFromPoint(px, py);
        if (!inner || inner === el) break;
        el = inner;
      }
      return el;
    };

    const el = deepElementAt(x, y);
    if (!el) return null;

    // Locate closest data-testid / data-test-id / data-cy up a few levels.
    let dataTestId: string | undefined;
    let cur: Element | null = el;
    for (let i = 0; i < 6 && cur; i++, cur = cur.parentElement) {
      const tid = cur.getAttribute("data-testid") || cur.getAttribute("data-test-id") || cur.getAttribute("data-cy");
      if (tid?.trim()) {
        dataTestId = tid.trim().slice(0, 200);
        break;
      }
    }

    const parseDebugStack = (stack: unknown): { file: string; line?: number; col?: number } | undefined => {
      if (typeof stack !== "string") return undefined;
      for (const rawLine of stack.split("\n")) {
        const line = rawLine.trim();
        if (!line || line.includes("react-dom") || line.includes("node_modules")) continue;
        const m = /\(?((?:https?:\/\/|file:\/\/|\/|webpack:\/\/\/|@fs\/)[^):\s]+):(\d+):(\d+)\)?/.exec(line);
        if (m?.[1]) {
          const ln = Number(m[2]);
          const col = Number(m[3]);
          return {
            file: m[1].slice(0, 400),
            ...(Number.isFinite(ln) ? { line: ln } : {}),
            ...(Number.isFinite(col) ? { col } : {}),
          };
        }
      }
      return undefined;
    };

    const reactFiberOf = (node: Element): Record<string, unknown> | null => {
      let n: Element | null = node;
      for (let depth = 0; depth < 6 && n; depth++, n = n.parentElement) {
        const keys = Object.keys(n);
        for (const k of keys) {
          if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
            const fiber = (n as unknown as Record<string, unknown>)[k];
            if (fiber && typeof fiber === "object") return fiber as Record<string, unknown>;
          }
        }
      }
      return null;
    };

    const reactNameOf = (fiber: Record<string, unknown>): string | null => {
      const type = fiber.type as Record<string, unknown> | ((...a: unknown[]) => unknown) | string | null | undefined;
      if (!type || typeof type === "string") return null;
      if (typeof type === "function") {
        const fn = type as unknown as { displayName?: unknown; name?: unknown };
        const n = typeof fn.displayName === "string" ? fn.displayName : typeof fn.name === "string" ? fn.name : "";
        return n && !n.startsWith("_") ? n.slice(0, 160) : null;
      }
      if (typeof type === "object") {
        const obj = type as Record<string, unknown>;
        if (typeof obj.displayName === "string" && obj.displayName) return obj.displayName.slice(0, 160);
        const inner = (obj.render ?? obj.type) as { displayName?: unknown; name?: unknown } | undefined;
        if (inner && (typeof inner === "function" || typeof inner === "object")) {
          const n =
            typeof inner.displayName === "string"
              ? inner.displayName
              : typeof inner.name === "string"
                ? inner.name
                : "";
          if (n && !n.startsWith("_")) return n.slice(0, 160);
        }
      }
      return null;
    };

    const fiber = reactFiberOf(el);
    if (fiber) {
      const names: string[] = [];
      let source: { file: string; line?: number; col?: number } | undefined;
      let f: Record<string, unknown> | null = fiber;
      let steps = 0;
      while (f && steps++ < 40) {
        if (!source) {
          const ds = f._debugSource as Record<string, unknown> | undefined;
          if (ds && typeof ds.fileName === "string" && ds.fileName) {
            source = {
              file: ds.fileName.slice(0, 400),
              ...(typeof ds.lineNumber === "number" ? { line: ds.lineNumber } : {}),
              ...(typeof ds.columnNumber === "number" ? { col: ds.columnNumber } : {}),
            };
          } else if (f._debugStack) {
            const stackStr =
              typeof f._debugStack === "string"
                ? f._debugStack
                : typeof (f._debugStack as { stack?: unknown }).stack === "string"
                  ? (f._debugStack as { stack: string }).stack
                  : undefined;
            source = parseDebugStack(stackStr);
          }
        }
        const name = reactNameOf(f);
        if (name && names[names.length - 1] !== name && names.length < 10) names.push(name);
        const ret: unknown = f.return;
        f = ret && typeof ret === "object" ? (ret as Record<string, unknown>) : null;
      }
      return {
        ...(dataTestId ? { dataTestId } : {}),
        framework: {
          kind: "react",
          ...(names[0] ? { component: names[0] } : {}),
          ...(names.length > 1 ? { ancestors: names.slice(1) } : {}),
          ...(source ? { source } : {}),
        },
      };
    }

    // Vue 3 (__vueParentComponent) or Vue 2 (__vue__)
    let vn: Element | null = el;
    for (let depth = 0; depth < 6 && vn; depth++, vn = vn.parentElement) {
      const rec = vn as unknown as Record<string, unknown>;
      const v3 = rec.__vueParentComponent as Record<string, unknown> | undefined;
      if (v3 && typeof v3 === "object") {
        const names: string[] = [];
        let source: { file: string } | undefined;
        let comp: Record<string, unknown> | null = v3;
        let steps = 0;
        while (comp && steps++ < 20) {
          const t = comp.type as Record<string, unknown> | undefined;
          const name =
            (typeof t?.name === "string" && t.name) || (typeof t?.__name === "string" && t.__name) || undefined;
          if (name && names[names.length - 1] !== name && names.length < 10) names.push(name.slice(0, 160));
          if (!source && typeof t?.__file === "string" && t.__file) source = { file: t.__file.slice(0, 400) };
          comp = comp.parent && typeof comp.parent === "object" ? (comp.parent as Record<string, unknown>) : null;
        }
        return {
          ...(dataTestId ? { dataTestId } : {}),
          framework: {
            kind: "vue",
            ...(names[0] ? { component: names[0] } : {}),
            ...(names.length > 1 ? { ancestors: names.slice(1) } : {}),
            ...(source ? { source } : {}),
          },
        };
      }
      const v2 = rec.__vue__ as Record<string, unknown> | undefined;
      if (v2 && typeof v2 === "object") {
        const opts = v2.$options as Record<string, unknown> | undefined;
        const name = typeof opts?.name === "string" ? opts.name.slice(0, 160) : undefined;
        const file = typeof opts?.__file === "string" ? opts.__file.slice(0, 400) : undefined;
        return {
          ...(dataTestId ? { dataTestId } : {}),
          framework: {
            kind: "vue",
            ...(name ? { component: name } : {}),
            ...(file ? { source: { file } } : {}),
          },
        };
      }
    }

    // Svelte (__svelte_meta.loc)
    let sn: Element | null = el;
    for (let depth = 0; depth < 6 && sn; depth++, sn = sn.parentElement) {
      const meta = (sn as unknown as Record<string, unknown>).__svelte_meta as Record<string, unknown> | undefined;
      if (meta && typeof meta === "object") {
        const loc = meta.loc as Record<string, unknown> | undefined;
        const file = typeof loc?.file === "string" ? loc.file.slice(0, 400) : undefined;
        const line = typeof loc?.line === "number" ? loc.line : undefined;
        const col = typeof loc?.char === "number" ? loc.char : undefined;
        const component = file
          ? file
              .split(/[\\/]/)
              .pop()
              ?.replace(/\.svelte$/i, "")
          : undefined;
        return {
          ...(dataTestId ? { dataTestId } : {}),
          framework: {
            kind: "svelte",
            ...(component ? { component: component.slice(0, 160) } : {}),
            ...(file
              ? { source: { file, ...(line !== undefined ? { line } : {}), ...(col !== undefined ? { col } : {}) } }
              : {}),
          },
        };
      }
    }

    // Custom Element / Web Component
    let wn: Element | null = el;
    for (let depth = 0; depth < 6 && wn; depth++, wn = wn.parentElement) {
      if (wn.localName.includes("-")) {
        return {
          ...(dataTestId ? { dataTestId } : {}),
          framework: { kind: "web-component", component: wn.localName.slice(0, 160) },
        };
      }
    }

    return dataTestId ? { dataTestId } : null;
  } catch {
    return null;
  }
}
