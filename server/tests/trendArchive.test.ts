import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildServer } from "../src/index.js";

test("Only an unscheduled todo idea can be archived; source comments are unchanged", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-idea-archive-"));
  const { app, db } = buildServer({
    dbPath: path.join(dir, "db.sqlite"), mediaDir: path.join(dir, "media"),
    enableCron: false, studioApiSecret: "archive-test-key",
  });
  const headers = { "x-studio-secret": "archive-test-key" };
  try {
    const comment = await app.inject({ method: "POST", url: "/api/comments", headers, payload: {
      channel_slug: "curionila-main", remote_comment_id: "archive-test-comment", text: "A test suggestion",
    } });
    assert.equal(comment.statusCode, 201);
    const promoted = await app.inject({ method: "POST", url: "/api/comments/" + comment.json().id + "/promote", headers });
    assert.equal(promoted.statusCode, 200);
    const idea = (await app.inject({ url: "/api/trends", headers })).json().find((row: any) => row.idea === "A test suggestion");
    const archive = "/api/trends/" + idea.id + "/archive";
    assert.equal((await app.inject({ method: "POST", url: archive })).statusCode, 401);
    db.prepare("UPDATE trend_ideas SET job_content_id='linked' WHERE id=?").run(idea.id);
    assert.equal((await app.inject({ method: "POST", url: archive, headers })).statusCode, 409);
    db.prepare("UPDATE trend_ideas SET job_content_id=NULL WHERE id=?").run(idea.id);
    assert.equal((await app.inject({ method: "POST", url: archive, headers })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/trends", headers })).json().some((row: any) => row.id === idea.id), false);
    assert.equal((await app.inject({ url: "/api/growth", headers })).json().trend_ideas.some((row: any) => row.id === idea.id), false);
    assert.equal((await app.inject({ url: "/api/comments", headers })).json()[0].text, "A test suggestion");
    assert.equal((db.prepare("SELECT status FROM trend_ideas WHERE id=?").get(idea.id) as any).status, "archived");
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
