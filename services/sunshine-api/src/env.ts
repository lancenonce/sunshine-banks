import { fileURLToPath } from "node:url";

export interface ApiEnv {
  port: number;
  host: string;
  /** Bearer token the plugin must send. Empty disables auth (local dev only). */
  apiToken: string;
  /** Where caches and the SQLite file live. */
  dataDir: string;
  /** Skip network calls and use cached/fallback climatology only. */
  offline: boolean;
  /** Bot token used to post approval requests and their outcome (never logged). */
  telegramToken?: string;
  /** The Telegram admin group: the only chat whose taps can approve or reject. */
  adminChatId?: string;
}

const REPO_DATA = fileURLToPath(new URL("../../../data", import.meta.url));

export function readEnv(env: NodeJS.ProcessEnv = process.env): ApiEnv {
  return {
    port: Number(env.API_PORT ?? 8787),
    host: env.API_HOST ?? "0.0.0.0",
    apiToken: env.API_TOKEN && env.API_TOKEN !== "change-me" ? env.API_TOKEN : "",
    dataDir: env.DATA_DIR ?? REPO_DATA,
    offline: env.OFFLINE === "1",
    telegramToken: env.TG_BORROWER_TOKEN || undefined,
    adminChatId: env.TG_ADMIN_CHAT_ID || undefined,
  };
}
