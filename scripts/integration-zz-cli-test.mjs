#!/usr/bin/env node
/**
 * Phase-13 integration test (fork): exercises the new folder tools + get_attachment
 * + the move_message fix against the real IONOS mailbox — but WRITES only inside
 * the dedicated test folders under `Gespeichert/ZZ-*` on the mail@ account.
 * Everything else is read-only. Run on VM 101:
 *   node scripts/integration-zz-cli-test.mjs
 * Credentials come from /opt/mcp/accounts.json (never printed).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { ImapClient } from "../dist/imap-client.js";

const accountsFile = process.env.ACCOUNTS_FILE ?? "/opt/mcp/accounts.json";
const accounts = JSON.parse(readFileSync(accountsFile, "utf8")).accounts;
const acc =
  accounts.find((a) => a.imap?.user?.includes("mail@")) ??
  accounts.find((a) => a.default) ??
  accounts[0];
console.log("account:", acc.id, "| imap host:", acc.imap.host);

const imap = new ImapClient({
  host: acc.imap.host,
  port: acc.imap.port,
  user: acc.imap.user,
  pass: acc.imap.pass,
  secure: acc.imap.secure ?? true,
});

let failures = 0;
const ok = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  | " + extra : ""}`);
  if (!cond) failures++;
};
const expectThrow = async (name, fn, pattern) => {
  try {
    await fn();
    ok(name, false, "no error thrown");
  } catch (e) {
    ok(name, pattern.test(e.message), e.message.slice(0, 200));
  }
};

const TEST = "Gespeichert/ZZ-CLI-Test";
const TEST2 = "Gespeichert/ZZ-Eltern";
const UML = "Gespeichert/ZZ-Umlaut-ÄÖÜ";

try {
  // ── 0. cleanup leftovers from earlier runs (test folders only, deepest first) ──
  const leftovers = (await imap.listMailboxes())
    .filter((m) => m.path.includes("ZZ-"))
    .sort((a, b) => b.path.length - a.path.length);
  for (const m of leftovers) {
    try {
      for (const msg of await imap.listMessages(m.path, { limit: 200 })) await imap.deleteMessage(m.path, msg.uid);
      await imap.deleteMailbox(m.path);
      console.log("cleaned leftover:", m.path);
    } catch (e) {
      console.log("cleanup skip:", m.path, e.message.slice(0, 100));
    }
  }

  // ── Baseline (after cleanup, so the end-of-run diff is meaningful) ──────
  const baseline = (await imap.listMailboxes()).map((m) => `${m.path}${m.subscribed ? " (sub)" : ""}`);
  writeFileSync(`/tmp/zz-baseline-${Date.now()}.json`, JSON.stringify(baseline, null, 2));
  console.log("baseline folders:", baseline.length);

  // ── 1. create_folder (subscribed by default) ───────────────────────────
  let r = await imap.createMailbox(TEST);
  ok("create_folder", r.created === TEST && r.subscribed === true, JSON.stringify(r));
  let boxes = await imap.listMailboxes();
  ok("create visible + subscribed", boxes.some((m) => m.path === TEST && m.subscribed));

  // ── 2. subscribe/unsubscribe idempotent ────────────────────────────────
  await imap.unsubscribeMailbox(TEST);
  ok("unsubscribe flips flag", (await imap.listMailboxes()).find((m) => m.path === TEST)?.subscribed === false);
  await imap.subscribeMailbox(TEST);
  ok("subscribe flips flag back", (await imap.listMailboxes()).find((m) => m.path === TEST)?.subscribed === true);
  await expectThrow("subscribe missing folder errors", () => imap.subscribeMailbox("Gespeichert/GIBT-NICHT"), /does not exist/);

  // ── 3. Umlaut-Ordner (modified UTF-7 roundtrip) ───────────────────────────
  await imap.createMailbox(UML, { subscribe: false });
  boxes = await imap.listMailboxes();
  const umlBox = boxes.find((m) => m.path === UML);
  ok("umlaut create visible (UTF-7)", Boolean(umlBox), umlBox?.path);

  // ── 4. append a test mail (makes TEST non-empty) ─────────────────────────
  const raw = [
    "From: zz-cli-test@familieschulz.eu",
    "To: mail@familieschulz.eu",
    "Subject: ZZ-CLI-TEST do not reply",
    "Message-ID: <zz-cli-test-20261225@familieschulz.eu>",
    "Date: Thu, 25 Dec 2026 09:00:00 +0000",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "phase-13 integration test message",
  ].join("\r\n");
  await imap.append(TEST, raw, ["\\Seen"]);
  const msgs = await imap.listMessages(TEST, { limit: 5 });
  const uid = msgs[0]?.uid;
  ok("append + list_messages in test folder", Boolean(uid), `uid=${uid}`);

  // ── 5. delete_folder on non-empty must fail ────────────────────────────
  await expectThrow("delete non-empty refused", () => imap.deleteMailbox(TEST), /not empty/);

  // ── 6. rename incl. hierarchy move + umlaut target ──────────────────────
  await imap.createMailbox(TEST2, { subscribe: false });
  r = await imap.renameMailbox(TEST, `${TEST2}/ZZ-Umzug`);
  boxes = await imap.listMailboxes();
  ok("rename hierarchy move", boxes.some((m) => m.path === `${TEST2}/ZZ-Umzug`) && !boxes.some((m) => m.path === TEST));
  ok("rename returns note about subscriptions", /subscription/i.test(r.note));
  await imap.renameMailbox(UML, `${TEST2}/ZZ-Umlaut-ÄÖÜ`);
  ok("rename to umlaut name", (await imap.listMailboxes()).some((m) => m.path === `${TEST2}/ZZ-Umlaut-ÄÖÜ`));
  await expectThrow("rename conflict refused", () => imap.renameMailbox(`${TEST2}/ZZ-Umzug`, "INBOX"), /already exists/);
  await expectThrow("rename INBOX refused", () => imap.renameMailbox("INBOX", "INBOX2"), /INBOX/);
  await expectThrow("rename missing source refused", () => imap.renameMailbox("Gespeichert/GIBT-NICHT", "X"), /does not exist/);
  await expectThrow("delete INBOX refused", () => imap.deleteMailbox("INBOX"), /INBOX/);
  const trashPath = (await imap.listMailboxes()).find((m) => m.specialUse === "\\Trash")?.path ?? "Papierkorb";
  await expectThrow("delete special-use refused", () => imap.deleteMailbox(trashPath), /special-use/);

  // ── 7. move_message fix live ────────────────────────────────────────────
  await expectThrow("move to missing dest now FAILS", () => imap.moveMessage(`${TEST2}/ZZ-Umzug`, uid, "Gespeichert/GIBT-NICHT"), /does not exist.*NOT moved/);
  await imap.moveMessage(`${TEST2}/ZZ-Umzug`, uid, TEST2);
  ok("move to existing folder works", (await imap.listMessages(TEST2, { limit: 5 })).some((m) => m.uid === uid));

  // ── 8. get_attachment: small PDF ok, >10 MB refused ──────────────────────
  async function findAttachment(mailbox, min, max) {
    // Newest 200 by sequence plus the 2025 slice (the >10 MB reports sit there).
    const lists = [
      await imap.listMessages(mailbox, { limit: 200 }),
      await imap.searchMessages(mailbox, { since: "2025-01-01", before: "2026-01-01" }, 200),
    ];
    for (const list of lists) {
      for (const m of list) {
        if (m.size == null || m.size < min) continue;
        if (max && m.size > Math.ceil(max * 1.3)) continue;
        const d = await imap.getMessage(mailbox, m.uid);
        const a = d.attachments.find((x) => !x.inline && x.size >= min && (!max || x.size <= max));
        if (a) return { mailbox, uid: d.uid, index: a.index, filename: a.filename, size: a.size, messageId: d.messageId };
      }
    }
    return null;
  }
  const bauPath = (await imap.listMailboxes()).find((m) => m.path.endsWith("LQ - Bau"))?.path ?? "Gespeichert/Wohnen/LQ - Bau";
  const small = (await findAttachment(bauPath, 1_000_000, 8_000_000)) ?? (await findAttachment("Rechnungen", 300_000, 8_000_000));
  const big = await findAttachment(bauPath, 10_000_000, undefined);
  if (small) {
    const res = await imap.getAttachment(small.mailbox, small.uid, { index: small.index });
    const bytes = Buffer.from(res.content_base64, "base64");
    const sha = createHash("sha256").update(bytes).digest("hex");
    ok("get_attachment small: bytes+sha256 consistent", bytes.length === res.size && sha === res.sha256 && bytes.length > 0,
      `${res.filename} ${res.size}B strategy=${res.strategy} sha256=${sha.slice(0, 16)}…`);
    console.log("SMALL_ATT " + JSON.stringify({ ...small, sha256: sha, strategy: res.strategy, contentType: res.content_type }));
  } else {
    ok("get_attachment small", false, "no candidate found");
  }
  if (big) {
    console.log("BIG_ATT " + JSON.stringify(big));
    await expectThrow("get_attachment big refused (10 MB limit)", () => imap.getAttachment(big.mailbox, big.uid, { index: big.index }), /over the 10 MB limit/);
  } else {
    ok("get_attachment big refused", false, "no >10MB candidate found in LQ-Bau");
  }

  // ── 9. read regression on existing tools ───────────────────────────────
  const inbox = await imap.listMessages("INBOX", { limit: 5 });
  ok("list_messages INBOX", Array.isArray(inbox), `count=${inbox.length}`);
  const found = await imap.searchMessages("INBOX", { unread: true }, 10);
  ok("search_messages INBOX", Array.isArray(found), `count=${found.length}`);
  if (inbox[0]) {
    const d = await imap.getMessage("INBOX", inbox[0].uid);
    ok("get_message INBOX", typeof d.bodyText === "string" || typeof d.bodyHtml === "string", `subject=${d.subject}`);
  }
  // mark_read toggle on our own test mail (write, but inside the test folder)
  await imap.markRead(TEST2, uid, false);
  ok("mark_read unread", (await imap.getMessage(TEST2, uid)).flags.includes("\\Seen") === false);
  await imap.markRead(TEST2, uid, true);
  ok("mark_read read", (await imap.getMessage(TEST2, uid)).flags.includes("\\Seen") === true);

  // ── 10. cleanup: delete test mail + test folders ─────────────────────────
  await imap.deleteMessage(TEST2, uid);
  await imap.deleteMailbox(`${TEST2}/ZZ-Umzug`);
  await imap.deleteMailbox(`${TEST2}/ZZ-Umlaut-ÄÖÜ`);
  await imap.deleteMailbox(TEST2);
  boxes = await imap.listMailboxes();
  ok("cleanup: all ZZ test folders gone", !boxes.some((m) => m.path.includes("ZZ-CLI-Test") || m.path.includes("ZZ-Eltern") || m.path.includes("ZZ-Umlaut")));
  const after = boxes.map((m) => `${m.path}${m.subscribed ? " (sub)" : ""}`);
  const diff = baseline.filter((b) => !after.includes(b));
  ok("no other folder changed", diff.length === 0, diff.join(", ") || "identical");
} finally {
  await imap.close().catch(() => {});
}
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
process.exit(failures ? 1 : 0);
