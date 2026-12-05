/**
 * Minimal Telegram Bot API sender for approvals (step 2.10): the admin group request and the
 * borrower's outcome message. Uses the bot's own token from .env. The token is part of the
 * request URL, so errors are reported by HTTP status only: never log the URL or the error text.
 */
export type InlineButton = { text: string; callback_data: string };

export interface Notifier {
  /** False when Telegram isn't configured or the send failed; the caller carries on either way. */
  send(chatId: string, text: string, buttons?: InlineButton[][]): Promise<boolean>;
  readonly configured: boolean;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class TelegramNotifier implements Notifier {
  constructor(
    private readonly token: string | undefined,
    private readonly log: (msg: string) => void,
    private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i),
  ) {}

  get configured() {
    return Boolean(this.token);
  }

  async send(chatId: string, text: string, buttons?: InlineButton[][]): Promise<boolean> {
    if (!this.token) return false;
    try {
      const res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, ...(buttons && { reply_markup: { inline_keyboard: buttons } }) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) this.log(`telegram send failed: HTTP ${res.status}`);
      return res.ok;
    } catch {
      this.log("telegram send failed: network error");
      return false;
    }
  }
}

/** For tests and offline runs: records messages instead of sending. */
export class MemoryNotifier implements Notifier {
  readonly sent: Array<{ chatId: string; text: string; buttons?: InlineButton[][] }> = [];
  readonly configured = true;
  async send(chatId: string, text: string, buttons?: InlineButton[][]) {
    this.sent.push({ chatId, text, ...(buttons && { buttons }) });
    return true;
  }
}
