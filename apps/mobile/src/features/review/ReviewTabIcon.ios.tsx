import { Host, Image } from "@expo/ui/swift-ui";

export function ReviewTabIcon({ decisions, color }: { decisions: boolean; color: string }) {
  return (
    <Host style={{ width: 20, height: 20 }} pointerEvents="none">
      <Image systemName={decisions ? "checkmark.circle" : "play.rectangle"} size={16} color={color} />
    </Host>
  );
}
