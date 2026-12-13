import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { google } from "googleapis";
import { buildServer } from "../src/index.js";

test("Studio serves cached public YouTube metrics only behind authentication", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-youtube-stats-"));
  const { app, db, configs } = buildServer({
    dbPath: path.join(dir, "test.sqlite"), mediaDir: path.join(dir, "media"),
    enableCron: false, studioApiSecret: "test-read-key",
  });
  const url = "/api/channels/curionila-main/youtube-stats";
  const headers = { "x-studio-secret": "test-read-key" };
  const channelId = configs.channelsFile.channels["curionila-main"].youtube_channel_id || "UC0123456789012345678901";
  const calls: string[] = [];
  try {
    const locked = await app.inject({ url });
    assert.equal(locked.statusCode, 401);
    assert.equal((await app.inject({ url: "/api/channels/unknown/youtube-stats", headers })).statusCode, 404);
    db.prepare(`UPDATE oauth_tokens SET remote_account_id = ?, access_token_enc = 'fixture-token',
      expires_at = ?, status = 'connected' WHERE provider = 'youtube' AND account_key = 'curionila-main:youtube'`)
      .run(channelId, new Date(Date.now() + 3600000).toISOString());
    t.mock.method(google, "youtube", (() => ({
      channels: { list: async (params: any) => {
        calls.push("channel");
        assert.deepEqual(params.id, [channelId]);
        return { data: { items: [{ id: channelId, statistics: {
          subscriberCount: "0", videoCount: "8", viewCount: "400",
        }, contentDetails: { relatedPlaylists: { uploads: "fixture-uploads" } } }] } };
      } },
      playlistItems: { list: async () => {
        calls.push("playlist");
        return { data: { items: ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"].map(videoId => ({ contentDetails: { videoId } })) } };
      } },
      videos: { list: async () => {
        calls.push("video");
        return { data: { items: [
          { id: "ccccccccccc", snippet: { title: "Wrong channel", channelId: "UCwrong" }, status: { privacyStatus: "public" } },
          { id: "bbbbbbbbbbb", snippet: { title: "Private video", channelId }, status: { privacyStatus: "private" } },
          { id: "aaaaaaaaaaa", snippet: { title: "Public test", channelId }, status: { privacyStatus: "public" }, statistics: { viewCount: "0" } },
        ] } };
      } },
    })) as typeof google.youtube);
    const summary = await app.inject({ url, headers });
    assert.equal(summary.statusCode, 200);
    assert.equal(summary.headers["cache-control"], "private, no-store");
    assert.equal(summary.json().subscribers, "0");
    assert.equal(summary.json().uploads, "8");
    assert.equal(summary.json().views, "400");
    assert.equal(summary.json().videos, null);
    await app.inject({ url, headers });
    assert.deepEqual(calls, ["channel"]);
    const details = await app.inject({ url: url + "?videos=1", headers });
    assert.deepEqual(details.json().videos, [{ id: "aaaaaaaaaaa", title: "Public test", published_at: null, views: "0" }]);
    assert.deepEqual(calls, ["channel", "channel", "playlist", "video"]);
    assert.equal(details.body.includes("fixture-token"), false);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
