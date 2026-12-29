import { type Message, useAddChannelMember, useChannels } from "@dougbot/client";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { can } from "@dougbot/client/lib/permissions";
import { type ReachEntry, reachKey, reachOf, reachOpens } from "@dougbot/client/lib/reach";
import { calmChat } from "@dougbot/client/lib/simple-mode";
import { Icon } from "@dougbot/ui";
import { Trans, useTranslation } from "react-i18next";
import { ConsultPairRow, useConsultById } from "@/components/ConsultGroup";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import "./agent-actions.css";

/**
 * Under an agent's message, every agent it @named that its mention didn't wake (`meta.reach`), so nothing is silent:
 * one outside the conversation got it by direct message (the two agents' pair row, opening their conversation; who
 * manages channels may add it), or wasn't forwarded from a private one, and one it couldn't call is said. The team actions' rows (agent-actions.css).
 */
export function ReachLines({ message }: { message: Message }) {
  if (message.author.type !== "agent") return null;
  const raw = reachOf(message.meta);
  if (raw.length === 0) return null;
  return <ReachLinesBody message={message} raw={raw} />;
}

function ReachLinesBody({ message, raw }: { message: Message; raw: readonly ReachEntry[] }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const channel = useChannels(org.id).data?.find((c) => c.id === message.channelId);
  // Calm chat (docs/adr/doug-0046-conversation-without-technique.md, addendum 2026-12-04): an agent handed work to
  // another by direct message is their own business; what needs a person (who can't be called, and why) stays.
  const calm = calmChat(org);
  const list = raw.filter((e) => !(calm && reachOpens(e) && e.consultationId));
  if (list.length === 0) return null;
  // A DM isn't in the channel list: "in this conversation", and nobody can be added to it.
  const place = channel ? t("reach.inChannel", { name: channel.name }) : t("reach.inHere");
  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group inside a message, not a fieldset
    <div className="ag-rcs ag-rcs--stack" role="group" aria-label={t("reach.group")}>
      {list.map((e) => (
        <ReachRow
          key={e.agentId}
          entry={e}
          authorId={message.author.id ?? ""}
          channelId={message.channelId}
          place={place}
          addable={!!channel}
        />
      ))}
    </div>
  );
}

function ReachRow({
  entry: e,
  authorId,
  channelId,
  place,
  addable,
}: {
  entry: ReachEntry;
  /** The agent whose message @named it. */
  authorId: string;
  channelId: string;
  place: string;
  addable: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const toast = useToast();
  const add = useAddChannelMember(org.id);
  const agent = dir.agentById.get(e.agentId);
  const g = agentGrammar(agent?.name ?? `@${e.handle}`);
  const values = { ...g, place };
  const handed = Boolean(e.consultationId);
  const talk = useConsultById(channelId, reachOpens(e) ? e.consultationId : undefined);
  const detail = [
    !handed && e.outside ? t("reach.outside", { place }) : null,
    e.routine ? t("reach.routine", { name: e.routine.name }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const addButton = ((handed && e.reason === "not_in_channel") || e.private) &&
    addable &&
    can(org, "manage_channels") && (
      <button
        type="button"
        className="ag-rc__btn"
        disabled={add.isPending || add.isSuccess}
        onClick={() =>
          add.mutate(
            { channelId, member: { agentId: e.agentId } },
            { onSuccess: () => toast.show(t("reach.added", { name: g.name })) },
          )
        }
      >
        {t("reach.add")}
      </button>
    );
  // Handed to it by direct message: the two agents talking, as the pair row that opens their conversation.
  if (talk)
    return (
      <div className="ag-rc--talk">
        <ConsultPairRow askerId={authorId} items={[talk]} />
        {addButton}
      </div>
    );
  return (
    <div className="ag-rc">
      <span className="ag-rc__ic" aria-hidden="true">
        <Icon name={handed ? "agent" : "info"} size={16} />
      </span>
      <span className="ac-actline">
        <span className="ag-rc__tx">
          <span className="ag-rc__sentence">
            <Trans t={t} i18nKey={reachKey(e) as "reach.handed"} values={values} components={{ b: <b /> }} />
          </span>
          {detail && <span className="ag-rc__by">{detail}</span>}
        </span>
        {addButton && <span className="ac-acts">{addButton}</span>}
      </span>
    </div>
  );
}
