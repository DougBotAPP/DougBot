import eas from "../eas.json";

export type UpdatePlatform = "ios" | "android";
interface Profile {
  extends?: string;
  channel?: string;
  environment?: string;
  env?: Record<string, string>;
  ios?: { env?: Record<string, string> };
  android?: { env?: Record<string, string> };
}
const PROFILES = eas.build as unknown as Record<string, Profile>;

/**
 * What a build of this profile was made with, read from eas.json: `eas update` doesn't read it, and an update made with
 * other variables has another runtime version (or, worse, the wrong store's JavaScript).
 */
export function updateProfile(name: string, platform: UpdatePlatform) {
  const profile = PROFILES[name];
  if (!profile) throw new Error(`eas.json has no profile "${name}".`);
  const parent: ReturnType<typeof updateProfile> | null = profile.extends
    ? updateProfile(profile.extends, platform)
    : null;
  return {
    channel: profile.channel ?? parent?.channel,
    environment: profile.environment ?? parent?.environment,
    env: { ...parent?.env, ...profile.env, ...profile[platform]?.env } as Record<string, string>,
  };
}
