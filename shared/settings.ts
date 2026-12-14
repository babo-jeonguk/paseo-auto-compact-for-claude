import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { TOKENS_PER_K, TOKENS_PER_M } from "./units";

// The smallest whole value.
export const THRESHOLD_MIN = 1;
// Far above any Claude context window, so it refuses only mistakes.
export const THRESHOLD_MAX = 10 * TOKENS_PER_M;
// The smallest whole value.
export const IDLE_MINUTES_MIN = 1;
// A day of minutes.
export const IDLE_MINUTES_MAX = 1_440;

export const SettingsSchema = z.object({
  enabled: z.boolean().default(true),
  threshold: z.number().int().min(THRESHOLD_MIN).max(THRESHOLD_MAX).default(200 * TOKENS_PER_K),
  idleMinutes: z.number().int().min(IDLE_MINUTES_MIN).max(IDLE_MINUTES_MAX).default(55),
  disabledProviders: z.array(z.string().min(1)).default([]),
});
export type Settings = z.output<typeof SettingsSchema>;
export const DEFAULT_SETTINGS = SettingsSchema.parse({});
export const compactSettings = defineSettings({
  id: "automation",
  scope: "host",
  version: 1,
  schema: SettingsSchema,
});
