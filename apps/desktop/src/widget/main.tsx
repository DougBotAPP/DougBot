import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./widget.css";
import { WidgetSurface } from "./WidgetSurface";

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <WidgetSurface />
    </StrictMode>,
  );
}
