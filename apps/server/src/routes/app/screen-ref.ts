import { SCREEN_LIMITS } from "@dougbot/ui/screen-ref";
import { z } from "@hono/zod-openapi";

const ScreenRefItem = z.object({
  app: z.string().min(1).max(SCREEN_LIMITS.app),
  bundleId: z.string().max(SCREEN_LIMITS.bundleId).optional(),
  windowTitle: z
    .string()
    .max(SCREEN_LIMITS.windowTitle * 2)
    .optional(),
  role: z.string().max(SCREEN_LIMITS.role).optional(),
  label: z
    .string()
    .max(SCREEN_LIMITS.label * 2)
    .optional(),
  text: z
    .string()
    .max(SCREEN_LIMITS.text * 2)
    .optional(),
  selection: z
    .string()
    .max(SCREEN_LIMITS.selection * 2)
    .optional(),
  surroundingText: z
    .string()
    .max(SCREEN_LIMITS.surroundingText * 2)
    .optional(),
  rect: z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().finite().positive(),
      height: z.number().finite().positive(),
    })
    .optional(),
});

export const ScreenRefInput = ScreenRefItem.extend({
  items: z.array(ScreenRefItem).max(SCREEN_LIMITS.maxItems).optional(),
});
