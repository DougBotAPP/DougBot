import { instanceQuery, keys } from "@dougbot/client/boot";
import { formatBytes } from "@dougbot/client/lib/files";
import { PHONE_STORES } from "@dougbot/client/lib/phone-stores";
import { appPairsWith, serverHost } from "@dougbot/client/lib/server";
import { Segmented } from "@dougbot/ui";
import { Button, DougMark, Icon, Logo } from "@dougbot/ui/boot";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { buildTarget, INSTALL_SYSTEMS, InstallSteps, type InstallSystem, macChecked } from "@/components/install/guide";
import { useDesktopHere } from "@/hooks/useDesktopHere";
import { useDocumentTitle } from "@/lib/desktop-env";

const LazyLanguageSelect = lazy(() =>
  import("@/components/LanguageSelect").then((m) => ({ default: m.LanguageSelect })),
);
const LazyDownloadSky = lazy(() => import("@/components/Sky").then((m) => ({ default: m.DownloadSky })));

function latestDownloadHref(file: { url: string; latestUrl?: string | null }, origin = "") {
  const url = file.latestUrl || file.url;
  return /^https?:\/\//.test(url) ? url : `${origin}${url}`;
}

function phoneOf(userAgent: string, touchPoints = 0): "ios" | "android" | null {
  if (/Android/i.test(userAgent)) return "android";
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "ios";
  return /Macintosh/i.test(userAgent) && touchPoints > 1 ? "ios" : null;
}

function AppleMark() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M16.4 12.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.4-.9a5 5 0 0 0-4.2 2.6c-1.8 3.1-.5 7.7 1.3 10.2.8 1.2 1.8 2.6 3.1 2.5 1.3 0 1.7-.8 3.2-.8s1.9.8 3.2.8c1.3 0 2.2-1.2 3-2.5a10 10 0 0 0 1.4-2.8c-.1 0-2.6-1-2.6-4.1ZM13.9 5c.7-.8 1.2-2 1-3.1-1 0-2.2.7-2.9 1.5-.6.7-1.2 1.9-1 3 1.1.1 2.2-.6 2.9-1.4Z" />
    </svg>
  );
}

function AndroidMark() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="#3DDC84" aria-hidden="true">
      <path d="M18.4395 5.5586c-.675 1.1664-1.352 2.3318-2.0274 3.498-.0366-.0155-.0742-.0286-.1113-.043-1.8249-.6957-3.484-.8-4.42-.787-1.8551.0185-3.3544.4643-4.2597.8203-.084-.1494-1.7526-3.021-2.0215-3.4864a1.1451 1.1451 0 0 0-.1406-.1914c-.3312-.364-.9054-.4859-1.379-.203-.475.282-.7136.9361-.3886 1.5019 1.9466 3.3696-.0966-.2158 1.9473 3.3593.0172.031-.4946.2642-1.3926 1.0177C2.8987 12.176.452 14.772 0 18.9902h24c-.119-1.1108-.3686-2.099-.7461-3.0683-.7438-1.9118-1.8435-3.2928-2.7402-4.1836a12.1048 12.1048 0 0 0-2.1309-1.6875c.6594-1.122 1.312-2.2559 1.9649-3.3848.2077-.3615.1886-.7956-.0079-1.1191a1.1001 1.1001 0 0 0-.8515-.5332c-.5225-.0536-.9392.3128-1.0488.5449zm-.0391 8.461c.3944.5926.324 1.3306-.1563 1.6503-.4799.3197-1.188.0985-1.582-.4941-.3944-.5927-.324-1.3307.1563-1.6504.4727-.315 1.1812-.1086 1.582.4941zM7.207 13.5273c.4803.3197.5506 1.0577.1563 1.6504-.394.5926-1.1038.8138-1.584.4941-.48-.3197-.5503-1.0577-.1563-1.6504.4008-.6021 1.1087-.8106 1.584-.4941z" />
    </svg>
  );
}

/**
 * `/download`, public on every server (ADR 0036 §10). On a phone or a tablet, the phone app (`PhoneDownload`), unless
 * the address asks for a computer's system. On a computer: the app's newest build for this computer's system, why the
 * system asks the first time while the app is in beta, and each step with its drawing. The system switch shows the
 * other systems' steps and download; Windows and Linux also come for ARM64 (a link switches), and a link under the
 * download gets the Android APK while the server offers one (`ANDROID_APK_URL`). `initial` and
 * `initialArm` come from `?system=` and `?arch=arm64`; otherwise the computer's own.
 */
