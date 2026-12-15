import { Redirect, useLocalSearchParams } from "expo-router";
import { ScrollTestSheet } from "@/features/scroll-test/ScrollTestSheet";
import { isSafeId } from "@/features/shared/logic";

/** "Testar no feed" for a picture or video (`?id=`), as a form sheet over the file (docs/adr/doug-0191-scroll-test.md). */
export default function ScrollTestRoute() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  if (!isSafeId(id)) return <Redirect href="/drive" />;
  return <ScrollTestSheet artifactId={id} />;
}
