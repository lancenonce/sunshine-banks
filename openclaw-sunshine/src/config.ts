export interface SunshinePluginConfig {
  apiBaseUrl: string;
  apiToken?: string;
  approverChatId?: string;
  companionUrl?: string;
  quietHours?: string;
  maxRemindersPerMonth?: number;
  timeoutMs?: number;
}

/** Validate the raw plugins.entries.sunshine.config object. */
export function readConfig(raw: Record<string, unknown> | undefined): SunshinePluginConfig {
  const c = raw ?? {};
  const apiBaseUrl = typeof c.apiBaseUrl === "string" && c.apiBaseUrl ? c.apiBaseUrl : process.env.SUNSHINE_API_URL;
  if (!apiBaseUrl) throw new Error("sunshine plugin: set plugins.entries.sunshine.config.apiBaseUrl");
  const str = (k: string) => (typeof c[k] === "string" && c[k] ? (c[k] as string) : undefined);
  const int = (k: string) => (typeof c[k] === "number" ? (c[k] as number) : undefined);
  return {
    apiBaseUrl: apiBaseUrl.replace(/\/+$/, ""),
    apiToken: str("apiToken") ?? process.env.SUNSHINE_API_TOKEN,
    approverChatId: str("approverChatId"),
    companionUrl: str("companionUrl"),
    quietHours: str("quietHours"),
    maxRemindersPerMonth: int("maxRemindersPerMonth"),
    timeoutMs: int("timeoutMs"),
  };
}
