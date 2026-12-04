import { randomBytes } from "node:crypto";
import type { Quote } from "@sunshine/pricing";
import type { Db } from "./db.js";

export interface StoredQuote {
  quoteId: string;
  createdAt: string;
  quote: Quote;
  location: { lat: number; lon: number; city?: string };
  climatology: { source: string; sourceHash?: string };
}

/** Quotes in SQLite, so a quote can still be accepted after an API restart. */
export class QuoteStore {
  constructor(private readonly db: Db) {}

  add(entry: Omit<StoredQuote, "quoteId" | "createdAt">): StoredQuote {
    const quoteId = `Q-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    const stored: StoredQuote = { quoteId, createdAt: new Date().toISOString(), ...entry };
    this.db.prepare("INSERT INTO quotes (quote_id, created_at, body) VALUES (?, ?, ?)").run(quoteId, stored.createdAt, JSON.stringify(stored));
    return stored;
  }

  get(id: string): StoredQuote | undefined {
    const row = this.db.prepare("SELECT body FROM quotes WHERE quote_id = ?").get(id) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as StoredQuote) : undefined;
  }
}
