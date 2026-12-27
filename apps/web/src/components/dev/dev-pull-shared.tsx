import { Icon, type IconName, Skeleton } from "@dougbot/ui";
import type { ReactNode } from "react";

export const Said = ({ icon, action, children }: { icon: IconName; action?: ReactNode; children: ReactNode }) => (
  <div className="dev-said ac-iconline">
    <Icon name={icon} size={20} />
    <p>{children}</p>
    {action}
  </div>
);

export const Ghosts = () => (
  <div className="dev-wait" aria-hidden="true">
    {[80, 60, 70].map((w) => (
      <Skeleton key={w} width={`${w}%`} height={14} />
    ))}
  </div>
);
