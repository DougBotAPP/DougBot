/**
 * The spreadsheet editor of a live file (ADR 0196) and the read-only view of an uploaded workbook (ADR 0198), both on
 * the same canvas grid.
 */
import { createElement, lazy, Suspense } from "react";
import type { LiveEditorProps } from "../editor";

const LazySpreadsheet = lazy(() => import("./Spreadsheet").then((m) => ({ default: m.Spreadsheet })));

export function Spreadsheet(props: LiveEditorProps) {
  return createElement(Suspense, { fallback: null }, createElement(LazySpreadsheet, props));
}

export { WorkbookView, type WorkbookViewProps } from "./WorkbookView";
