import { randomBytes } from "node:crypto";
import type { Quote } from "@sunshine/pricing";

export interface StoredQuote {
  quoteId: string;
  createdAt: string;
  quote: Quote;
  location: { lat: number; lon: number; city?: string };
  climatology: { source: string; sourceHash?: string };
}

/** In-memory for now; moves to SQLite in step 2.3. */
export class QuoteStore {
  private byId = new Map<string, StoredQuote>();
  private seq = 0;

  add(entry: Omit<StoredQuote, "quoteId" | "createdAt">): StoredQuote {
    this.seq += 1;
    const quoteId = `Q-${this.seq}-${randomBytes(2).toString("hex")}`;
    const stored = { quoteId, createdAt: new Date().toISOString(), ...entry };
    this.byId.set(quoteId, stored);
    return stored;
  }

  get(id: string): StoredQuote | undefined {
    return this.byId.get(id);
  }
}
