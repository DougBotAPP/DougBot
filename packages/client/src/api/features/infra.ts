import { createCalibrationApi } from "../../calibration/api";
import { createCliMcpsApi } from "../../cli-mcps/api";
import { CLOUD_SERVER } from "../../lib/server";
import type { HttpApi } from "../client";
import { createRequester, enc } from "../http";
import type { AccountPolicyInput, CliInstall, DesktopRelease, HostComputer, MachineAccess, PageTarget } from "../types";
import { type FeatureApiContract, type FeatureApiDeps, makeField, org } from "./shared";

const pageBody = (to: PageTarget) => (typeof to === "string" ? { url: to } : to);

export function createInfraFeatures({ request, nullOn, fetch: fetchImpl }: FeatureApiDeps) {
  const field = makeField(request);
  const cloud = createRequester({ baseUrl: CLOUD_SERVER, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  return {
    calibration: createCalibrationApi(request),
    cliMcps: createCliMcpsApi(request),
    browser: {
      settings: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/browser`),
      setDomains: (orgId, agentId, allowedDomains) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser`, {
          method: "PUT",
          json: { allowedDomains },
        }),
      agentHandoff: (orgId, agentId, screen = "browser", seat) =>
        field("handoff", `${org(orgId)}/agents/${enc(agentId)}/${screen}/handoff`, {
          query: seat ? { seat } : {},
        }),
      agentControl: (orgId, agentId, screen = "browser", seat) =>
        field("canControl", `${org(orgId)}/agents/${enc(agentId)}/${screen}/control`, {
          query: seat ? { seat } : {},
        }),
      handoff: (orgId, handoffId) => request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}`),
      takeControl: (orgId, handoffId) =>
        request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/control`, { json: {} }),
      done: (orgId, handoffId, note) =>
        request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/done`, {
          json: note ? { note } : {},
        }),
      failed: (orgId, handoffId, note) =>
        request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/failed`, {
          json: note ? { note } : {},
        }),
      cancel: (orgId, handoffId) => request(`${org(orgId)}/browser/handoffs/${enc(handoffId)}/cancel`, { json: {} }),
      takeover: (orgId, agentId, runId, screen = "browser", seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/${screen}/takeover`, {
          json: { ...(runId ? { runId } : {}), ...(seat ? { seat } : {}) },
        }),
      open: (orgId, agentId, to) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/open`, { json: pageBody(to) }),
      stop: (orgId, agentId, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/stop`, { json: {}, query: seat ? { seat } : {} }),
      restart: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/browser/restart`, { json: {} }),
      inspect: (orgId, agentId, point, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser/inspect`, {
          json: point,
          query: seat ? { seat } : {},
        }),
    },
    browserProfiles: {
      list: (orgId, machineId) =>
        field("profiles", `${org(orgId)}/browser-profiles`, {
          query: machineId ? { machineId } : {},
        }),
      create: (orgId, input) => request(`${org(orgId)}/browser-profiles`, { json: input }),
      update: (orgId, profileId, input) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}`, { method: "PATCH", json: input }),
      remove: (orgId, profileId) => request(`${org(orgId)}/browser-profiles/${enc(profileId)}`, { method: "DELETE" }),
      takeover: (orgId, profileId) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}/takeover`, { json: {} }),
      handback: (orgId, profileId) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}/handback`, { json: {} }),
      open: (orgId, profileId, to) =>
        request(`${org(orgId)}/browser-profiles/${enc(profileId)}/open`, { json: pageBody(to) }),
      setDefault: (orgId, agentId, profileId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser-profile`, { method: "PUT", json: { profileId } }),
      request: (orgId, agentId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/browser-profile/request`, { json: {} }),
    },
    desktop: {
      status: (orgId, agentId, seat, peek) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/desktop`, {
          query: { ...(seat ? { seat } : {}), ...(peek ? { peek: "1" } : {}) },
        }),
      picture: (orgId, agentId, seat) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/desktop/picture`, {
          query: seat ? { seat } : {},
        }),
      holds: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/holds`),
      stopHold: (orgId, agentId, holdId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/holds/${enc(holdId)}`, { method: "DELETE" }),
    },
    sandbox: {
      settings: (orgId) => request(`${org(orgId)}/sandbox-settings`),
      saveSettings: (orgId, input) => request(`${org(orgId)}/sandbox-settings`, { method: "PUT", json: input }),
      computer: (orgId, agentId) => request(`${org(orgId)}/agents/${enc(agentId)}/computer`),
      setTarget: (orgId, agentId, machineId) =>
        request(`${org(orgId)}/agents/${enc(agentId)}/computer/target`, {
          method: "PUT",
          json: { machineId },
        }),
      setTargets: (orgId, machineId, agentIds) =>
        request(`${org(orgId)}/agents/computer/target`, {
          method: "PUT",
          json: agentIds ? { machineId, agentIds } : { machineId },
        }),
    },
    devices: {
      list: (orgId) => request(`${org(orgId)}/devices`),
      updateComputer: (orgId, machineId, input) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}`, { method: "PATCH", json: input }),
      removeComputer: (orgId, machineId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}`, { method: "DELETE" }),
      updatePhone: (orgId, phoneId, input) =>
        request(`${org(orgId)}/devices/phones/${enc(phoneId)}`, { method: "PATCH", json: input }),
      forgetPhone: (orgId, phoneId) => request(`${org(orgId)}/devices/phones/${enc(phoneId)}`, { method: "DELETE" }),
      stopPhone: (orgId, phoneId) => request(`${org(orgId)}/devices/phones/${enc(phoneId)}/stop`, { json: {} }),
      createLink: (orgId, kind) => request(`${org(orgId)}/devices/connect-links`, { json: { kind } }),
      link: (orgId, linkId) => request(`${org(orgId)}/devices/connect-links/${enc(linkId)}`),
      approveRequest: (orgId, requestId, input) =>
        request(`${org(orgId)}/devices/requests/${enc(requestId)}/approve`, { json: input }),
      denyRequest: (orgId, requestId) => request(`${org(orgId)}/devices/requests/${enc(requestId)}/deny`, { json: {} }),
      decideAccess: (orgId, requestId, decision) =>
        request(`${org(orgId)}/devices/access-requests/${enc(requestId)}/decide`, { json: { decision } }),
      deviceWait: (orgId, runId, action) =>
        request(`${org(orgId)}/runs/${enc(runId)}/device-wait`, { json: { action } }),
      startWifiPairing: (orgId, machineId, input) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-pairings`, { json: input }),
      wifiPairing: (orgId, machineId, pairingId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-pairings/${enc(pairingId)}`),
      cancelWifiPairing: (orgId, machineId, pairingId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-pairings/${enc(pairingId)}`, {
          method: "DELETE",
        }),
      lookForPhones: (orgId, machineId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/phone-looks`, { json: {} }),
      wifiIphones: (orgId, machineId) => request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-iphones`),
      pickIphoneOverWifi: (orgId, machineId, serial) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/wifi-iphones/${enc(serial)}`, {
          method: "PUT",
          json: {},
        }),
      startXcodeFix: (orgId, machineId, kind) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-fix`, { json: { kind } }),
      xcodeFix: (orgId, machineId) => request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-fix`),
      cancelXcodeFix: (orgId, machineId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-fix`, { method: "DELETE" }),
      openXcode: (orgId, machineId) =>
        request(`${org(orgId)}/devices/computers/${enc(machineId)}/xcode-open`, { json: {} }),
    },
    machines: {
      list: (orgId) => field("machines", `${org(orgId)}/machines`),
      tabLinkStatus: (orgId) => request(`${org(orgId)}/tab-link`),
      rename: (orgId, machineId, name) =>
        request(`${org(orgId)}/machines/${enc(machineId)}`, {
          method: "PATCH",
          json: { name },
        }),
      remove: (orgId, machineId) => request(`${org(orgId)}/machines/${enc(machineId)}`, { method: "DELETE" }),
      host: (orgId) => nullOn(404, () => request<HostComputer>(`${org(orgId)}/machines/host`)),
      hostOn: (orgId) => request(`${org(orgId)}/machines/host`, { json: {} }),
      computerSetup: (orgId) => request(`${org(orgId)}/computer-setup`),
      device: (userCode) => request(`/api/app/machines/device/${enc(userCode)}`),
      confirmDevice: (orgId, userCode, input) =>
        request(`${org(orgId)}/machines/device/${enc(userCode)}/confirm`, { json: input }),
      denyDevice: (userCode) => request(`/api/app/machines/device/${enc(userCode)}/deny`, { json: {} }),
      reduceAccess: async (orgId, machineId, input) => {
        const out = await request<MachineAccess | { access: MachineAccess }>(
          `${org(orgId)}/machines/${enc(machineId)}/access/reduce`,
          { json: input },
        );
        // The new access, bare or wrapped.
        return "access" in out ? out.access : out;
      },
      allowTool: (orgId, machineId, tool) =>
        field("access", `${org(orgId)}/machines/${enc(machineId)}/access/allow`, {
          json: { tool },
        }),
      askTool: async (orgId, machineId, tool) => {
        await request<unknown>(`${org(orgId)}/machines/${enc(machineId)}/access/ask`, { json: { tool } });
      },
      checkClis: async (orgId, machineId) => {
        await request<unknown>(`${org(orgId)}/machines/${enc(machineId)}/clis/check`, { json: {} });
      },
      cliInstall: (orgId, machineId, tool, action) => {
        const path = `${org(orgId)}/machines/${enc(machineId)}/cli-install`;
        if (action === "start") return request<{ install: CliInstall | null }>(path, { json: { tool } });
        return request<{ install: CliInstall | null }>(`${path}?tool=${enc(tool)}`, {
          ...(action === "cancel" ? { method: "DELETE" } : {}),
        });
      },
      askCliInstall: async (orgId, machineId, tool) => {
        await request<unknown>(`${org(orgId)}/machines/${enc(machineId)}/cli-install/ask`, { json: { tool } });
      },
      setPause: (orgId, machineId, input) =>
        field("paused", `${org(orgId)}/machines/${enc(machineId)}/${input === "resume" ? "resume" : "pause"}`, {
          json: input === "resume" ? {} : input,
        }),
      // A self-hosted server has no builds of its own (no `DESKTOP_RELEASES_TOKEN`): the cloud server's, then (DougBot's own site; none yet is `null`).
      desktopLatest: async (target, arch) =>
        (await nullOn(404, () => request<DesktopRelease>("/api/desktop/latest", { query: { target, arch } }))) ??
        (await nullOn(404, () => cloud<DesktopRelease>("/api/desktop/latest", { query: { target, arch } }))),
      outages: (orgId) => request(`${org(orgId)}/machines/outages`),
      accountMachines: (orgId) => field("machines", "/api/app/account/machines", { query: { orgId } }),
      links: (orgId) => field("links", `${org(orgId)}/machine-links`),
      link: (orgId, machineId) => field("link", `${org(orgId)}/machine-links`, { json: { machineId } }),
      unlink: (orgId, machineId) => request(`${org(orgId)}/machine-links/${enc(machineId)}`, { method: "DELETE" }),
      queue: (orgId, machineId) => request(`${org(orgId)}/machines/${enc(machineId)}/queue`),
      moveAgents: (orgId, machineId, input) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/move-agents`, { json: input }),
      beginAccountLogin: (orgId, machineId, kind, options = {}) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/account-logins`, {
          json: {
            kind,
            ...(options.accountId ? { accountId: options.accountId } : {}),
            ...(options.email ? { email: options.email } : {}),
            ...(options.provider ? { provider: options.provider } : {}),
          },
        }),
      sendAccountCode: (orgId, machineId, loginId, box) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/account-logins/${enc(loginId)}/code`, {
          json: { box },
        }),
      accountLogin: (orgId, machineId, loginId) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/account-logins/${enc(loginId)}`),
      cancelAccountLogin: (orgId, machineId, loginId) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/account-logins/${enc(loginId)}`, {
          method: "DELETE",
        }),
      refreshAccountUsage: (orgId) => request(`${org(orgId)}/ai-accounts/refresh`, { json: {} }),
      aiAccounts: (orgId) => request(`${org(orgId)}/ai-accounts`),
      recheckAccount: (orgId, accountId) =>
        request(`${org(orgId)}/ai-accounts/${enc(accountId)}/recheck`, { json: {} }),
      takeBackPlan: (orgId, accountId, agentId) =>
        request(`${org(orgId)}/ai-accounts/${enc(accountId)}/take-back`, {
          json: agentId ? { agentId } : {},
        }),
      setAccountServes: (orgId, accountId, serves) =>
        request(`${org(orgId)}/ai-accounts/${enc(accountId)}/serves`, {
          method: "PUT",
          json: { serves },
        }),
      setStandInOrder: (orgId, accountIds, efforts, models) =>
        request(`${org(orgId)}/ai-accounts/stand-in-order`, {
          method: "PUT",
          json: { accountIds, ...(efforts ? { efforts } : {}), ...(models ? { models } : {}) },
        }),
      setAccountPolicy: (orgId, accountId, input: AccountPolicyInput) =>
        request(`${org(orgId)}/ai-accounts/${enc(accountId)}/policy`, { method: "PUT", json: input }),
      aiLimits: (orgId) => request(`${org(orgId)}/ai-limits`),
      chooseBackup: (orgId, accountId, backupId) =>
        request(`${org(orgId)}/ai-limits/${enc(accountId)}/backup`, {
          json: { backupId },
        }),
      renameAccount: (orgId, machineId, accountId, label) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/accounts/${enc(accountId)}`, {
          method: "PATCH",
          json: { label },
        }),
      removeAccount: (orgId, machineId, accountId) =>
        request(`${org(orgId)}/machines/${enc(machineId)}/accounts/${enc(accountId)}`, { method: "DELETE" }),
    },
    storage: {
      get: (orgId) => request(`${org(orgId)}/storage`),
      test: (orgId, input) => request(`${org(orgId)}/storage/test`, { json: input }),
      save: (orgId, input) => request(`${org(orgId)}/storage`, { method: "PUT", json: input }),
      migrate: (orgId) => request(`${org(orgId)}/storage/migrate`, { json: {} }),
      migration: (orgId) => request(`${org(orgId)}/storage/migration`),
    },
    fixedIp: {
      get: (orgId) => request(`${org(orgId)}/fixed-ip`),
      set: (orgId, on, monthlyCredits) =>
        request(`${org(orgId)}/fixed-ip`, on ? { method: "PUT", json: { monthlyCredits } } : { method: "DELETE" }),
    },
    houseAi: {
      get: (orgId) => request(`${org(orgId)}/house-ai`),
      set: (orgId, change) => request(`${org(orgId)}/house-ai`, { method: "PUT", json: change }),
    },
    dev: ((): NonNullable<HttpApi["dev"]> => {
      const one = (orgId: string, missionId: string) => `${org(orgId)}/dev/missions/${enc(missionId)}`;
      return {
        changes: (orgId, missionId) => request(`${one(orgId, missionId)}/changes`),
        diff: (orgId, missionId, file) => request(`${one(orgId, missionId)}/diff`, { query: { file } }),
        edit: (orgId, missionId, edit) => request(`${one(orgId, missionId)}/edit`, { json: edit }),
        discard: (orgId, missionId, files) => request(`${one(orgId, missionId)}/discard`, { json: { files } }),
        commit: (orgId, missionId, input) => request(`${one(orgId, missionId)}/commit`, { json: input }),
        projects: (orgId, { agentId, at }) => request(`${org(orgId)}/dev/projects`, { query: { agentId, at } }),
        land: (orgId, missionId) => request(`${one(orgId, missionId)}/land`, { json: {} }),
        pull: (orgId, missionId) => request(`${one(orgId, missionId)}/pull`),
        openPull: (orgId, missionId, input) => request(`${one(orgId, missionId)}/pull`, { json: input }),
        merge: (orgId, missionId, input) => request(`${one(orgId, missionId)}/pull/merge`, { json: input }),
        update: (orgId, missionId, input) => request(`${one(orgId, missionId)}/pull/update`, { json: input }),
        checkLog: (orgId, missionId, checkId) => request(`${one(orgId, missionId)}/checks/${enc(checkId)}/log`),
        rerun: (orgId, missionId, checkId) =>
          request(`${one(orgId, missionId)}/checks/${enc(checkId)}/rerun`, { json: {} }),
        fix: (orgId, missionId, checkId) =>
          request(`${one(orgId, missionId)}/checks/${enc(checkId)}/fix`, { json: {} }),
        issues: (orgId, { agentId, repo, q }) =>
          field("issues", `${org(orgId)}/dev/issues`, {
            query: { agentId, repo, q: q || undefined },
          }),
        computerTools: (orgId, agentId) => request(`${org(orgId)}/dev/computer-tools`, { query: { agentId } }),
        bridge: (orgId, missionId) => request(`${one(orgId, missionId)}/bridge`),
        connectOrca: (orgId, missionId) => request(`${one(orgId, missionId)}/bridge/orca/connect`, { json: {} }),
        activateOrca: (orgId, missionId) => request(`${one(orgId, missionId)}/bridge/orca/activate`, { json: {} }),
        startT3: (orgId, missionId, input) =>
          request(`${one(orgId, missionId)}/bridge/t3/start`, {
            json: input,
          }),
        startOrca: (orgId, missionId, input) =>
          request(`${one(orgId, missionId)}/bridge/orca/start`, {
            json: input,
          }),
        readSession: (orgId, missionId, tool, sessionId, limit) =>
          request(`${one(orgId, missionId)}/bridge/sessions/${enc(tool)}/${enc(sessionId)}`, {
            query: { limit: limit ? String(limit) : undefined },
          }),
        sendSession: (orgId, missionId, tool, sessionId, input) =>
          request(`${one(orgId, missionId)}/bridge/sessions/${enc(tool)}/${enc(sessionId)}/send`, {
            json: input,
          }),
        stopSession: (orgId, missionId, tool, sessionId) =>
          request(`${one(orgId, missionId)}/bridge/sessions/${enc(tool)}/${enc(sessionId)}/stop`, {
            json: {},
          }),
        postSessionSummary: (orgId, missionId, tool, sessionId, note) =>
          request(`${one(orgId, missionId)}/bridge/sessions/${enc(tool)}/${enc(sessionId)}/post`, {
            json: note ? { note } : {},
          }),
      };
    })(),
  } satisfies FeatureApiContract;
}
