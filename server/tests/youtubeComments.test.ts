import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { google } from "googleapis";
import { buildServer } from "../src/index.js";

test("YouTube sync imports only public videos, deduplicates, and preserves reply drafts", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-youtube-comments-"));
  const { app, db, configs } = buildServer({
    dbPath: path.join(dir, "db.sqlite"), mediaDir: path.join(dir, "media"),
    enableCron: false, studioApiSecret: "test-comment-key",
  });
  const channelId = configs.channelsFile.channels["curionila-main"].youtube_channel_id || "UC0123456789012345678901";
  const url = "/api/comments/sync-youtube";
  const headers = { "x-studio-secret": "test-comment-key" };
  let calls = 0;
  try {
    assert.equal((await app.inject({ method: "POST", url })).statusCode, 401);
    db.prepare(`UPDATE oauth_tokens SET remote_account_id=?, access_token_enc='mock', status='connected'
      WHERE provider='youtube' AND account_key='curionila-main:youtube'`).run(channelId);
    db.prepare(`INSERT INTO comments_inbox (channel_slug, platform, remote_comment_id, author, text, reply_text, created_at)
      VALUES ('curionila-main','youtube','public-id','Viewer','Original','Saved draft','2026-12-01T12:00:00.000Z')`).run();
    const thread = (id: string, videoId: string) => ({ snippet: { topLevelComment: { id, snippet: {
      videoId, textDisplay: "Why does this happen?", authorDisplayName: "Viewer", publishedAt: "2026-12-05T10:00:00Z",
    } } } });
    t.mock.method(google, "youtube", (() => ({
      commentThreads: { list: async (params: any) => {
        calls++;
        assert.equal(params.allThreadsRelatedToChannelId, channelId);
        assert.equal(params.textFormat, "plainText");
        assert.equal(params.moderationStatus, "published");
        return params.pageToken
          ? { data: { items: [thread("new-id", "aaaaaaaaaaa")] } }
          : { data: { items: [thread("public-id", "aaaaaaaaaaa"), thread("private-id", "bbbbbbbbbbb")], nextPageToken: "continuation" } };
      } },
      videos: { list: async () => ({ data: { items: [
        { id: "aaaaaaaaaaa", snippet: { channelId, title: "The public video" }, status: { privacyStatus: "public" } },
        { id: "bbbbbbbbbbb", snippet: { channelId }, status: { privacyStatus: "private" } },
      ] } }) },
    })) as typeof google.youtube);
    const first = await app.inject({ method: "POST", url, headers });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().changed, 2);
    assert.equal(first.json().synced, 1);
    const next = await app.inject({ method: "POST", url, headers });
    assert.equal(next.json().cached, true);
    assert.equal(calls, 2);
    const inbox = (await app.inject({ url: "/api/comments", headers })).json();
    assert.equal(inbox.length, 2);
    assert.equal(inbox[0].remote_comment_id, "new-id");
    assert.equal(inbox[0].is_topic_request, 1);
    assert.equal(inbox[0].video_title, "The public video");
    const review = "/api/comments/" + inbox[0].id + "/review";
    assert.equal((await app.inject({ method: "PATCH", url: review, payload: { reviewed: true } })).statusCode, 401);
    assert.equal((await app.inject({ method: "PATCH", url: review, headers, payload: { reviewed: true } })).statusCode, 200);
    const reviewed = (await app.inject({ url: "/api/comments?channel=curionila-main&review=reviewed", headers })).json();
    assert.deepEqual(reviewed.map((row: any) => row.remote_comment_id), ["new-id"]);
    const pending = (await app.inject({ url: "/api/comments?channel=curionila-main&review=new", headers })).json();
    assert.deepEqual(pending.map((row: any) => row.remote_comment_id), ["public-id"]);
    assert.deepEqual((await app.inject({ url: "/api/comments?channel=curionila-pets", headers })).json(), []);
    assert.equal((await app.inject({ method: "PATCH", url: review, headers, payload: { reviewed: false } })).statusCode, 200);
    assert.deepEqual((await app.inject({ url: "/api/comments?review=reviewed", headers })).json(), []);
    assert.equal(inbox.find((row: any) => row.remote_comment_id === "public-id").reply_text, "Saved draft");
    assert.equal(inbox.find((row: any) => row.remote_comment_id === "public-id").text, "Why does this happen?");
    const add = db.prepare("INSERT INTO comments_inbox (channel_slug,platform,remote_comment_id,text,created_at) VALUES ('curionila-main','youtube',?,'Older fixture','2026-10-31T00:00:00.000Z')");
    for (let i = 0; i < 31; i++) add.run("older-" + i);
    const page1 = (await app.inject({ url: "/api/comments?channel=curionila-main&page=1", headers })).json();
    const page2 = (await app.inject({ url: "/api/comments?channel=curionila-main&page=2", headers })).json();
    assert.equal(page1.has_more, true);
    assert.equal(page1.rows.length, 30);
    assert.equal(page1.youtube_sync.changed, 2);
    assert.equal(page2.has_more, false);
    assert.equal(page2.rows.length, 3);
    assert.equal(new Set([...page1.rows, ...page2.rows].map((row: any) => row.id)).size, 33);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
