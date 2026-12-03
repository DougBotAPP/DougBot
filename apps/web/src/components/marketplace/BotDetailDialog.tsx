import type { MarketplaceBotView } from "@dougbot/client";
import { useImportMarketplaceBot } from "@dougbot/client";
import {
  Alert,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  FoldRow,
  GroupHeading,
  Icon,
  Input,
  List,
  TabPanel,
  Tabs,
} from "@dougbot/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { Markdown } from "@/lib/markdown";
import { useBotImported } from "./hooks";
import { DeleteListingButton, Facts, faceOf } from "./parts";
import { useMarketplaceError, useMarketplaceWords } from "./words";

type Tab = "instructions" | "knowledge" | "skills";

/** All a bot brings, before it comes: its instructions, knowledge and skills, and what to import of them. */
export function BotDetailDialog({
  bot,
  canImport,
  onClose,
}: {
  bot: MarketplaceBotView;
  canImport: boolean;
  onClose: () => void;
}) {
  const { i18n } = useTranslation();
  const { org } = useOrg();
  const w = useMarketplaceWords();
  const say = useMarketplaceError();
  const importBot = useImportMarketplaceBot(org.id);
  const imported = useBotImported();
  const id = useId();
  const [tab, setTab] = useState<Tab>("instructions");
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [includeSkills, setIncludeSkills] = useState(true);
  const [includeKnowledge, setIncludeKnowledge] = useState(true);
  const close = () => {
    if (!importBot.isPending) onClose();
  };
  const submit = () => {
    const typedHandle = handle.trim().replace(/^@/, "");
    importBot.mutate(
      {
        itemId: bot.id,
        input: {
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(typedHandle ? { handle: typedHandle } : {}),
          includeSkills,
          includeKnowledge,
          locale: i18n.language,
        },
      },
      {
        onSuccess: (result) => {
          imported(result);
          onClose();
        },
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && close()}
      title={bot.name}
      subtitle={`@${bot.handle}`}
      leading={<AgentAvatar agent={faceOf(bot)} size="md" name={bot.name} />}
      closeLabel={w.close}
      width={680}
      unsaved={Boolean(name.trim() || handle.trim())}
    >
      <DialogBody className="mp-detail">
        <Facts item={bot} />
        <Tabs<Tab>
          value={tab}
          onValueChange={setTab}
          label={w.bot.sections}
          items={[
            { value: "instructions", label: w.bot.instructions },
            { value: "knowledge", label: w.bot.knowledge, count: bot.knowledge.length },
            { value: "skills", label: w.bot.skills, count: bot.skills.length },
          ]}
        >
          <TabPanel value="instructions">
            {bot.instructions.trim() ? (
              <Markdown source={bot.instructions} />
            ) : (
              <p className="mp-card__meta">{w.bot.noInstructions}</p>
            )}
          </TabPanel>
          <TabPanel value="knowledge">
            {bot.knowledge.length === 0 && <p className="mp-card__meta">{w.bot.noKnowledge}</p>}
            {bot.knowledge.map((item, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a listing's items never move, and two may share a title
              <div key={i} className="mp-know">
                <span className="mp-chips">
                  <Chip>{w.bot.kind[item.kind]}</Chip>
                  {item.pinned && <Chip icon="pin">{w.bot.pinned}</Chip>}
                </span>
                {item.title && <b className="mp-card__name">{item.title}</b>}
                <Markdown source={item.content} />
              </div>
            ))}
          </TabPanel>
          <TabPanel value="skills">
            {bot.skills.length === 0 && <p className="mp-card__meta">{w.bot.noSkills}</p>}
            {bot.skills.length > 0 && (
              <List aria-label={w.bot.skills}>
                {bot.skills.map((skill) => (
                  <FoldRow key={skill.slug} title={<b>{skill.name}</b>} face={<Icon name="bulb" size={16} />}>
                    <p className="mp-card__meta">{[skill.slug, skill.description].filter(Boolean).join(" · ")}</p>
                    <Markdown source={skill.body} />
                  </FoldRow>
                ))}
              </List>
            )}
          </TabPanel>
        </Tabs>
        {canImport ? (
          <section className="mp-custom" aria-labelledby={`${id}-custom`}>
            <GroupHeading id={`${id}-custom`} title={w.bot.customize} level={3} />
            <div className="mp-custom__fields">
              <Field label={w.bot.name}>
                <Input value={name} maxLength={120} placeholder={bot.name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label={w.bot.handle}>
                <Input
                  value={handle}
                  maxLength={40}
                  placeholder={bot.handle}
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) => setHandle(e.target.value)}
                />
              </Field>
            </div>
            <span className="mp-check">
              <Checkbox id={`${id}-skills`} checked={includeSkills} onCheckedChange={setIncludeSkills} />
              <label htmlFor={`${id}-skills`}>{w.bot.includeSkills}</label>
            </span>
            <span className="mp-check">
              <Checkbox id={`${id}-knowledge`} checked={includeKnowledge} onCheckedChange={setIncludeKnowledge} />
              <label htmlFor={`${id}-knowledge`}>{w.bot.includeKnowledge}</label>
            </span>
          </section>
        ) : (
          <Alert tone="neutral" icon="info">
            {w.noImport}
          </Alert>
        )}
        {importBot.isError && <Alert>{say(importBot.error)}</Alert>}
      </DialogBody>
      <DialogFooter bar note={bot.canDelete ? <DeleteListingButton item={bot} onDeleted={onClose} /> : undefined}>
        <Button disabled={importBot.isPending} onClick={close}>
          {w.close}
        </Button>
        <Button variant="primary" loading={importBot.isPending} disabled={!canImport} onClick={submit}>
          {bot.installed ? w.importAnother : w.importFull}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
