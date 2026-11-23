import { useTranslation } from "react-i18next";
import { TabStack } from "@/ui";

/** Ferramentas: every tool that isn't one of the five places (rule 2: nothing deleted, it moves). */
export default function ToolsStack() {
  const { t } = useTranslation();
  return <TabStack title={t("mobile.vidro.place.tools")} />;
}
