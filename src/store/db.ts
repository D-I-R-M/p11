import { DynamoDBClient, ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

/** Single-table design. Attributes: pk, sk, optional gsi1pk/gsi1sk, optional ttl (epoch seconds). */
export interface Item {
  pk: string;
  sk: string;
  gsi1pk?: string;
  gsi1sk?: string;
  ttl?: number;
  [k: string]: unknown;
}

export interface QuerySpec {
  pk: string;
  skPrefix?: string;
  reverse?: boolean;
  limit?: number;
  index?: "gsi1";
}

export interface Db {
  get<T extends Item = Item>(pk: string, sk: string): Promise<T | undefined>;
  /** Returns false when ifNotExists was set and the item already existed. */
  put(item: Item, opts?: { ifNotExists?: boolean }): Promise<boolean>;
  /** Merge the given attributes into the item (creating it if absent). */
  update(pk: string, sk: string, set: Record<string, unknown>): Promise<void>;
  /** Atomic counter increment; returns the new value. */
  incr(pk: string, sk: string, field: string, by: number, ttl?: number): Promise<number>;
  delete(pk: string, sk: string): Promise<void>;
  query<T extends Item = Item>(q: QuerySpec): Promise<T[]>;
  batchGet<T extends Item = Item>(keys: { pk: string; sk: string }[]): Promise<T[]>;
  /** Acquire a time-boxed lease. Returns true if acquired. */
  lease(name: string, ttlMs: number, now: number): Promise<boolean>;
}

const nowSec = () => Math.floor(Date.now() / 1000);

export class DynamoDb implements Db {
  private readonly doc: DynamoDBDocumentClient;
  constructor(
    private readonly table: string,
    client = new DynamoDBClient({}),
  ) {
    this.doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  async get<T extends Item = Item>(pk: string, sk: string) {
    const r = await this.doc.send(new GetCommand({ TableName: this.table, Key: { pk, sk } }));
    const it = r.Item as T | undefined;
    if (it?.ttl && it.ttl < nowSec()) return undefined;
    return it;
  }

  async put(item: Item, opts?: { ifNotExists?: boolean }) {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          ...(opts?.ifNotExists ? { ConditionExpression: "attribute_not_exists(pk)" } : {}),
        }),
      );
      return true;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return false;
      throw e;
    }
  }

  async update(pk: string, sk: string, set: Record<string, unknown>) {
    const keys = Object.keys(set).filter((k) => set[k] !== undefined);
    if (keys.length === 0) return;
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const parts = keys.map((k, i) => {
      names[`#k${i}`] = k;
      values[`:v${i}`] = set[k];
      return `#k${i} = :v${i}`;
    });
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk, sk },
        UpdateExpression: `SET ${parts.join(", ")}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  }

  async incr(pk: string, sk: string, field: string, by: number, ttl?: number) {
    const r = await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk, sk },
        UpdateExpression: ttl ? "ADD #f :by SET #t = if_not_exists(#t, :ttl)" : "ADD #f :by",
        ExpressionAttributeNames: ttl ? { "#f": field, "#t": "ttl" } : { "#f": field },
        ExpressionAttributeValues: ttl ? { ":by": by, ":ttl": ttl } : { ":by": by },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    return Number((r.Attributes as Record<string, unknown>)[field]);
  }

  async delete(pk: string, sk: string) {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { pk, sk } }));
  }

  async query<T extends Item = Item>(q: QuerySpec) {
    const gsi = q.index === "gsi1";
    const pkName = gsi ? "gsi1pk" : "pk";
    const skName = gsi ? "gsi1sk" : "sk";
    const out: T[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          ...(gsi ? { IndexName: "gsi1" } : {}),
          KeyConditionExpression: q.skPrefix ? `#p = :p AND begins_with(#s, :s)` : `#p = :p`,
          ExpressionAttributeNames: { "#p": pkName, ...(q.skPrefix ? { "#s": skName } : {}) },
          ExpressionAttributeValues: { ":p": q.pk, ...(q.skPrefix ? { ":s": q.skPrefix } : {}) },
          ScanIndexForward: !q.reverse,
          ...(q.limit ? { Limit: q.limit - out.length } : {}),
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      out.push(...((r.Items ?? []) as T[]));
      start = r.LastEvaluatedKey;
    } while (start && (!q.limit || out.length < q.limit));
    const t = nowSec();
    return out.filter((i) => !i.ttl || i.ttl >= t);
  }

  async batchGet<T extends Item = Item>(keys: { pk: string; sk: string }[]) {
    const out: T[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      let pending: { pk: string; sk: string }[] | undefined = keys.slice(i, i + 100);
      for (let attempt = 0; pending && pending.length && attempt < 4; attempt++) {
        const r = await this.doc.send(new BatchGetCommand({ RequestItems: { [this.table]: { Keys: pending } } }));
        out.push(...(((r.Responses ?? {})[this.table] ?? []) as T[]));
        pending = r.UnprocessedKeys?.[this.table]?.Keys as { pk: string; sk: string }[] | undefined;
        if (pending?.length) await new Promise((res) => setTimeout(res, 100 * 2 ** attempt));
      }
    }
    const t = nowSec();
    return out.filter((i) => !i.ttl || i.ttl >= t);
  }

  async lease(name: string, ttlMs: number, now: number) {
    const until = now + ttlMs;
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: `LOCK#${name}`, sk: "V", until, ttl: Math.floor(until / 1000) + 3600 },
          ConditionExpression: "attribute_not_exists(pk) OR #u < :now",
          ExpressionAttributeNames: { "#u": "until" },
          ExpressionAttributeValues: { ":now": now },
        }),
      );
      return true;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return false;
      throw e;
    }
  }
}