export function DownloadPage({ initial, initialArm }: { initial?: InstallSystem; initialArm?: boolean }) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const here = useDesktopHere();
  const buildName = ({ target: tgt, arm: isArm }: { target: "darwin" | "windows" | "linux"; arm: boolean }) => {
    const sys = t(`machines.os.${tgt}`);
    return tgt === "darwin"
      ? `${sys} (${isArm ? "Apple Silicon" : "Intel"})`
      : isArm
        ? t("devices.armBuild", { system: sys })
        : sys;
  };
  const [picked, setPicked] = useState<InstallSystem | undefined>(initial);
  const [armPicked, setArmPicked] = useState<boolean | undefined>(initialArm);
  const hereSystem: InstallSystem = here?.target === "darwin" ? "mac" : (here?.target ?? "mac");
  const system = picked ?? hereSystem;
  const arm = armPicked ?? (system === hereSystem && here ? here.arch === "aarch64" : system === "mac");
  const target = buildTarget({ system, arm });
  const build = useQuery({
    queryKey: keys.desktopLatest(target.target, target.arch),
    queryFn: () => api.machines.desktopLatest(target.target, target.arch),
    retry: false,
    staleTime: 5 * 60_000,
    meta: { quiet: true },
  });
  const release = build.data ?? null;
  const name = buildName({ target: target.target, arm });
  const instance = useQuery(instanceQuery(api)).data;
  const androidApk = instance?.androidApk ?? null;
  const phone = typeof navigator === "undefined" ? null : phoneOf(navigator.userAgent, navigator.maxTouchPoints);
  const hero = useRef<HTMLElement>(null);
  useDocumentTitle(t("install.page.docTitle"));
  const origin = typeof window === "undefined" ? "" : window.location.origin;

  if (phone && !initial) return <PhoneDownload phone={phone} />;

  return (
    <div className="dlp">
      <Suspense fallback={null}>
        <LazyDownloadSky clear={() => [hero.current]} />
      </Suspense>
      <DownloadBar />
      <main className="dlp__main">
        <section className="dlp__hero" ref={hero}>
          <DougMark size={76} className="dlp__icon" />
          <div>
            <h1>
              {t("install.page.title")}
              <span className="dlp__beta">
                <Icon name="bolt" size={14} />
                {t("install.page.beta")}
              </span>
            </h1>
            <p>{t("install.page.text")}</p>
          </div>
          <div className="dlp__get">
            {release ? (
              <>
                <Button asChild size="lg" variant="primary">
                  <a href={latestDownloadHref(release, origin)} download>
                    <Icon name="download" />
                    {t("devices.downloadFor", { system: name })}
                  </a>
                </Button>
                <small>
                  {release.size
                    ? t("install.page.versionSize", {
                        version: release.version,
                        size: formatBytes(i18n.language, release.size),
                      })
                    : t("install.page.version", { version: release.version })}
                </small>
              </>
            ) : build.isPending ? (
              <Button size="lg" variant="primary" icon="download" loading disabled>
                {t("devices.downloadFor", { system: name })}
              </Button>
            ) : (
              <p className="dlp__get-note">
                {build.isError ? t("install.page.unavailable") : t("install.page.soon", { system: name })}
              </p>
            )}
            <button type="button" className="ac-link dlp__arch" onClick={() => setArmPicked(!arm)}>
              {arm ? t("install.page.useX64") : t("install.page.useArm")}
            </button>
            {androidApk && (
              <a className="ac-link dlp__arch" href={androidApk} download>
                {t("appsDownload.apkLink")}
              </a>
            )}
          </div>
        </section>

        <section className="dlp__why" aria-labelledby="dlp-why">
          <Icon name="shield" size={20} />
          <div>
            <h2 id="dlp-why">{t("install.page.whyTitle")}</h2>
            <p>{t(system === "mac" && macChecked(release) ? "install.page.whyTextChecked" : "install.page.whyText")}</p>
            <ul className="dlp__marks">
              <li>
                <Icon name="check" size={16} />
                {t("install.page.openSource")}
              </li>
              <li>
                <Icon name="check" size={16} />
                {t("install.page.onlyHere")}
              </li>
              <li>
                <Icon name="check" size={16} />
                {t("install.page.signedUpdates")}
              </li>
            </ul>
          </div>
        </section>

        <section aria-labelledby="dlp-steps">
          <div className="dlp__guide-head">
            <h2 id="dlp-steps">{t("install.page.installOn", { system: name })}</h2>
            <Segmented
              size="sm"
              label={t("install.page.system")}
              value={system}
              onValueChange={(s) => {
                setPicked(s);
                setArmPicked(undefined);
              }}
              options={INSTALL_SYSTEMS.map((s) => ({
                value: s,
                label: t(`machines.os.${buildTarget({ system: s, arm: false }).target}`),
              }))}
            />
          </div>
          <InstallSteps key={`${system}-${arm}`} build={{ system, arm }} release={release} />
        </section>
      </main>
    </div>
  );
}

