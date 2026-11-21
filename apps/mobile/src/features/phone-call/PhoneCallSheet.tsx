import { useApi, usePhoneLine, useSavePhoneLine } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyboardAvoidingView, Platform, Text as RNText, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DB_FONTES } from "@/brand/tokens";
import { routeMissing } from "@/lib/pending-api";
import { readValue, STORED, writeValue } from "@/lib/storage";
import { useOrg } from "@/providers/org";
import { Button, haptics, useTheme, useToast } from "@/ui";
import { DougLogo } from "@/ui/DougLogo";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk, glassLook } from "@/ui/glass-look";
import { goBack, router } from "@/ui/navigation";
import { PressScale } from "@/ui/PressScale";
import { chatHref } from "../links/logic";
import { useDirectory } from "../shared/hooks";
import { askAsMessage, askPhoneCall, myPhone, type PhoneCallAsk, phoneNumberOf, saveMyPhone } from "./api";

type Mode = "me" | "someone";

/**
 * Asking Doug for a phone call (the owner's addition to the redesign; docs/adr/doug-0035-phone-calls.md): "Me ligue"
 * (the person's own number, asked once and kept) or "Ligar para alguém" (a number, a name, what it is for). Only the
 * workspace's owners and administrators ask (the engine's rule, said here before they type). With no phone line, a
 * one-tap setup for the owner who can connect theirs, and a lay line for everyone else. The request goes to the
 * server's call route; a server without it gets the same request as a message to Doug, who places the call with his
 * own `phone_call` tool after the person's approval.
 */
