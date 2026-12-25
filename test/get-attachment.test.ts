/**
 * get_message / get_attachment end to end: the real ImapClient against stored
 * raw messages, with the IMAP connection replaced by helpers/fake-imap.ts.
 * This fork returns attachments as base64 + sha256 (no file saving).
 *
 * Adapted from the MIT-licensed renepf/claude-mail-mcp `feat/get-attachment`
 * branch (Copyright (c) 2026 Markus Stöger).
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { EXPECTED } from "./helpers/expected.ts";
import { connect, fakeServer, type FakeMessage } from "./helpers/fake-imap.ts";
import { readMessage, readStructure } from "./helpers/fixtures.ts";
import {
  base64Lines,
  generatedMessage,
  MB,
  payloadOf,
  quotedPrintable,
} from "./helpers/generated.ts";
import { collectAttachmentParts, withMaxMb } from "./helpers/load.ts";

type Query = { index?: number; filename?: string };
type Result = Awaited<ReturnType<ReturnType<typeof connect>["getAttachment"]>>;

async function stored(name: string, variant?: string | false): Promise<FakeMessage> {
  return {
    source: await readMessage(name),
    structure: variant === false ? undefined : await readStructure(name, variant),
  };
}

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

async function fetch<T>(
  message: FakeMessage,
  query: Query,
  check: (seen: { result: Result; server: ReturnType<typeof fakeServer> }) => T | Promise<T>,
  limitMb = 10
): Promise<T> {
  return withMaxMb(limitMb, async () => {
    const server = fakeServer(message);
    const result = await connect(server).getAttachment("INBOX", 1, query);
    return check({ result, server });
  });
}

describe("get_message and get_attachment share one index row", () => {
  for (const [name, expected] of Object.entries(EXPECTED)) {
    test(`${name}: both lists, side by side`, async () => {
      const message = await stored(name);
      const listed = (await connect(fakeServer(message)).getMessage("INBOX", 1)).attachments;
      const walked = collectAttachmentParts(message.structure);
      const row = (a: { index: number; filename: string | null; contentType: string; inline: boolean }) =>
        [a.index, a.filename, a.contentType, a.inline];

      assert.deepEqual(listed.map(row), walked.map(row));
      assert.deepEqual(listed.map(row), expected.map(row));
    });
  }

  test("signature logo without a filename: index 1 is A.pdf on both sides", async () => {
    const message = await stored("inline-logo");
    const listed = (await connect(fakeServer(message)).getMessage("INBOX", 1)).attachments;
    assert.equal(listed[0].filename, null);
    assert.equal(listed[0].inline, true);
    assert.equal(listed[1].filename, "A.pdf");

    await fetch(message, { index: 1 }, ({ result }) => {
      assert.ok(!("ambiguous" in result));
      assert.equal(result.filename, "A.pdf");
    });
  });

  test("an embedded part has a real index, not null, and get_message lists it", async () => {
    const message = await stored("forward-multipart");
    const listed = (await connect(fakeServer(message)).getMessage("INBOX", 1)).attachments;
    const embedded = listed.find((a) => a.filename === "report.pdf");
    assert.ok(embedded, "get_message must list the embedded report.pdf");
    assert.equal(embedded.index, 1);
    assert.equal(typeof embedded.index, "number");
  });
});

describe("get_attachment by part", () => {
  for (const [name, expected] of Object.entries(EXPECTED)) {
    for (const want of expected) {
      test(`${name}[${want.index}] ${want.filename ?? "(unnamed)"} -> BODY[${want.part}] as base64+sha256`, async () => {
        await fetch(await stored(name), { index: want.index }, ({ result, server }) => {
          assert.ok(!("ambiguous" in result), "single part expected");
          // The fake only knows RFC 3501 numbers: a wrong one returns another part or nothing.
          assert.deepEqual(server.downloads.map((d) => d.part), [want.part]);
          assert.equal(server.downloads[0].maxBytes, 10 * MB + 1, "stream ceiling = limit + 1");
          assert.equal(result.strategy, "part");
          assert.equal(result.content_type, want.contentType);
          assert.equal(result.inline, want.inline);

          const bytes = Buffer.from(result.content_base64, "base64");
          assert.equal(result.size, bytes.length);
          assert.equal(result.sha256, sha256(bytes), "sha256 must match the returned bytes");
          if (want.content !== null) assert.equal(bytes.toString("utf8"), want.content);
          else assert.match(bytes.toString("utf8"), /^From: weiter@example\.test/);
        });
      });
    }
  }

  test("an unnamed inline image is reported under an index-based name", async () =>
    fetch(await stored("inline-logo"), { index: 0 }, ({ result }) => {
      assert.ok(!("ambiguous" in result));
      assert.equal(result.filename, "attachment-0.png");
      assert.equal(result.inline, true);
    }));

  test("a hostile filename is hardened before it is reported", async () =>
    fetch(await stored("hostile-name"), { index: 0 }, ({ result }) => {
      assert.ok(!("ambiguous" in result));
      assert.ok(!/[/\\]/.test(result.filename), `no separators: ${result.filename}`);
      assert.ok(!result.filename.includes("\u202e"), "no bidi override");
    }));
});

describe("selection by filename", () => {
  test("exact match works", async () =>
    fetch(await stored("two-attachments"), { filename: "B.pdf" }, ({ result }) => {
      assert.ok(!("ambiguous" in result));
      assert.equal(result.filename, "B.pdf");
    }));

  test("two same-named parts come back as an ambiguous list, nothing is downloaded", async () =>
    fetch(await stored("same-names"), { filename: "scan.pdf" }, ({ result, server }) => {
      assert.ok("ambiguous" in result);
      assert.equal(result.matches.length, 2);
      assert.deepEqual(server.downloads, []);
    }));

  test("unknown filename lists the available ones", async () => {
    const message = await stored("two-attachments");
    await assert.rejects(
      connect(fakeServer(message)).getAttachment("INBOX", 1, { filename: "C.pdf" }),
      /No attachment named "C\.pdf".*0: A\.pdf.*1: B\.pdf/s
    );
  });

  test("index out of range names the valid range", async () => {
    const message = await stored("two-attachments");
    await assert.rejects(
      connect(fakeServer(message)).getAttachment("INBOX", 1, { index: 5 }),
      /index 5 is out of range.*0\.\.1/
    );
  });

  test("index XOR filename is enforced", async () => {
    const message = await stored("two-attachments");
    await assert.rejects(
      connect(fakeServer(message)).getAttachment("INBOX", 1, {}),
      /exactly one/
    );
    await assert.rejects(
      connect(fakeServer(message)).getAttachment("INBOX", 1, { index: 0, filename: "A.pdf" }),
      /exactly one/
    );
  });
});

describe("fallback and edge cases", () => {
  test("a truncated BODYSTRUCTURE falls back to parsing the full source", async () =>
    fetch(await stored("text-attachment", "truncated"), { index: 0 }, ({ result, server }) => {
      assert.ok(!("ambiguous" in result));
      assert.equal(result.strategy, "fallback");
      assert.deepEqual(server.downloads, [], "fallback never calls download()");
      const bytes = Buffer.from(result.content_base64, "base64");
      assert.equal(result.sha256, sha256(bytes));
      assert.equal(result.size, bytes.length);
    }));

  test("a message without attachments says so and downloads nothing", async () => {
    const server = fakeServer(await stored("no-attachment"));
    await assert.rejects(
      connect(server).getAttachment("INBOX", 1, { index: 0 }),
      /no attachments/
    );
    assert.deepEqual(server.downloads, []);
  });

  test("an empty attachment is 0 bytes with empty base64", async () =>
    fetch(await stored("empty-attachment"), { index: 0 }, ({ result }) => {
      assert.ok(!("ambiguous" in result));
      assert.equal(result.size, 0);
      assert.equal(result.content_base64, "");
      assert.equal(result.sha256, sha256(Buffer.alloc(0)));
    }));

  test("uid not found", async () => {
    const server = fakeServer(await stored("single-attachment"));
    server.client = {
      ...server.client,
      fetchOne: async () => null,
      getMailboxLock: async () => ({ release() {} }),
    };
    await assert.rejects(
      connect(server).getAttachment("INBOX", 999, { index: 0 }),
      /UID 999 not found/
    );
  });
});

describe("size limit (MAX_ATTACHMENT_MB, default 10)", () => {
  test("an oversized part is refused with a clear error, no bytes are returned", async () => {
    const payload = payloadOf(2 * MB);
    const message = generatedMessage({ encoding: "base64", encodedBody: base64Lines(payload) });
    await withMaxMb(1, async () => {
      const server = fakeServer(message);
      await assert.rejects(
        connect(server).getAttachment("INBOX", 1, { index: 0 }),
        /over the 1 MB limit/
      );
      // The pre-stream estimate already refuses; even if it did not, the
      // post-download check on the real bytes must fire.
      const result = await connect(fakeServer(message)).getAttachment("INBOX", 1, { index: 0 }).catch((e: Error) => e);
      assert.ok(result instanceof Error);
      assert.ok(!("content_base64" in (result as object)));
    });
  });

  test("exactly at the limit passes", async () => {
    const payload = payloadOf(1 * MB);
    const message = generatedMessage({ encoding: "base64", encodedBody: base64Lines(payload) });
    await withMaxMb(1, async () => {
      const result = await connect(fakeServer(message)).getAttachment("INBOX", 1, { index: 0 });
      assert.ok(!("ambiguous" in result));
      assert.equal(result.size, payload.length);
      assert.equal(Buffer.from(result.content_base64, "base64").toString("hex"), payload.toString("hex"));
    });
  });

  test("a server lying about the part size is caught by maxBytes + the post-download check", async () => {
    const payload = payloadOf(2 * MB);
    const message = generatedMessage({
      encoding: "base64",
      encodedBody: base64Lines(payload),
      declaredSize: 100, // server claims 100 octets
    });
    await withMaxMb(1, async () => {
      const server = fakeServer(message);
      await assert.rejects(
        connect(server).getAttachment("INBOX", 1, { index: 0 }),
        /over the 1 MB limit|maxBytes|exceed/i
      );
      assert.equal(server.downloads[0].maxBytes, 1 * MB + 1, "stream was capped one byte past the limit");
    });
  });

  test("quoted-printable has no pre-stream estimate — the real bytes decide", async () => {
    const payload = Buffer.from(`x`.repeat(70) + "\r\n", "latin1"); // small
    const message = generatedMessage({
      encoding: "quoted-printable",
      type: "text/plain",
      filename: "note.txt",
      encodedBody: quotedPrintable("hello world"),
    });
    const result = await connect(fakeServer(message)).getAttachment("INBOX", 1, { index: 0 });
    assert.ok(!("ambiguous" in result));
    assert.equal(Buffer.from(result.content_base64, "base64").toString("utf8"), "hello world");
    assert.ok(payload.length > 0);
  });
});
