import { ConnectorOAuthReturn } from "@/features/connectors/OAuthReturn";

/**
 * `dougbot://connectors/oauth?state=…&code=…` (or `agenteschat://…` from an older server): a sign-in that came back to
 * the app by its link.
 */
export default function ConnectorOAuthRoute() {
  return <ConnectorOAuthReturn />;
}
