import { type HTMLAttributes, memo, type ReactNode } from "react";

export interface DynamicIslandIdentityProps extends Omit<HTMLAttributes<HTMLDivElement>, "title" | "children"> {
  avatar?: ReactNode;
  title: ReactNode;
  status?: ReactNode;
  description?: ReactNode;
  trailing?: ReactNode;
}

/** Crisp obsidian identity header for expanded Dynamic Island panels (empty 35/38 px target slot or custom avatar + name/status + copy + badge). */
export const DynamicIslandIdentity = memo(function DynamicIslandIdentity({
  avatar,
  title,
  status,
  description,
  trailing,
  className,
  ...rest
}: DynamicIslandIdentityProps) {
  return (
    <div
      className={className ? `ui-item ui-dynamic-island-identity ${className}` : "ui-item ui-dynamic-island-identity"}
      {...rest}
    >
      <div className="ui-dynamic-island-identity-avatar" aria-hidden="true">
        {avatar}
      </div>
      <div className="ui-dynamic-island-identity-copy" data-island-motion-content>
        <div className="ui-dynamic-island-identity-title">
          <span className="ui-dynamic-island-identity-name">{title}</span>
          {status !== undefined && status !== null && status !== "" ? (
            <span className="ui-dynamic-island-identity-status">{status}</span>
          ) : null}
        </div>
        {description !== undefined && description !== null && description !== "" ? (
          <div className="ui-dynamic-island-identity-description">{description}</div>
        ) : null}
      </div>
      {trailing ? (
        <div className="ui-dynamic-island-identity-trailing" data-island-motion-content>
          {trailing}
        </div>
      ) : null}
    </div>
  );
});
