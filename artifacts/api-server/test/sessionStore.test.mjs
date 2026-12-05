import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const load = async (file) => {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL(file, import.meta.url))],
    bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", bundled.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
  return module.exports;
};
const { MongoSessionStore } = await load("../src/lib/sessionStore.ts");

function fakeCollection() {
  const docs = new Map();
  return {
    docs,
    async createIndex() {},
    async findOne({ _id }) { return docs.get(_id) ?? null; },
    async updateOne({ _id }, { $set }, options) {
      const found = docs.get(_id);
      if (!found && !options?.upsert) return;
      docs.set(_id, { _id, ...found, ...$set });
    },
    async deleteOne({ _id }) { docs.delete(_id); },
  };
}
const call = (fn, ...args) => new Promise((resolve, reject) => fn(...args, (err, value) => (err ? reject(err) : resolve(value))));

test("sessions survive a new store instance (an API restart)", async () => {
  const col = fakeCollection();
  const first = new MongoSessionStore(() => col);
  const data = { cookie: { maxAge: 60_000 }, userId: 7, sessionVersion: 2 };
  await call(first.set.bind(first), "sid-1", data);
  const restarted = new MongoSessionStore(() => col);
  const loaded = await call(restarted.get.bind(restarted), "sid-1");
  assert.equal(loaded.userId, 7);
  assert.equal(loaded.sessionVersion, 2);
  assert.ok(col.docs.get("sid-1").expiresAt > new Date());
});

test("expired and destroyed sessions are not returned", async () => {
  const col = fakeCollection();
  const store = new MongoSessionStore(() => col);
  col.docs.set("old", { _id: "old", session: JSON.stringify({ userId: 1 }), expiresAt: new Date(Date.now() - 1000) });
  assert.equal(await call(store.get.bind(store), "old"), null);
  await call(store.set.bind(store), "sid-2", { cookie: { maxAge: 60_000 }, userId: 3 });
  await call(store.destroy.bind(store), "sid-2");
  assert.equal(await call(store.get.bind(store), "sid-2"), null);
});

test("touch moves the expiry forward", async () => {
  const col = fakeCollection();
  const store = new MongoSessionStore(() => col);
  await call(store.set.bind(store), "sid-3", { cookie: { maxAge: 1_000 }, userId: 4 });
  const before = col.docs.get("sid-3").expiresAt.getTime();
  await call(store.touch.bind(store), "sid-3", { cookie: { maxAge: 3_600_000 } });
  assert.ok(col.docs.get("sid-3").expiresAt.getTime() > before + 60_000);
});
