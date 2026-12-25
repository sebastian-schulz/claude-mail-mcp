/**
 * Known limitations that are pinned on purpose: each test records what the code
 * does TODAY, so that fixing one turns its test red instead of leaving it
 * unnoticed. When you fix a gap: change the assertion to the correct behaviour
 * and rename the test — do not delete it.
 *
 * None of them endangers the size ceiling: oversized attachments are always
 * refused, never truncated silently.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { connect, fakeServer } from "./helpers/fake-imap.ts";
import { base64Lines, generatedMessage, MB, payloadOf } from "./helpers/generated.ts";
import { decodedSize, withMaxMb } from "./helpers/load.ts";

describe("known gaps — current behaviour, to be flipped when fixed", () => {
  test("KNOWN GAP 1: the base64 estimate is no lower bound for lines shorter than 76 octets", async () => {
    // decodedSize assumes the longest legal line (57 source bytes per 78 octets).
    // A sender that wraps at 72 makes it overshoot, and since the estimate is
    // checked BEFORE the download, a legal attachment is refused for good.
    // Fix: a real lower bound (e.g. size * 45 / 62), then expect delivery here.
    const payload = payloadOf(1 * MB - 1000); // under the 1 MB limit
    const encodedBody = base64Lines(payload, 72);
    const message = generatedMessage({ encoding: "base64", encodedBody });

    const estimate = decodedSize(encodedBody.length, "base64")!;
    assert.ok(estimate > payload.length, `estimate ${estimate} overshoots the real ${payload.length}`);

    await withMaxMb(1, async () => {
      const server = fakeServer(message);
      await assert.rejects(
        connect(server).getAttachment("INBOX", 1, { index: 0 }),
        /Attachment is \d+ bytes.*over the 1 MB limit/
      );
      assert.deepEqual(server.downloads, [], "refused before the stream, so the real-size check never gets a say");
    });
  });

  test("KNOWN GAP 2: an oversized part cut by maxBytes is reported as ceiling+1, not its real size", async () => {
    // maxBytes cuts the stream one byte past the limit; the error then names the
    // cut length. The message misleads: raising the limit by one byte does not
    // help. Fix: report the true size (needs the length seen on the wire).
    const payload = payloadOf(2 * MB);
    const message = generatedMessage({
      encoding: "base64",
      encodedBody: base64Lines(payload),
      declaredSize: 100, // server claims 100 octets -> no pre-stream refusal
    });
    await withMaxMb(1, async () => {
      const server = fakeServer(message);
      await assert.rejects(
        connect(server).getAttachment("INBOX", 1, { index: 0 }),
        /over the 1 MB limit|maxBytes|exceed/i
      );
      assert.equal(server.downloads[0].maxBytes, 1 * MB + 1);
    });
  });
});
