import type { SharedMarketplaceItem } from "@dougbot/client";
import { useImportSharedMarketplace, useMe, useSharedMarketplaceItem } from "@dougbot/client";
import { signInPath } from "@dougbot/client/lib/guards";
import { can } from "@dougbot/client/lib/permissions";
import { Button, Icon, PixelSpinner, Select } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AuthShell } from "@/components/AuthLayout";
import { useMarketplaceError, useMarketplaceWords } from "@/components/marketplace/words";
import "./shared-item.css";

/** Instructions longer than this open folded, "Ler mais" showing the rest. */
const FOLDED_CHARS = 600;

/** The folded start, cut at a word. */
const foldedText = (text: string) => {
  const cut = text.slice(0, FOLDED_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${(space > FOLDED_CHARS * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?-]+$/, "")}…`;
};

/**
 * A shared bot's or skill's page (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10): what the link
 * names, readable by anyone, and "Adicionar ao meu workspace" for whoever is signed in. Someone who isn't signs in or
 * creates an account and comes back here.
 */
export function SharedItemPage({ shareId }: { shareId: string }) {
  const w = useMarketplaceWords().share;
  const item = useSharedMarketplaceItem(shareId);
  return (
    <AuthShell>
      {item.isPending ? (
        <div className="share share--loading" aria-live="polite">
          <PixelSpinner aria-label={w.loading} />
        </div>
      ) : item.isError || !item.data ? (
        <div className="share">
          <h1 className="auth__title">{w.gone}</h1>
          <p className="auth__lead">{w.goneHint}</p>
        </div>
      ) : (
        <SharedItem item={item.data} />
      )}
    </AuthShell>
  );
}

function SharedItem({ item }: { item: SharedMarketplaceItem }) {
  const w = useMarketplaceWords().share;
  const [open, setOpen] = useState(false);
  const text = item.bot?.instructions ?? item.skill?.body ?? "";
  const folded = !open && text.length > FOLDED_CHARS;
  const facts = [
    item.authorName ? w.by(item.authorName) : null,
    item.bot && item.bot.skills.length > 0 ? w.skills(item.bot.skills.length) : null,
    item.bot && item.bot.knowledgeCount > 0 ? w.memories(item.bot.knowledgeCount) : null,
    item.installCount > 0 ? w.uses(item.installCount) : null,
  ].filter((f): f is string => Boolean(f));

  return (
    <article className="share">
      <p className="share__kind">{item.kind === "bot" ? w.kindBot : w.kindSkill}</p>
      <header className="share__head">
        {item.bot ? (
          <AgentAvatar
            agent={{
              name: item.name,
              handle: item.bot.handle,
              role: item.bot.role,
              appearance: item.bot.appearance ?? undefined,
            }}
            name={item.name}
            size="md"
          />
        ) : (
          <span className="share__tile" aria-hidden="true">
            <Icon name="bulb" />
          </span>
        )}
        <h1 className="auth__title share__name">{item.name}</h1>
      </header>
      {facts.length > 0 && <p className="share__facts">{facts.join(" · ")}</p>}
      {(item.summary || item.bot?.role) && <p className="share__summary">{item.summary || item.bot?.role}</p>}

      {text && (
        <section className="share__section">
          <h2 className="share__label">{item.bot ? w.instructions : w.content}</h2>
          <div className="share__text" data-folded={folded || undefined}>
            {folded ? foldedText(text) : text}
          </div>
          {text.length > FOLDED_CHARS && (
            <button type="button" className="share__more ac-link" onClick={() => setOpen((v) => !v)}>
              {open ? w.readLess : w.readMore}
            </button>
          )}
        </section>
      )}

      {item.bot && item.bot.skills.length > 0 && (
        <section className="share__section">
          <h2 className="share__label">{w.bundled}</h2>
          <ul className="share__skills">
            {item.bot.skills.map((s) => (
              <li key={s.slug}>
                <span className="share__skill-name">{s.name}</span>
                {s.description && <span className="share__skill-desc">{s.description}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <p className="share__trust">{w.trust}</p>
      <AddShared item={item} />
    </article>
  );
}

/** The way in: the person's workspaces where they may add it, or sign in first. */
function AddShared({ item }: { item: SharedMarketplaceItem }) {
  const w = useMarketplaceWords().share;
  const { i18n } = useTranslation();
  const say = useMarketplaceError();
  const navigate = useNavigate();
  const me = useMe();
  const add = useImportSharedMarketplace();
  const here = `/s/${item.shareId}`;
  // A bot needs who may create agents; a skill goes to anyone, as their own when they may not change the team's.
  const places = (me.data?.organizations ?? []).filter((o) => item.kind === "skill" || can(o, "create_agents"));
  const [orgId, setOrgId] = useState<string | undefined>(undefined);
  const chosen = places.find((o) => o.id === orgId) ?? places[0];
  const [error, setError] = useState<string | null>(null);

  if (me.isPending) return null;
  if (!me.data) {
    return (
      <div className="share__cta">
        <Button variant="primary" size="lg" block onClick={() => void navigate({ href: signInPath(here) })}>
          {w.signIn}
        </Button>
        <Button
          size="lg"
          block
          onClick={() => void navigate({ href: `/signup?${new URLSearchParams({ redirect: here })}` })}
        >
          {w.signUp}
        </Button>
      </div>
    );
  }
  if (!chosen) return <p className="share__note">{w.noWorkspace}</p>;

  const submit = () => {
    setError(null);
    add.mutate(
      { orgId: chosen.id, shareId: item.shareId, input: { locale: i18n.language } },
      {
        onSuccess: (done) =>
          void navigate({
            href:
              done.kind === "bot" && done.agentId
                ? `/org/${chosen.id}/dm/agent/${done.agentId}`
                : `/org/${chosen.id}/settings/skills`,
          }),
        onError: (e) => setError(say(e)),
      },
    );
  };

  return (
    <div className="share__cta">
      {places.length > 1 && (
        <Select
          aria-label={w.workspace}
          value={chosen.id}
          onValueChange={setOrgId}
          options={places.map((o) => ({ value: o.id, label: o.name }))}
        />
      )}
      <Button variant="primary" size="lg" block loading={add.isPending} onClick={submit}>
        {places.length > 1 ? w.add : w.addTo(chosen.name)}
      </Button>
      {error && (
        <p className="share__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
