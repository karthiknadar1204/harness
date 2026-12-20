import { afterAll, beforeAll, expect, test } from "bun:test";
import { deleteHistory, saveHistory } from "@repo/account-db/history";
import { migrateAccounts } from "@repo/account-db/migrations";
import {
  type HistoryUpload,
  historyBodyBytes,
  historyDetailSchema,
  historyListSchema,
  historyPageSize,
} from "@repo/contracts/history";
import { createApp } from "../src/app.ts";
import { listen } from "../src/listen.ts";
import { testAccounts } from "../testing/accounts.ts";
import { createTestDatabase } from "../testing/database.ts";

const database = await createTestDatabase();
const { db } = database;
const { auth, signIn, login } = await testAccounts(db, "http://localhost:3000");
const server = listen(createApp({ auth, db }), 0);
const url = `${server.url.origin}/v1/history`;
const first = "1".repeat(32);
const second = "2".repeat(32);
const third = "3".repeat(32);
type Account = Awaited<ReturnType<typeof signIn>>;

beforeAll(() => migrateAccounts(db));
afterAll(async () => {
  await server.stop(true);
  await database.close();
});

function share(): HistoryUpload {
  return {
    exportId: crypto.randomUUID(),
    revision: 1,
    messages: [
      { id: first, role: "user", text: "Only approved content [REDACTED]" },
      { id: second, role: "assistant", text: "Second result 100%_literal" },
    ],
  };
}

function credentials(account: Account) {
  return new Headers({
    authorization: `Bearer ${account.token}`,
    "X-Harness-Account": account.user.id,
  });
}

function send(headers: Headers, method: "POST" | "PUT", suffix: string, input: unknown) {
  const json = new Headers(headers);
  json.set("Content-Type", "application/json");
  return fetch(`${url}/${suffix}`, { method, headers: json, body: JSON.stringify(input) });
}

function put(headers: Headers, upload: HistoryUpload) {
  return send(headers, "PUT", upload.exportId, upload);
}

function remove(headers: Headers, { exportId, revision }: HistoryUpload) {
  return fetch(`${url}/${exportId}?revision=${revision}`, { method: "DELETE", headers });
}

function download(headers: Headers, exportId: string, selection: object) {
  return send(headers, "POST", `${exportId}/download`, selection);
}

