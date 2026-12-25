/**
 * Mailbox management (create/rename/delete/subscribe/unsubscribe) and the
 * move_message fix: the real ImapClient against a fake imapflow connection
 * whose LIST/STATUS/… answers come from a small in-memory mailbox tree.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ImapClient } from "./helpers/load.ts";

interface FakeBox {
  specialUse?: string;
  messages: number;
  subscribed: boolean;
}

interface FakeCalls {
  create: string[];
  rename: Array<{ from: string; to: string }>;
  del: string[];
  subscribe: string[];
  unsubscribe: string[];
  moves: Array<{ range: string; dest: string }>;
}

function fakeClient(boxes: Record<string, FakeBox>, opts: { moveResult?: object | false } = {}) {
  const calls: FakeCalls = { create: [], rename: [], del: [], subscribe: [], unsubscribe: [], moves: [] };
  const client = {
    usable: true,
    getMailboxLock: async () => ({ release() {} }),
    list: async () =>
      Object.entries(boxes).map(([p, b]) => ({
        path: p,
        name: p.split("/").pop() ?? p,
        delimiter: "/",
        flags: new Set<string>(),
        specialUse: b.specialUse,
        subscribed: b.subscribed,
        listed: true,
      })),
    status: async (path: string) => {
      const b = boxes[path];
      if (!b) throw new Error(`NO Mailbox doesn't exist: ${path}`);
      return { messages: b.messages };
    },
    mailboxCreate: async (path: string) => {
      if (boxes[path]) throw new Error(`NO Mailbox already exists: ${path}`);
      boxes[path] = { messages: 0, subscribed: false };
      calls.create.push(path);
      return { path };
    },
    mailboxRename: async (from: string, to: string) => {
      if (!boxes[from]) throw new Error(`NO Mailbox doesn't exist: ${from}`);
      boxes[to] = boxes[from];
      delete boxes[from];
      calls.rename.push({ from, to });
      return { path: to };
    },
    mailboxDelete: async (path: string) => {
      if (!boxes[path]) throw new Error(`NO Mailbox doesn't exist: ${path}`);
      delete boxes[path];
      calls.del.push(path);
      return { path };
    },
    mailboxSubscribe: async (path: string) => {
      if (!boxes[path]) throw new Error(`NO Mailbox doesn't exist: ${path}`);
      boxes[path].subscribed = true;
      calls.subscribe.push(path);
      return true;
    },
    mailboxUnsubscribe: async (path: string) => {
      if (!boxes[path]) throw new Error(`NO Mailbox doesn't exist: ${path}`);
      boxes[path].subscribed = false;
      calls.unsubscribe.push(path);
      return true;
    },
    messageMove: async (range: string, dest: string) => {
      calls.moves.push({ range, dest });
      if (opts.moveResult === false) return false;
      if (!boxes[dest]) return false; // what IONOS effectively does
      return { ...(opts.moveResult ?? {}) };
    },
  };
  return { client, calls, boxes };
}

function connectFake(client: unknown): InstanceType<typeof ImapClient> {
  const imap = new ImapClient({ host: "imap.invalid", port: 993, secure: true, user: "u", pass: "p" });
  (imap as unknown as { client: unknown }).client = client;
  return imap;
}

const baseBoxes = (): Record<string, FakeBox> => ({
  INBOX: { messages: 3, subscribed: true },
  Gespeichert: { messages: 0, subscribed: true },
  "Gespeichert/AWK": { messages: 12, subscribed: true },
  "Sent": { specialUse: "\\Sent", messages: 543, subscribed: true },
  "Trash": { specialUse: "\\Trash", messages: 2, subscribed: true },
  "Rechnungen": { messages: 32, subscribed: true },
});

describe("createMailbox", () => {
  test("root-level folder is created and subscribed by default", async () => {
    const { client, calls, boxes } = fakeClient(baseBoxes());
    const res = await connectFake(client).createMailbox("ZZ-CLI-Test");
    assert.deepEqual(res, { created: "ZZ-CLI-Test", subscribed: true });
    assert.deepEqual(calls.create, ["ZZ-CLI-Test"]);
    assert.deepEqual(calls.subscribe, ["ZZ-CLI-Test"]);
    assert.ok(boxes["ZZ-CLI-Test"]);
  });

  test("nested folder with existing parent; subscribe:false skips SUBSCRIBE", async () => {
    const { client, calls } = fakeClient(baseBoxes());
    const res = await connectFake(client).createMailbox("Gespeichert/ZZ", { subscribe: false });
    assert.deepEqual(res, { created: "Gespeichert/ZZ", subscribed: false });
    assert.deepEqual(calls.subscribe, []);
  });

  test("missing parent is a clear error, nothing is created", async () => {
    const { client, calls } = fakeClient(baseBoxes());
    await assert.rejects(
      connectFake(client).createMailbox("Neu/Unter/Ordner"),
      /Parent mailbox "Neu\/Unter" does not exist/
    );
    assert.deepEqual(calls.create, []);
  });

  test("existing folder is a conflict error, no CREATE sent", async () => {
    const { client, calls } = fakeClient(baseBoxes());
    await assert.rejects(
      connectFake(client).createMailbox("Gespeichert"),
      /already exists/
    );
    assert.deepEqual(calls.create, []);
  });
});

describe("renameMailbox", () => {
  test("hierarchy move works and returns the ghost-subscription note", async () => {
    const { client, calls, boxes } = fakeClient(baseBoxes());
    const res = await connectFake(client).renameMailbox("Gespeichert/AWK", "Gespeichert/Agnetha/AWK");
    assert.equal(res.renamed.from, "Gespeichert/AWK");
    assert.equal(res.renamed.to, "Gespeichert/Agnetha/AWK");
    assert.match(res.note, /subscription/i);
    assert.deepEqual(calls.rename, [{ from: "Gespeichert/AWK", to: "Gespeichert/Agnetha/AWK" }]);
    assert.ok(boxes["Gespeichert/Agnetha/AWK"]);
    assert.ok(!boxes["Gespeichert/AWK"]);
  });

  test("existing target is a conflict, source untouched", async () => {
    const { client, calls, boxes } = fakeClient(baseBoxes());
    await assert.rejects(
      connectFake(client).renameMailbox("Gespeichert/AWK", "Rechnungen"),
      /already exists.*rename conflict/i
    );
    assert.deepEqual(calls.rename, []);
    assert.ok(boxes["Gespeichert/AWK"]);
  });

  test("missing source and INBOX are refused", async () => {
    const { client, calls } = fakeClient(baseBoxes());
    await assert.rejects(connectFake(client).renameMailbox("GibtsNicht", "Neu"), /does not exist/);
    await assert.rejects(connectFake(client).renameMailbox("INBOX", "INBOX2"), /INBOX/);
    await assert.rejects(connectFake(client).renameMailbox("Rechnungen", "Rechnungen"), /identical/);
    assert.deepEqual(calls.rename, []);
  });
});

describe("deleteMailbox", () => {
  test("empty non-system folder is deleted", async () => {
    const { client, calls, boxes } = fakeClient({ ...baseBoxes(), "Gespeichert/Leer": { messages: 0, subscribed: true } });
    const res = await connectFake(client).deleteMailbox("Gespeichert/Leer");
    assert.deepEqual(res, { deleted: "Gespeichert/Leer" });
    assert.deepEqual(calls.del, ["Gespeichert/Leer"]);
    assert.ok(!boxes["Gespeichert/Leer"]);
  });

  test("non-empty folder is refused via STATUS, no DELETE sent", async () => {
    const { client, calls } = fakeClient(baseBoxes());
    await assert.rejects(
      connectFake(client).deleteMailbox("Gespeichert/AWK"),
      /not empty \(12 message/
    );
    assert.deepEqual(calls.del, []);
  });

  test("INBOX and special-use system folders are refused", async () => {
    const { client, calls } = fakeClient({ ...baseBoxes(), "Gespeichert/Leer": { messages: 0, subscribed: true } });
    await assert.rejects(connectFake(client).deleteMailbox("INBOX"), /INBOX/);
    await assert.rejects(connectFake(client).deleteMailbox("Sent"), /special-use \\Sent/);
    await assert.rejects(connectFake(client).deleteMailbox("Trash"), /special-use \\Trash/);
    assert.deepEqual(calls.del, []);
  });

  test("missing folder is a clear error", async () => {
    const { client } = fakeClient(baseBoxes());
    await assert.rejects(connectFake(client).deleteMailbox("GibtsNicht"), /does not exist/);
  });
});

describe("subscribe/unsubscribe", () => {
  test("both are idempotent on existing folders", async () => {
    const { client, calls } = fakeClient({ ...baseBoxes(), "Kinder/Felix": { messages: 46, subscribed: false } });
    const imap = connectFake(client);
    assert.deepEqual(await imap.subscribeMailbox("Kinder/Felix"), { subscribed: "Kinder/Felix" });
    assert.deepEqual(await imap.unsubscribeMailbox("Kinder/Felix"), { unsubscribed: "Kinder/Felix" });
    assert.deepEqual(calls.subscribe, ["Kinder/Felix"]);
    assert.deepEqual(calls.unsubscribe, ["Kinder/Felix"]);
  });

  test("missing folder is a clear error", async () => {
    const { client, calls } = fakeClient(baseBoxes());
    await assert.rejects(connectFake(client).subscribeMailbox("GibtsNicht"), /does not exist/);
    await assert.rejects(connectFake(client).unsubscribeMailbox("GibtsNicht"), /does not exist/);
    assert.deepEqual(calls.subscribe, []);
    assert.deepEqual(calls.unsubscribe, []);
  });
});

describe("moveMessage fix (23.12.2026: silent no-op when destination missing)", () => {
  test("missing destination: clear error, messageMove never called", async () => {
    const { client, calls } = fakeClient(baseBoxes());
    await assert.rejects(
      connectFake(client).moveMessage("INBOX", 42, "GibtsNicht"),
      /Destination mailbox "GibtsNicht" does not exist.*NOT moved/
    );
    assert.deepEqual(calls.moves, []);
  });

  test("server refusing the MOVE (imapflow returns false): error, NOT success", async () => {
    const { client } = fakeClient(baseBoxes(), { moveResult: false });
    await assert.rejects(
      connectFake(client).moveMessage("INBOX", 42, "Gespeichert"),
      /Server refused to move UID 42.*NOT moved/
    );
  });

  test("successful move resolves", async () => {
    const { client, calls } = fakeClient(baseBoxes());
    await connectFake(client).moveMessage("INBOX", 42, "Gespeichert");
    assert.deepEqual(calls.moves, [{ range: "42", dest: "Gespeichert" }]);
  });
});