export function PhoneCallSheet() {
  const { t, i18n } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const safe = useSafeAreaInsets();
  const toast = useToast();
  const api = useApi();
  const { org, orgId } = useOrg();
  const dir = useDirectory();
  const params = useLocalSearchParams<{ mode?: string; channelId?: string; agentId?: string }>();
  const [mode, setMode] = useState<Mode>(params.mode === "someone" ? "someone" : "me");
  const line = usePhoneLine(orgId);
  const allowed = can(org, "administrator");
  const [mine, setMine] = useState("");
  const [number, setNumber] = useState("");
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // The person's own number: the server's, else the one this phone kept.
  useEffect(() => {
    let alive = true;
    myPhone(orgId)
      .then((r) => r.number)
      .catch(() => null)
      .then(async (n) => n ?? (await readValue(STORED.myPhone)))
      .then((n) => {
        if (alive && n) setMine(n);
      });
    return () => {
      alive = false;
    };
  }, [orgId]);

  const doug = rightHandOf(dir.agents);
  const lineOff = line.data?.state === "off";

  /** The fallback: the same request to Doug, in the conversation it was asked from when that is his, else his DM. */
  const askDoug = async (ask: PhoneCallAsk, me: string | null) => {
    const body = askAsMessage(ask, me, i18n.language?.startsWith("pt") ? "pt" : "en");
    const here = params.channelId && params.agentId && doug && params.agentId === doug.id ? params.channelId : null;
    const channelId = here ?? (doug ? (await api.dms.open(orgId, { agentId: doug.id })).channelId : null);
    if (!channelId) throw new Error("no doug");
    await api.chat.post(orgId, channelId, { body, clientId: `call-${Date.now()}` });
    return channelId;
  };

  const submit = async () => {
    setProblem(null);
    let ask: PhoneCallAsk;
    let me: string | null = null;
    if (mode === "me") {
      me = phoneNumberOf(mine);
      if (!me) return setProblem(t("mobile.vidro.phone.badNumber"));
      ask = { to: { kind: "me" }, purpose: purpose.trim() };
    } else {
      const to = phoneNumberOf(number);
      if (!to) return setProblem(t("mobile.vidro.phone.badNumber"));
      if (!purpose.trim()) return setProblem(t("mobile.vidro.phone.needPurpose"));
      ask = {
        to: { kind: "number", number: to, ...(name.trim() ? { name: name.trim() } : {}) },
        purpose: purpose.trim(),
      };
    }
    if (params.channelId) ask.channelId = params.channelId;
    if (params.agentId) ask.agentId = params.agentId;
    setBusy(true);
    try {
      if (me) {
        void writeValue(STORED.myPhone, me);
        await saveMyPhone(orgId, me).catch(() => null);
      }
      try {
        await askPhoneCall(orgId, ask);
        haptics.success();
        toast({ title: t("mobile.vidro.phone.asked"), icon: "check" });
        goBack();
      } catch (e) {
        if (!routeMissing(e)) throw e;
        const channelId = await askDoug(ask, me);
        haptics.success();
        toast({ title: t("mobile.vidro.phone.sentToDoug"), icon: "check" });
        goBack();
        if (channelId !== params.channelId) setTimeout(() => router.push(chatHref(channelId)), 0);
      }
    } catch {
      setProblem(t("mobile.vidro.phone.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.fill}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.sheet, { paddingBottom: Math.max(safe.bottom, 16) + 16 }]}
      >
        <View style={styles.head}>
          <DougLogo size={40} />
          <View style={styles.headWords}>
            <RNText style={[styles.title, { color: ink.ink }]}>{t("mobile.vidro.phone.title")}</RNText>
            <RNText style={[styles.lead, { color: ink.ink3 }]}>{t("mobile.vidro.phone.lead")}</RNText>
          </View>
        </View>
        {!allowed ? (
          <Notice text={t("mobile.vidro.phone.notAllowed")} />
        ) : lineOff ? (
          line.data?.editable ? (
            <LineSetup />
          ) : (
            <Notice text={`${t("mobile.vidro.phone.noLine")} ${t("mobile.vidro.phone.noLineAsk")}`} />
          )
        ) : (
          <>
            <Segment mode={mode} onChange={setMode} />
            {mode === "me" ? (
              <Field
                label={t("mobile.vidro.phone.myNumber")}
                hint={t("mobile.vidro.phone.myNumberHint")}
                value={mine}
                onChange={setMine}
                phone
              />
            ) : (
              <>
                <Field label={t("mobile.vidro.phone.number")} value={number} onChange={setNumber} phone />
                <Field label={t("mobile.vidro.phone.name")} value={name} onChange={setName} />
              </>
            )}
            <Field
              label={mode === "me" ? t("mobile.vidro.phone.purposeMe") : t("mobile.vidro.phone.purpose")}
              value={purpose}
              onChange={setPurpose}
              multiline
            />
            {problem ? (
              <RNText style={[styles.problem, { color: scheme === "dark" ? "#FF8A8A" : "#C42B30" }]}>{problem}</RNText>
            ) : null}
            <Button
              variant="primary"
              label={t("mobile.vidro.phone.ask")}
              onPress={() => void submit()}
              loading={busy}
              wide
            />
          </>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Notice({ text }: { text: string }) {
  const { scheme } = useTheme();
  return (
    <GlassCard radius={18} style={styles.notice}>
      <RNText style={[styles.noticeText, { color: glassInk(scheme).ink2 }]}>{text}</RNText>
    </GlassCard>
  );
}

/** "Me ligue" | "Ligar para alguém": the mockup's segmented glass (`.seg`), the chosen side in clear glass. */
function Segment({ mode, onChange }: { mode: Mode; onChange: (m: Mode) => void }) {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const clear = glassLook(scheme, "clear");
  return (
    <GlassCard radius={14} style={styles.seg}>
      {(["me", "someone"] as const).map((m) => (
        <PressScale
          key={m}
          onPress={() => {
            haptics.selection();
            onChange(m);
          }}
          accessibilityRole="tab"
          accessibilityState={{ selected: mode === m }}
          style={styles.segCell}
        >
          <View
            style={[
              styles.segFace,
              mode === m
                ? {
                    ...clear.rim,
                    borderWidth: clear.rimWidth,
                    backgroundColor: scheme === "dark" ? "rgba(255, 255, 255, 0.12)" : "rgba(255, 255, 255, 0.85)",
                  }
                : null,
            ]}
          >
            <RNText style={[styles.segWords, { color: mode === m ? ink.ink : ink.ink2 }]}>
              {m === "me" ? t("mobile.vidro.phone.me") : t("mobile.vidro.phone.someone")}
            </RNText>
          </View>
        </PressScale>
      ))}
    </GlassCard>
  );
}

function Field({
  label,
  hint,
  value,
  onChange,
  phone = false,
  multiline = false,
  secret = false,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (v: string) => void;
  phone?: boolean;
  multiline?: boolean;
  secret?: boolean;
}) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  return (
    <View style={styles.field}>
      <GlassCard radius={16} style={styles.fieldBox}>
        <RNText style={[styles.fieldLabel, { color: ink.ink3 }]}>{label.toUpperCase()}</RNText>
        <TextInput
          value={value}
          onChangeText={onChange}
          accessibilityLabel={label}
          keyboardType={phone ? "phone-pad" : "default"}
          autoComplete={phone ? "tel" : "off"}
          secureTextEntry={secret}
          autoCapitalize={phone || secret ? "none" : "sentences"}
          multiline={multiline}
          placeholderTextColor={ink.ink3}
          selectionColor={scheme === "dark" ? "#C5FF52" : "#3F8500"}
          style={[styles.input, multiline ? styles.inputTall : null, { color: ink.ink }]}
        />
      </GlassCard>
      {hint ? <RNText style={[styles.hint, { color: ink.ink3 }]}>{hint}</RNText> : null}
    </View>
  );
}

/** The one-tap setup an owner gets when there is no line: their line's address and key, connected here. */
function LineSetup() {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const { orgId } = useOrg();
  const save = useSavePhoneLine(orgId);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  return (
    <GlassCard radius={22} lit style={styles.setup}>
      <RNText style={[styles.setupTitle, { color: ink.ink }]}>{t("mobile.vidro.phone.setupTitle")}</RNText>
      <RNText style={[styles.lead, { color: ink.ink2 }]}>{t("mobile.vidro.phone.setupText")}</RNText>
      <Field label={t("mobile.vidro.phone.lineUrl")} value={url} onChange={setUrl} />
      <Field label={t("mobile.vidro.phone.lineToken")} value={token} onChange={setToken} secret />
      {save.isError ? (
        <RNText style={[styles.problem, { color: scheme === "dark" ? "#FF8A8A" : "#C42B30" }]}>
          {t("mobile.vidro.phone.connectFailed")}
        </RNText>
      ) : null}
      <Button
        variant="primary"
        label={t("mobile.vidro.phone.connect")}
        onPress={() => save.mutate({ url: url.trim(), token: token.trim() })}
        loading={save.isPending}
        disabled={!url.trim() || !token.trim()}
        wide
      />
    </GlassCard>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  sheet: { paddingHorizontal: 18, paddingTop: 24, gap: 14 },
  head: { flexDirection: "row", alignItems: "center", gap: 12 },
  headWords: { flex: 1, minWidth: 0 },
  title: { fontFamily: DB_FONTES.titulo800, fontSize: 19, lineHeight: 24, letterSpacing: -0.4 },
  lead: { fontFamily: DB_FONTES.texto400, fontSize: 13, lineHeight: 18 },
  notice: { padding: 16 },
  noticeText: { fontFamily: DB_FONTES.texto400, fontSize: 14, lineHeight: 20 },
  seg: { flexDirection: "row", padding: 4 },
  segCell: { flex: 1 },
  segFace: { borderRadius: 10, paddingVertical: 8, alignItems: "center" },
  segWords: { fontFamily: DB_FONTES.texto600, fontSize: 13 },
  field: { gap: 4 },
  fieldBox: { paddingHorizontal: 12, paddingTop: 9, paddingBottom: 6 },
  fieldLabel: { fontFamily: DB_FONTES.texto500, fontSize: 10.5, letterSpacing: 0.6 },
  input: { fontFamily: DB_FONTES.texto500, fontSize: 15, paddingVertical: 4, minHeight: 28 },
  inputTall: { minHeight: 64, textAlignVertical: "top" },
  hint: { fontFamily: DB_FONTES.texto400, fontSize: 12, paddingHorizontal: 4 },
  problem: { fontFamily: DB_FONTES.texto500, fontSize: 13, lineHeight: 18 },
  setup: { padding: 16, gap: 12 },
  setupTitle: { fontFamily: DB_FONTES.titulo800, fontSize: 16 },
});
