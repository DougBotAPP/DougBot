import type { CentralFollowUpGroup } from "@dougbot/client/lib/doug-central-view";
import { initiativeStatus } from "@dougbot/client/lib/proactivity-view";
import { shownName } from "@dougbot/client/lib/shown-name";
import { DougTileLogo, FoldRow, GroupHeading, List } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { InitiativeActions } from "@/components/InitiativeActions";

export function FollowUps({ groups }: { groups: CentralFollowUpGroup[] }) {
  const { t } = useTranslation();
  return (
    <section className="dgc-tool" aria-label={t("proactivity.follow")}>
      <h2 className="dgc-tool__title">{t("proactivity.follow")}</h2>
      {groups.map(({ orgId, color, name, items }) => (
        <section key={orgId} aria-label={name}>
          <GroupHeading
            level={3}
            count={items.length}
            title={
              <span className="ac-iconline">
                <DougTileLogo color={color} size={16} />
                {name}
              </span>
            }
          />
          <List>
            {items.map((item) => (
              <FollowUpRow key={item.id} orgId={orgId} item={item} />
            ))}
          </List>
        </section>
      ))}
    </section>
  );
}

// The action menus and mutation subscription are only needed while a row is expanded.
function FollowUpRow({ orgId, item }: { orgId: string; item: CentralFollowUpGroup["items"][number] }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <FoldRow
      className="initiative-followup"
      open={open}
      onOpenChange={setOpen}
      title={shownName(item.agentName)}
      end={initiativeStatus(t, i18n.language, item)}
      body={item.text}
    >
      {open && <InitiativeActions orgId={orgId} item={item} />}
      {open && item.channelId && (
        <Link
          className="ac-link"
          to="/org/$orgId/dm/agent/$agentId"
          params={{ orgId, agentId: item.agentId }}
          search={item.messageId ? { m: item.messageId } : {}}
        >
          {t("dougCentral.triage.openPlace.conversation")}
        </Link>
      )}
    </FoldRow>
  );
}
