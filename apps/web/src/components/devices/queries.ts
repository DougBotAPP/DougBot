import type { ComputerDeviceInput, DeviceAudience, PhoneDeviceInput } from "@dougbot/client";
import { keys, useApi, useDeviceChange, useWifiPairState } from "@dougbot/client";
import { LINK_POLL_MS, linkPhase, linkPolls } from "@dougbot/client/lib/devices";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

export { useDevices } from "@dougbot/client";

export const useUpdateComputer = (orgId: string) =>
  useDeviceChange(orgId, (d, { id, ...input }: ComputerDeviceInput & { id: string }) =>
    d.updateComputer(orgId, id, input),
  );
export const useUpdatePhone = (orgId: string) =>
  useDeviceChange(orgId, (d, { id, ...input }: PhoneDeviceInput & { id: string }) => d.updatePhone(orgId, id, input));
export const useRemoveComputer = (orgId: string) =>
  useDeviceChange(orgId, (d, id: string) => d.removeComputer(orgId, id));
export const useForgetPhone = (orgId: string) => useDeviceChange(orgId, (d, id: string) => d.forgetPhone(orgId, id));
export const useStopPhone = (orgId: string) => useDeviceChange(orgId, (d, id: string) => d.stopPhone(orgId, id));
export const useApproveRequest = (orgId: string) =>
  useDeviceChange(orgId, (d, { id, ...input }: { id: string; name?: string; audience?: DeviceAudience }) =>
    d.approveRequest(orgId, id, input),
  );
export const useDenyRequest = (orgId: string) => useDeviceChange(orgId, (d, id: string) => d.denyRequest(orgId, id));
export const useDecideAccess = (orgId: string) =>
  useDeviceChange(orgId, (d, { id, decision }: { id: string; decision: "once" | "always" | "no" }) =>
    d.decideAccess(orgId, id, decision),
  );

export function useDeviceWait(orgId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: ({ runId, action }: { runId: string; action: "retry" | "stop" }) =>
      api.devices.deviceWait(orgId, runId, action),
    meta: { silent: true },
  });
}

/**
 * A one-line install link, made fresh for each dialog that shows one (never served from the cache). Its key sits
 * outside the workspace's keys: an event or a reconnect refetches those, and a refetch here would make a new line under
 * the person.
 */
export function useConnectLink(orgId: string, kind: "server" | "computer", enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: ["device-link", orgId, kind],
    queryFn: () => api.devices.createLink(orgId, kind),
    enabled,
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** Where a link stands: asked every 2 s while a computer may still run it or ask to join (and on every devices event). */
export function useLinkState(orgId: string, link: { id: string; expiresAt: string } | undefined) {
  const api = useApi();
  return useQuery({
    queryKey: keys.connectLink(orgId, link?.id ?? ""),
    queryFn: () => api.devices.link(orgId, link?.id ?? ""),
    enabled: Boolean(link),
    retry: false,
    refetchInterval: (q) => (link && linkPolls(linkPhase(q.state.data, link.expiresAt)) ? LINK_POLL_MS : false),
    meta: { quiet: true },
  });
}

/**
 * Pairing a phone with `machineId` over Wi-Fi while `active`. The QR way starts by itself, fresh for each try and
 * never from the cache (a refetch would show a new code under the person); `pairWithCode` starts the six-digit way.
 * Leaving (`active` off: the cable way, a computer gone offline) stops it, and coming back starts afresh.
 */
export function useWifiPairing(orgId: string, machineId: string | null, active: boolean) {
  const api = useApi();
  const [tries, setTries] = useState(0);
  const [way, setWay] = useState<"qr" | "code">("qr");
  const qr = useQuery({
    queryKey: ["wifi-pair", orgId, machineId, tries],
    queryFn: () => api.devices.startWifiPairing(orgId, machineId ?? "", {}),
    enabled: active && machineId !== null && way === "qr",
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnWindowFocus: false,
    meta: { quiet: true },
  });
  const code = useMutation({
    mutationFn: ({ on, ...input }: { on: string; address: string; code: string }) =>
      api.devices.startWifiPairing(orgId, on, input),
    meta: { silent: true },
  });
  const { reset } = code;
  useEffect(() => {
    if (active) return;
    setTries((n) => n + 1);
    reset();
  }, [active, reset]);
  // A code sent to the computer picked before isn't this one's.
  const sent = code.variables?.on === machineId;
  const pairing = useWifiPairState(
    orgId,
    machineId,
    active ? (way === "qr" ? qr.data : sent ? code.data : undefined) : undefined,
  );
  return {
    way,
    pairing,
    starting: way === "qr" ? qr.isFetching : sent && code.isPending,
    error: (way === "qr" ? qr.error : sent ? code.error : null) ?? null,
    pairWithCode: (input: { address: string; code: string }) => {
      if (machineId) code.mutate({ ...input, on: machineId });
    },
    /** A new QR (the code way's form stays, with what was typed). */
    retry: () => setTries((n) => n + 1),
    switchWay: (next: "qr" | "code") => {
      setWay(next);
      code.reset();
      setTries((n) => n + 1);
    },
  };
}
