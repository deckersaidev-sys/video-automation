import assert from "node:assert/strict";
import test from "node:test";
import { getEnvConfig, loadConfigs } from "../src/config.js";
import { openDatabase, setGlobalPause, getGlobalPause } from "../src/db/database.js";
import { channelGrowthScorecards } from "../src/services/growthManager.js";
import { createYouTubeAnalyticsCollector, youtubeAnalyticsStatus, youtubeOwnerAnalytics } from "../src/services/youtubeAnalytics.js";

test("automatic YouTube analytics only records due public owned videos; dedupes and separates owner reporting", async () => {
  const configs = loadConfigs();
  const db = openDatabase(":memory:", configs);
  const slug = "curionila-main";
  const remote = configs.channelsFile.channels[slug].youtube_channel_id;
  const published = Date.parse("2026-12-10T18:00:00Z");
  const hour = 3_600_000;
  let now = published + 24.5 * hour;
  const ids = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd", "eeeeeeeeeee", "fffffffffff"];
  let playlists = 0;
  let ownerCalls = 0;
  try {
    setGlobalPause(db, true);
    db.prepare("UPDATE oauth_tokens SET status='connected',remote_account_id=? WHERE account_key=?").run(remote, slug + ":youtube");
    const job = db.prepare("INSERT INTO jobs(content_id,channel_slug,language,title,video_url,video_sha256,script_sha256,created_at,updated_at) VALUES(?,?,'es','fixture','https://example.com/test.mp4','fixture1','fixture2','now','now')").run("assigned", slug);
    db.prepare("INSERT INTO scheduled_posts(job_id,content_id,channel_slug,platform,publish_at,state,remote_post_id,created_at,updated_at) VALUES(?,? ,?,'youtube','now','published',?,'now','now')")
      .run(job.lastInsertRowid, "assigned", slug, ids[0]);
    db.prepare("INSERT INTO experiments_log(experiment_id,arm,job_id,content_id,channel_slug,title,created_at,updated_at) VALUES('MAIN-C1','A',?,? ,?,'fixture','now','now')")
      .run(job.lastInsertRowid, "assigned", slug);
    const stamp = new Date(published).toISOString();
    const collector = createYouTubeAnalyticsCollector(db, configs, getEnvConfig(), {
      now: () => now,
      client: () => ({
        playlistItems: { list: async ({ pageToken }: { pageToken?: string }) => {
          playlists++;
          return { data: { items: (pageToken ? ids.slice(3) : ids.slice(0, 3))
            .map(videoId => ({ contentDetails: { videoId, videoPublishedAt: videoId === ids[5] ? new Date(published - 14 * hour).toISOString() : stamp } })),
            nextPageToken: pageToken ? undefined : "next" } };
        } },
        videos: { list: async ({ id }: { id: string[] }) => ({ data: { items: id.map(videoId => ({
          id: videoId,
          snippet: { channelId: videoId === ids[3] ? "not-ours" : remote, publishedAt: stamp, liveBroadcastContent: "none" },
          status: { privacyStatus: videoId === ids[2] ? "private" : "public" },
          statistics: { viewCount: videoId === ids[4] ? undefined : videoId === ids[1] ? "0" : "127" },
        })) } }) },
      } as never),
      ownerClient: () => ({ query: async ({ ids }: { ids: string }) => {
        ownerCalls++;
        assert.equal(ids, "channel==" + remote);
        return { data: { columnHeaders: [{ name: "subscribersGained" }, { name: "averageViewPercentage" }], rows: [[0, 51.5]] } };
      } } as never),
    });
    const first = await collector();
    assert.equal(first.report?.saved, 2);
    assert.equal(playlists, 2);
    assert.equal((await collector()).cached, true);
    assert.equal(getGlobalPause(db), true);
    assert.deepEqual(db.prepare("SELECT content_id, views, source FROM analytics_snapshots ORDER BY content_id").all().map(row => Object.values(row)),
      [["assigned",127,"youtube_public"],["youtube:" + ids[1],0,"youtube_public"]]);
    const score = channelGrowthScorecards(db, configs)["24h"].find(row => row.channel_slug === slug)!;
    assert.deepEqual([score.videos,score.views,score.subs_gained,score.avg_pct_viewed],[2,127,null,null]);
    assert.deepEqual(youtubeOwnerAnalytics(db,configs).map(row=>[row.status,row.subs_gained,row.avg_pct_viewed]), [["ok",0,51.5]]);
    now += hour;
    assert.equal((await collector()).report?.saved, 0);
    assert.equal(ownerCalls, 1);
    now = published + 48.5 * hour;
    assert.equal((await collector()).report?.saved, 2);
    assert.equal(db.prepare("SELECT views_48h FROM experiments_log WHERE content_id='assigned'").get()?.views_48h,127);
    now = published + 185 * hour;
    assert.equal((await collector()).report?.saved, 0);
    assert.equal(youtubeAnalyticsStatus(db)?.scanned,1);
  } finally { db.close(); }
});

