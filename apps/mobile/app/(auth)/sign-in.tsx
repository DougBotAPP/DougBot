import { useLocalSearchParams } from "expo-router";
import { AuthFlow } from "@/features/auth/AuthFlow";

/**
 * Entrar: the computer's QR code first, the e-mail one tap away (then the one step the server says it needs).
 * `via=email` starts at the e-mail: a code was just read, or its sign-in was refused.
 */
export default function SignIn() {
  // From an invitation's link ("Já tem conta? Entrar", a request that ended): its e-mail, straight to the password.
  const params = useLocalSearchParams<{ email?: string; via?: string }>();
  return (
    <AuthFlow
      start="in"
      email={typeof params.email === "string" ? params.email : undefined}
      viaEmail={params.via === "email"}
    />
  );
}
