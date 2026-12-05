// express-session store backed by MongoDB, so sessions (and the module unlocks
// tied to their ids) survive an API restart and are shared by every instance.
// Documents expire through a TTL index on `expiresAt`.
import session from "express-session";

type Collection = {
  findOne(filter: any): Promise<any>;
  updateOne(filter: any, update: any, options?: any): Promise<any>;
  deleteOne(filter: any): Promise<any>;
  createIndex(spec: any, options?: any): Promise<any>;
};

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export class MongoSessionStore extends session.Store {
  private ready: Promise<unknown> | null = null;

  constructor(
    private readonly collection: () => Collection,
    private readonly fallbackTtlMs = DEFAULT_TTL_MS,
  ) {
    super();
  }

  private async col() {
    const collection = this.collection();
    if (!this.ready)
      this.ready = collection
        .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
        .catch(() => {
          this.ready = null;
        });
    await this.ready;
    return collection;
  }

  private expiry(data: session.SessionData) {
    const cookieExpiry = data?.cookie?.expires ? new Date(data.cookie.expires) : null;
    if (cookieExpiry && !Number.isNaN(cookieExpiry.getTime())) return cookieExpiry;
    const maxAge = Number(data?.cookie?.maxAge);
    return new Date(Date.now() + (Number.isFinite(maxAge) && maxAge > 0 ? maxAge : this.fallbackTtlMs));
  }

  get(sid: string, callback: (err: any, data?: session.SessionData | null) => void) {
    this.col()
      .then((col) => col.findOne({ _id: sid }))
      .then((doc) => {
        if (!doc || (doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now())) return callback(null, null);
        callback(null, JSON.parse(doc.session));
      })
      .catch((err) => callback(err));
  }

  set(sid: string, data: session.SessionData, callback?: (err?: any) => void) {
    this.col()
      .then((col) =>
        col.updateOne(
          { _id: sid },
          { $set: { session: JSON.stringify(data), expiresAt: this.expiry(data) } },
          { upsert: true },
        ),
      )
      .then(() => callback?.())
      .catch((err) => callback?.(err));
  }

  touch(sid: string, data: session.SessionData, callback?: (err?: any) => void) {
    this.col()
      .then((col) => col.updateOne({ _id: sid }, { $set: { expiresAt: this.expiry(data) } }))
      .then(() => callback?.())
      .catch((err) => callback?.(err));
  }

  destroy(sid: string, callback?: (err?: any) => void) {
    this.col()
      .then((col) => col.deleteOne({ _id: sid }))
      .then(() => callback?.())
      .catch((err) => callback?.(err));
  }
}
