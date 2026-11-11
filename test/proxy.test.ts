// The proxy's own logic, tested apart from a server: what it is safe to insert
// into, and where the insertion goes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";

import {
  insertBeforeClosingBody,
  controlForms,
  readJsonBody,
  MAX_REQUEST_BODY_BYTES,
  RequestBodyTooLargeError,
} from "../src/proxy.ts";

test("a request body over the limit is refused, and names the limit", async () => {
  const body = JSON.stringify({ model: "m", prompt: "x".repeat(4096) });
  const req = makeRequest(body);
  await assert.rejects(
    () => readJsonBody(req, 1024),
    (err: unknown) =>
      err instanceof RequestBodyTooLargeError &&
      err.maxBytes === 1024 &&
      /exceeds 1024 bytes/.test((err as Error).message),
  );
});

test("a request body under the limit is read whole", async () => {
  const text = "x".repeat(50_000);
  const req = makeRequest(JSON.stringify({ model: "m", prompt: text }));
  const parsed = (await readJsonBody(req)) as { prompt: string };
  assert.equal(parsed.prompt.length, 50_000);
});

test("the accepted request body limit is 100 MB", () => {
  // A large-context prompt is ordinary use here. The limit is a memory bound, not
  // a statement about what an engine can hold.
  assert.equal(MAX_REQUEST_BODY_BYTES, 100 * 1024 * 1024);
});

function makeRequest(body: string): IncomingMessage {
  const req = new PassThrough() as unknown as IncomingMessage;
  // readBodyText iterates the request; a PassThrough is the same shape.
  (req as unknown as PassThrough).end(body);
  return req;
}

test("the block goes before the closing body tag", () => {
  const out = insertBeforeClosingBody("<html><body><p>hi</p></body></html>", "<b>X</b>");
  assert.equal(out, "<html><body><p>hi</p><b>X</b></body></html>");
});

test("a page with no closing body tag is left alone", () => {
  // A fragment, an error page, or a page cut off. Adding a tag to it would make
  // a document the engine never sent.
  assert.equal(insertBeforeClosingBody("<div>partial</div>", "<b>X</b>"), null);
  assert.equal(insertBeforeClosingBody("<body><p>unclosed", "<b>X</b>"), null);
});

test("the tag is matched regardless of case or spacing", () => {
  for (const page of ["<body></BODY>", "<body></body >", "<body></Body\t>"]) {
    const out = insertBeforeClosingBody(page, "<b>X</b>");
    assert.ok(out !== null && out.includes("<b>X</b>"), `must match ${page}`);
  }
});

test("a page with no body tag but an html tag still gets the block", () => {
  // Single-page app templates sometimes omit </body>. The document still ends, so
  // inserting before </html> is the same act.
  const page = "<!doctype html><html><head></head><div id=root></div></html>";
  const out = insertBeforeClosingBody(page, "<b>X</b>")!;
  assert.ok(out !== undefined && out.includes("<b>X</b></html>"));
});

test("a page that mentions the tag inside a script still gets the block in the document", () => {
  // The last occurrence is the real end of the document. The first is a string in
  // a script, and inserting there would put the block inside the script.
  const page = '<body><script>document.write("</body>");</script></body>';
  const out = insertBeforeClosingBody(page, "<b>X</b>")!;
  const at = out.indexOf("<b>X</b>");
  assert.ok(at > out.indexOf("</script>"), "the block belongs after the script, not inside it");
});

test("the controls are plain forms", () => {
  // A page may send a Content-Security-Policy that refuses inline scripts and
  // inline styles. Forms with a method and an action are not affected.
  const html = controlForms(true);
  assert.ok(!html.includes("<script"), "no script");
  assert.ok(!html.includes("style="), "no inline style");
  assert.match(html, /<form method="post" action="\/loader\/unload">/);
  assert.match(html, /<form method="post" action="\/loader\/stop">/);
  // The third control reaches the loader's own page. A GET form, so it renders as
  // a button like the others without carrying any style of its own.
  assert.match(html, /<form method="get" action="\/loader\/status">/);
});

test("an engine that cannot unload its model is not offered an unload button", () => {
  const html = controlForms(false);
  assert.ok(!html.includes("/loader/unload"));
  assert.match(html, /action="\/loader\/stop"/, "stopping is always possible");
});