/** In-memory Db with the same semantics, used by tests and the local dev server. */
export class MemoryDb implements Db {
  private readonly m = new Map<string, Item>();
  constructor(private readonly clock: () => number = Date.now) {}
  private k = (pk: string, sk: string) => `${pk}\u0000${sk}`;
  private live(it: Item | undefined) {
    if (!it) return undefined;
    if (it.ttl && it.ttl < Math.floor(this.clock() / 1000)) return undefined;
    return structuredClone(it);
  }
  async get<T extends Item = Item>(pk: string, sk: string) {
    return this.live(this.m.get(this.k(pk, sk))) as T | undefined;
  }
  async put(item: Item, opts?: { ifNotExists?: boolean }) {
    const key = this.k(item.pk, item.sk);
    if (opts?.ifNotExists && this.live(this.m.get(key))) return false;
    this.m.set(key, structuredClone(item));
    return true;
  }
  async update(pk: string, sk: string, set: Record<string, unknown>) {
    const key = this.k(pk, sk);
    const cur = this.m.get(key) ?? { pk, sk };
    for (const [k, v] of Object.entries(set)) if (v !== undefined) cur[k] = structuredClone(v);
    this.m.set(key, cur);
  }
  async incr(pk: string, sk: string, field: string, by: number, ttl?: number) {
    const key = this.k(pk, sk);
    const cur = this.m.get(key) ?? { pk, sk, ...(ttl ? { ttl } : {}) };
    cur[field] = (Number(cur[field]) || 0) + by;
    this.m.set(key, cur);
    return cur[field] as number;
  }
  async delete(pk: string, sk: string) {
    this.m.delete(this.k(pk, sk));
  }
  async query<T extends Item = Item>(q: QuerySpec) {
    const gsi = q.index === "gsi1";
    let rows = [...this.m.values()]
      .map((i) => this.live(i))
      .filter((i): i is Item => !!i)
      .filter((i) => (gsi ? i.gsi1pk : i.pk) === q.pk)
      .filter((i) => !q.skPrefix || String(gsi ? i.gsi1sk : i.sk).startsWith(q.skPrefix));
    rows.sort((a, b) => String(gsi ? a.gsi1sk : a.sk).localeCompare(String(gsi ? b.gsi1sk : b.sk)));
    if (q.reverse) rows.reverse();
    if (q.limit) rows = rows.slice(0, q.limit);
    return rows as T[];
  }
  async batchGet<T extends Item = Item>(keys: { pk: string; sk: string }[]) {
    return keys.map((k) => this.live(this.m.get(this.k(k.pk, k.sk)))).filter(Boolean) as T[];
  }
  async lease(name: string, ttlMs: number, now: number) {
    const cur = this.m.get(this.k(`LOCK#${name}`, "V"));
    if (cur && Number(cur.until) >= now) return false;
    this.m.set(this.k(`LOCK#${name}`, "V"), { pk: `LOCK#${name}`, sk: "V", until: now + ttlMs });
    return true;
  }
}
