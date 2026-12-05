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
  /** JSON-RPC of the chain (Anvil by default). */
  rpcUrl?: string;
  /** contracts/deployments/anvil.json from `pnpm deploy:anvil`; missing file = chain features off. */
  deploymentFile?: string;
  /** Only for a non-Anvil chain; on Anvil the keys come from its public test mnemonic. */
  chainKeys?: { agent?: `0x${string}`; oracle?: `0x${string}`; approver?: `0x${string}` };
}

const REPO_DATA = fileURLToPath(new URL("../../../data", import.meta.url));
const ANVIL_DEPLOYMENT = fileURLToPath(new URL("../../../contracts/deployments/anvil.json", import.meta.url));
const key = (v?: string) => (v && /^0x[0-9a-fA-F]{64}$/.test(v) ? (v as `0x${string}`) : undefined);

export function readEnv(env: NodeJS.ProcessEnv = process.env): ApiEnv {
  return {
    port: Number(env.API_PORT ?? 8787),
    host: env.API_HOST ?? "0.0.0.0",
    apiToken: env.API_TOKEN && env.API_TOKEN !== "change-me" ? env.API_TOKEN : "",
    dataDir: env.DATA_DIR ?? REPO_DATA,
    offline: env.OFFLINE === "1",
    telegramToken: env.TG_BORROWER_TOKEN || undefined,
    adminChatId: env.TG_ADMIN_CHAT_ID || undefined,
    rpcUrl: env.RPC_URL || "http://127.0.0.1:8545",
    deploymentFile: env.DEMO_CHAIN === "off" ? undefined : env.DEPLOYMENT_FILE || ANVIL_DEPLOYMENT,
    chainKeys: { agent: key(env.AGENT_PRIVATE_KEY), oracle: key(env.ORACLE_PRIVATE_KEY), approver: key(env.APPROVER_PRIVATE_KEY) },
  };
}