async function detail(headers: Headers, id: string) {
  const response = await fetch(`${url}/${id}`, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return historyDetailSchema.parse(await response.json());
}

async function list(headers: Headers, query: string) {
  const response = await fetch(`${url}?${query}`, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return historyListSchema.parse(await response.json());
}

test("all history routes require a live session, and uploads bind the intended account", async () => {
  const owner = await signIn("history-session");
  const copy = share();
  const { exportId } = copy;
  const json = { format: "json", revision: 1 };
  const none = new Headers();
  for (const response of await Promise.all([
    fetch(url),
    fetch(`${url}/${exportId}`),
    put(none, copy),
    remove(none, copy),
    download(none, exportId, json),
  ])) {
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toContain("no-store");
  }
  expect((await put(owner.headers, copy)).status).toBe(403);
  for (const source of [null, "https://other.example"]) {
    const browser = new Headers(owner.headers);
    browser.set("X-Harness-Account", owner.user.id);
    if (source) browser.set("Origin", source);
    else browser.delete("Origin");
    expect((await put(browser, copy)).status).toBe(403);
    expect((await remove(browser, copy)).status).toBe(403);
    expect((await download(browser, exportId, json)).status).toBe(403);
  }
  const mixed = credentials(owner);
  mixed.set("X-Harness-Account", "another-user");
  for (const response of await Promise.all([
    fetch(url, { headers: mixed }),
    fetch(`${url}/${exportId}`, { headers: mixed }),
    put(mixed, copy),
    remove(mixed, copy),
    download(mixed, exportId, json),
  ]))
    expect(response.status).toBe(403);
  const headers = credentials(owner);
  expect((await put(headers, copy)).status).toBe(200);
  const signedOut = await fetch(`${server.url.origin}/api/auth/sign-out`, {
    method: "POST",
    headers,
  });
  expect(signedOut.status).toBe(200);
  expect((await put(headers, copy)).status).toBe(401);
  const stale = { userId: owner.user.id, sessionId: owner.session.id };
  expect(await saveHistory(db, stale, { ...copy, revision: 2 })).toBe("unauthorized");
  expect(await deleteHistory(db, stale, copy)).toBe("unauthorized");
  expect((await detail((await login(owner.user.id)).headers, exportId)).revision).toBe(1);
});

test("private fields, secrets, invalid text and ambiguous inputs never enter history", async () => {
  const headers = credentials(await signIn("history-validation"));
  const copy = share();
  const { exportId } = copy;
  const visible = { id: first, role: "user", text: "approved" };
  for (const messages of [
    [],
    [visible, visible],
    [{ ...visible, role: "system" }],
    [{ ...visible, role: "tool" }],
    [{ ...visible, logs: [] }],
    [{ ...visible, id: "local-key" }],
    ...[
      "API_KEY=private-value",
      "Bearer sample",
      "/Users/private/file",
      "diff --git a/name b/name",
      "<review_packet>details",
      "hidden\u200btext",
      "bad\0content",
    ].map((text) => [{ ...visible, text }]),
  ]) {
    const res = await send(headers, "PUT", exportId, { ...copy, messages });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_request" });
  }
  expect((await send(headers, "PUT", exportId, { ...copy, prompt: "hidden" })).status).toBe(400);
  expect((await send(headers, "PUT", exportId, share())).status).toBe(400);
  expect((await send(headers, "PUT", exportId, { ...copy, revision: 0 })).status).toBe(400);
  expect(
    (await send(headers, "PUT", exportId, { extra: "x".repeat(historyBodyBytes) })).status,
  ).toBe(413);
  expect((await fetch(`${url}/${exportId}`, { method: "PUT", headers, body: "{}" })).status).toBe(
    415,
  );
  for (const query of [
    "q=a&q=b",
    "userId=another",
    "offset=-1",
    "offset=1.5",
    "offset=1&offset=1",
    "q=%00",
    `q=${"x".repeat(121)}`,
  ]) {
    expect((await fetch(`${url}?${query}`, { headers })).status).toBe(400);
  }
  for (const query of [
    "",
    "revision=1&revision=2",
    "revision=0",
    "revision=1e1",
    "revision=2147483648",
  ]) {
    expect((await fetch(`${url}/${exportId}?${query}`, { method: "DELETE", headers })).status).toBe(
      400,
    );
  }
  expect((await list(headers, "")).items).toEqual([]);
});

test("cross-account reads, search, download, replacement and deletion are isolated even when IDs coincide", async () => {
  const owner = credentials(await signIn("history-owner"));
  const other = credentials(await signIn("history-other"));
  const copy = share();
  const { exportId } = copy;
  expect((await put(owner, copy)).status).toBe(200);
  expect((await fetch(`${url}/${exportId}`, { headers: other })).status).toBe(404);
  expect((await list(other, "q=approved")).items).toEqual([]);
  expect((await download(other, exportId, { format: "md", revision: 1 })).status).toBe(404);
  expect((await remove(other, copy)).status).toBe(404);
  expect((await put(other, { ...copy, revision: 2 })).status).toBe(409);
  const independent: HistoryUpload = {
    ...copy,
    messages: [{ id: first, role: "user", text: "different account" }],
  };
  expect((await put(other, independent)).status).toBe(200);
  expect((await detail(owner, exportId)).messages).toEqual(copy.messages);
  expect((await detail(other, exportId)).messages).toEqual(independent.messages);
  expect((await list(other, "q=approved")).items).toEqual([]);
  expect((await list(owner, "q=different")).items).toEqual([]);
  expect((await remove(other, copy)).status).toBe(204);
  expect((await detail(owner, exportId)).messages).toEqual(copy.messages);
});

test("concurrent retries write one ordered copy, replace by revision and cannot resurrect deleted data", async () => {
  const owner = await signIn("history-race");
  const headers = credentials(owner);
  const other = credentials(await login(owner.user.id));
  const copy = share();
  const { exportId, revision } = copy;
  const uploads = await Promise.all(
    Array.from({ length: 8 }, (_, i) => put(i % 2 ? headers : other, copy)),
  );
  for (const res of uploads) {
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exportId, revision });
  }
  const original = await detail(headers, exportId);
  expect(original.messages).toEqual(copy.messages);
  expect((await put(other, copy)).status).toBe(200);
  expect(await detail(headers, exportId)).toEqual(original);
  expect((await list(headers, "")).items).toHaveLength(1);
  expect((await put(other, { ...copy, messages: [...copy.messages].reverse() })).status).toBe(409);
  expect((await put(headers, { ...copy, revision: 3 })).status).toBe(409);
  const next: HistoryUpload = {
    ...copy,
    revision: 2,
    messages: [{ id: first, role: "user", text: "revised" }],
  };
  const alternate: HistoryUpload = {
    ...copy,
    revision: 2,
    messages: [{ id: third, role: "assistant", text: "other revision" }],
  };
  const versions = await Promise.all([put(headers, next), put(other, alternate)]);
  expect(versions.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = versions[0].ok ? next : alternate;
  expect((await detail(headers, exportId)).messages).toEqual(winner.messages);
  expect((await list(other, "q=approved")).items).toEqual([]);
  expect((await put(other, copy)).status).toBe(409);
  expect((await remove(headers, copy)).status).toBe(409);
  expect((await download(headers, exportId, { revision: 1, format: "json" })).status).toBe(409);
  const [deletion, replay] = await Promise.all([remove(headers, winner), put(other, winner)]);
  expect(deletion.status).toBe(204);
  expect((await remove(other, winner)).status).toBe(204);
  expect((await remove(headers, copy)).status).toBe(409);
  expect([200, 410]).toContain(replay.status);
  for (const version of [1, 2, 3]) {
    expect((await put(other, { ...winner, revision: version })).status).toBe(410);
  }
  expect((await fetch(`${url}/${exportId}`, { headers })).status).toBe(404);
  expect((await download(headers, exportId, { revision: 2, format: "md" })).status).toBe(404);
  expect(await list(other, "")).toEqual({ items: [], nextOffset: null });
  const empty = await db.$client.query(
    "SELECT 1 FROM history_messages WHERE user_id=$1 AND export_id=$2",
    [owner.user.id, exportId],
  );
  expect(empty.rowCount).toBe(0);
  const markers = await db.$client.query(
    "SELECT digest,revision,deleted_at IS NOT NULL AS deleted FROM history_transcripts WHERE user_id=$1 AND export_id=$2",
    [owner.user.id, exportId],
  );
  expect(markers.rows).toEqual([{ digest: null, revision: 2, deleted: true }]);
});

test("search matches literal text across messages with stable pages and bounded previews", async () => {
  const headers = credentials(await signIn("history-search"));
  const copy = share();
  expect((await put(headers, copy)).status).toBe(200);
  const wide: HistoryUpload = {
    ...share(),
    messages: [{ id: third, role: "assistant", text: `x${"🍐".repeat(260)}` }],
  };
  expect((await put(headers, wide)).status).toBe(200);
  for (let n = 0; n < historyPageSize; n++) {
    const entry = share();
    entry.messages = [{ id: first, role: "user", text: `Page ${n} 100XYliteral` }];
    expect((await put(headers, entry)).status).toBe(200);
  }
  const matching = await list(headers, "q=100%25_LiTeRaL");
  expect(matching.items).toHaveLength(1);
  expect(matching.items[0]).toMatchObject({
    exportId: copy.exportId,
    messageCount: 2,
    preview: "Second result 100%_literal",
  });
  const page = await list(headers, "");
  expect(page.items).toHaveLength(historyPageSize);
  expect(page.nextOffset).toBe(historyPageSize);
  const last = await list(headers, `offset=${page.nextOffset}`);
  expect(last.items).toHaveLength(2);
  expect(last.nextOffset).toBeNull();
  const all = [...page.items, ...last.items];
  expect(new Set(all.map((row) => row.exportId)).size).toBe(historyPageSize + 2);
  const preview = all.find((row) => row.exportId === wide.exportId)?.preview;
  expect(preview?.isWellFormed()).toBe(true);
  expect(preview?.length).toBeLessThanOrEqual(240);
});

test("attachments preserve transcript order and refuse stale, duplicate or missing selections", async () => {
  const user = await signIn("history-download");
  const headers = credentials(user);
  const message = "## user heading\n<video>\n```\n[link](relative.md)";
  const copy = share();
  copy.messages.push({ id: third, role: "assistant", text: message });
  const { exportId, revision } = copy;
  expect((await put(headers, copy)).status).toBe(200);
  for (const messageIds of [[], [first, first], [first, "0".repeat(32)], ["invalid"]]) {
    expect(
      (await download(headers, exportId, { format: "json", revision, messageIds })).status,
    ).toBe(400);
  }
  expect((await download(headers, exportId, { format: "html", revision })).status).toBe(400);
  const complete = await download(headers, exportId, { format: "json", revision });
  expect(await complete.json()).toEqual(await detail(headers, exportId));
  for (const format of ["md", "json"]) {
    const result = await download(headers, exportId, {
      format,
      revision,
      messageIds: [third, first],
    });
    expect(result.status).toBe(200);
    expect(result.headers.get("Content-Disposition")).toBe(
      `attachment; filename="harness-${exportId}-r1.${format}"`,
    );
    expect(result.headers.get("Content-Type")).toContain(
      format === "md" ? "text/markdown" : "application/json",
    );
    expect(result.headers.get("Cache-Control")).toContain("no-store");
    expect(result.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(result.headers.get("Content-Security-Policy")).toContain("sandbox");
    const contents = await result.text();
    expect(contents).not.toContain("Second result");
    expect(contents).not.toContain(user.user.id);
    expect(contents.indexOf("Only approved")).toBeLessThan(contents.indexOf("user heading"));
    if (format === "md") expect(contents).toContain(message.replace(/^/gm, "    "));
    else
      expect(historyDetailSchema.parse(JSON.parse(contents)).messages).toEqual(
        copy.messages.filter((row) => row.id !== second),
      );
  }
});