function DownloadBar() {
  const { t } = useTranslation();
  return (
    <header className="dlp__bar">
      <Link to="/" aria-label={t("legal.home")}>
        <Logo size={24} />
      </Link>
      <span className="dlp__bar-end">
        <Suspense fallback={null}>
          <LazyLanguageSelect signedIn={false} align="end" />
        </Suspense>
        <Button asChild size="sm" variant="ghost">
          <Link to="/">{t("install.page.open")}</Link>
        </Button>
      </span>
    </header>
  );
}

/**
 * `/download` on a phone or a tablet: the app this device takes as the one button (Android: the APK this server offers;
 * iPhone: the App Store, else this server's TestFlight invitation), else why there is none, then what to type in it. The phone app opens https
 * servers only, and says so here in place of an address it would refuse.
 */
function PhoneDownload({ phone }: { phone: "ios" | "android" }) {
  const { t } = useTranslation();
  const instance = useQuery(instanceQuery(useApi())).data;
  const hero = useRef<HTMLElement>(null);
  useDocumentTitle(t("install.page.docTitle"));
  const address = instance?.url ?? (typeof window === "undefined" ? "" : window.location.origin);
  const testflight = instance?.testflight ?? null;
  const apk = instance?.androidApk ?? null;
  const offered = phone === "android" ? apk !== null : PHONE_STORES.appStore !== null || testflight !== null;
  return (
    <div className="dlp">
      <Suspense fallback={null}>
        <LazyDownloadSky clear={() => [hero.current]} />
      </Suspense>
      <DownloadBar />
      <main className="dlp__main">
        <section className="dlp__hero" ref={hero}>
          <DougMark size={76} className="dlp__icon" />
          <div>
            <h1>{t("install.page.phoneTitle")}</h1>
            <p>{t("install.page.phoneText")}</p>
          </div>
          <div className="dlp__get">
            {!instance ? (
              <Button size="lg" variant="primary" icon="download" loading disabled>
                {t("install.page.phoneTitle")}
              </Button>
            ) : phone === "android" && apk ? (
              <>
                <Button asChild size="lg" variant="primary">
                  <a href={apk} download>
                    <AndroidMark />
                    {t("appsDownload.apkLink")}
                  </a>
                </Button>
                <p className="dlp__get-note">{t("install.page.phoneApkHow")}</p>
              </>
            ) : phone === "ios" && PHONE_STORES.appStore ? (
              <Button asChild size="lg" variant="primary">
                <a href={PHONE_STORES.appStore} target="_blank" rel="noopener noreferrer">
                  <AppleMark />
                  {t("appsDownload.appStore")}
                </a>
              </Button>
            ) : phone === "ios" && testflight ? (
              <>
                <Button asChild size="lg" variant="primary">
                  <a href={testflight.url} target="_blank" rel="noopener noreferrer">
                    <AppleMark />
                    {t("appsDownload.openInvite")}
                  </a>
                </Button>
                <p className="dlp__get-note">{t("install.page.phoneTestflightHow", { code: testflight.code })}</p>
              </>
            ) : (
              <p className="dlp__get-note">
                {t(phone === "android" ? "install.page.phoneNoAndroid" : "install.page.phoneNoIos")}
              </p>
            )}
            {instance && offered && !instance.cloud && (
              <p className="dlp__get-note">
                {appPairsWith(address) ? (
                  <Trans
                    t={t}
                    i18nKey="install.page.phoneServer"
                    values={{ host: serverHost(address) }}
                    components={[<b key="host" />]}
                  />
                ) : (
                  t("install.page.phoneNeedsHttps")
                )}
              </p>
            )}
            <Button asChild variant="ghost">
              <Link to="/">{t("install.page.phoneBrowser")}</Link>
            </Button>
          </div>
        </section>
        <p className="dlp__get-note">{t("install.page.phoneComputer")}</p>
      </main>
    </div>
  );
}
