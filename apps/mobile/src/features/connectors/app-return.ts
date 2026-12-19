import { instanceQuery, useApi } from "@dougbot/client";
import { useQuery } from "@tanstack/react-query";
import { type AppReturn, appReturnFor } from "./logic";

/** The marker and link this server's connector sign-ins come back on (`appReturnFor`, doug-0207). */
export function useAppReturn(): AppReturn {
  return appReturnFor(useQuery(instanceQuery(useApi())).data);
}
