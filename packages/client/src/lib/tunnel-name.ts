const reserved =
  /^(?:d-|xn--|(?:www\d*|admin|api|app|auth|billing|cdn|cloud|dashboard|docs|doug|dougbot|google|help|login|mail|mydoug|oauth|official|portal|root|secure|security|signin|sso|status|support|suporte|team|web|webmail)(?:-|$))/;

export function validTunnelName(value: string) {
  return /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(value) && !value.includes("--") && !reserved.test(value);
}

export function suggestTunnelName(name: string) {
  const label = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 40)
    .replace(/-$/, "");
  if (!label) return "";
  if (validTunnelName(label)) return label;
  return `time-${label}`.slice(0, 40).replace(/-$/, "");
}
