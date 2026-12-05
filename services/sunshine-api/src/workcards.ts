import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { tx, type Db } from "./db.js";
import { parseRequester, requesterKey } from "./remote.js";

/**
 * Work-card store (spec §7B: visible work, /why). The plugin posts a card after each Sunshine
 * Banks tool call; the API keeps it with a hash of its canonical JSON (the value the on-chain
 * DecisionLog will record). Cards belong to the chat account that caused them: a requester
 * can only read its own cards. Admin calls (no requester header) can read any.
 */
export interface WorkCardBody {
  tool: string;
  title: string;
  math: Array<{ label: string; value: string }>;
  inputs: Record<string, unknown>;
  refs: Record<string, string>;
  /** Why it came out this way (step 2.7). Optional: older cards have none. */
  reasons?: string[];
  /** Where the inputs came from (satellite source and hash, formula version, rates). */
  sources?: string[];
}

export interface StoredWorkCard extends WorkCardBody {
  cardId: string;
  createdAt: string;
  hash: string;
  /** Set on read: the stored body still hashes to `hash`. */
  verified?: boolean;
}

const hashOf = (body: WorkCardBody) => createHash("sha256").update(canonicalJson(body)).digest("hex");

/** The hashed part of a stored card: everything except the envelope. */
function bodyOf(card: StoredWorkCard): WorkCardBody {
  const { cardId: _i, createdAt: _c, hash: _h, verified: _v, ...body } = card;
  return body;
}

function load(raw: string): StoredWorkCard {
  const card = JSON.parse(raw) as StoredWorkCard;
  return { ...card, verified: hashOf(bodyOf(card)) === card.hash };
}

/** JSON with sorted keys, so the same card always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export class WorkCardStore {
  constructor(private readonly db: Db) {}

  add(body: WorkCardBody, requester?: string): StoredWorkCard {
    const cardId = `WC-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const hash = hashOf(body);
    const card: StoredWorkCard = { cardId, createdAt, hash, ...body };
    tx(this.db, () => {
      this.db
        .prepare("INSERT INTO work_cards (card_id, created_at, requester, tool, hash, body) VALUES (?, ?, ?, ?, ?, ?)")
        .run(cardId, createdAt, requester ?? null, body.tool, hash, JSON.stringify(card));
      for (const ref of Object.values(body.refs)) {
        this.db.prepare("INSERT OR IGNORE INTO work_card_refs (ref, card_id) VALUES (?, ?)").run(ref, cardId);
      }
    });
    return card;
  }

  /** A card by id, hash prefix (8+ hex), or the latest card about a quote/agreement id. Scoped to the requester if given. */
  find(idOrRef: string, requester?: string): StoredWorkCard | undefined {
    const scope = requester === undefined ? "" : " AND c.requester = ?";
    const args = requester === undefined ? [] : [requester];
    const byId = this.db.prepare(`SELECT c.body FROM work_cards c WHERE c.card_id = ?${scope}`).get(idOrRef, ...args) as { body: string } | undefined;
    const byHash = /^[0-9a-f]{8,64}$/.test(idOrRef)
      ? (this.db
          .prepare(`SELECT c.body FROM work_cards c WHERE c.hash LIKE ?${scope} ORDER BY c.created_at DESC LIMIT 1`)
          .get(`${idOrRef}%`, ...args) as { body: string } | undefined)
      : undefined;
    const row =
      byId ??
      byHash ??
      (this.db
        .prepare(
          `SELECT c.body FROM work_card_refs r JOIN work_cards c ON c.card_id = r.card_id WHERE r.ref = ?${scope} ORDER BY c.created_at DESC LIMIT 1`,
        )
        .get(idOrRef, ...args) as { body: string } | undefined);
    return row ? load(row.body) : undefined;
  }

  /** The requester's latest cards, newest first. */
  recent(requester: string | undefined, limit = 10): StoredWorkCard[] {
    const rows = (
      requester === undefined
        ? this.db.prepare("SELECT body FROM work_cards ORDER BY created_at DESC LIMIT ?").all(limit)
        : this.db.prepare("SELECT body FROM work_cards WHERE requester = ? ORDER BY created_at DESC LIMIT ?").all(requester, limit)
    ) as Array<{ body: string }>;
    return rows.map((r) => load(r.body));
  }
}

const line = { type: "object", additionalProperties: false, required: ["label", "value"], properties: { label: { type: "string", maxLength: 80 }, value: { type: "string", maxLength: 600 } } };

/** Behind the API token (not under the public /sites reads). */
export function registerWorkCardRoutes(app: FastifyInstance, store: WorkCardStore) {
  const who = (header: unknown): string | undefined => {
    const r = parseRequester(header);
    return r ? requesterKey(r) : undefined;
  };

  app.post<{ Body: WorkCardBody }>(
    "/workcards",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["tool", "title", "math", "inputs", "refs"],
          properties: {
            tool: { type: "string", pattern: "^sunshine_[a-z_]{1,40}$" },
            title: { type: "string", minLength: 1, maxLength: 200 },
            math: { type: "array", maxItems: 40, items: line },
            inputs: { type: "object" },
            refs: { type: "object", additionalProperties: { type: "string", maxLength: 80 } },
            reasons: { type: "array", maxItems: 20, items: { type: "string", maxLength: 400 } },
            sources: { type: "array", maxItems: 20, items: { type: "string", maxLength: 400 } },
          },
        },
      },
    },
    async (req, reply) => reply.code(201).send(store.add(req.body, who(req.headers["x-sunshine-requester"]))),
  );

  app.get<{ Params: { id: string } }>("/workcards/:id", async (req, reply) => {
    const card = store.find(req.params.id, who(req.headers["x-sunshine-requester"]));
    if (!card) return reply.code(404).send({ error: "not_found", message: `No work card or decision "${req.params.id}" for this chat.` });
    return card;
  });

  app.get("/workcards", async (req) => ({ cards: store.recent(who(req.headers["x-sunshine-requester"])) }));
}
