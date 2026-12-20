import { Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useOrg } from "../org-context";
import { useCookingEntry } from "./useCookingEntry";
import "./entry.css";

export function CookingMark({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className="cook-mark"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 2C13 6 8 7 9 11L6 8C4 10 3 12 3 14A9 8 0 0 0 21 14C21 9 17 5 12 2Z M10 13L8 15L10 17 M14 13L16 15L14 17" />
    </svg>
  );
}

export function CookingEntry({ compact = false }: { compact?: boolean }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  if (!useCookingEntry().visible) return null;
  const title = t("missions.cooking.title");
  return (
    <Link
      to="/org/$orgId/cooking"
      params={{ orgId: org.id }}
      className="cook-entry"
      aria-label={title}
      title={compact ? title : undefined}
      data-compact={compact || undefined}
    >
      <span className="cook-entry__mark">
        <CookingMark size={compact ? 20 : 24} />
      </span>
      {!compact && (
        <>
          <span className="cook-entry__label">
            <strong>{title}</strong>
            <small>{i18n.language.startsWith("pt") ? "Central de desenvolvimento" : "Development workspace"}</small>
          </span>
          <Icon name="chevronRight" size={16} />
        </>
      )}
    </Link>
  );
}
