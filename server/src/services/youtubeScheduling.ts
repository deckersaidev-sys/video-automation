import type { FastifyInstance } from "fastify";
import { google, type youtube_v3 } from "googleapis";
import { z } from "zod";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type { AppConfigs, EnvConfig } from "../config.js";
import { getGlobalPause, type AppDb } from "../db/database.js";
import { validateSlot } from "./slotGuard.js";
import { decryptToken } from "./oauthMonitor.js";
import { publishToBluesky } from "./publishers/bluesky.js";

const maxBytes = 75 * 1024 * 1024;
const opts = { timeout: 8500, retry: false };
const idPattern = /^[A-Za-z0-9_-]{11}$/;
const channelPattern = /^UC[A-Za-z0-9_-]{22}$/;
type Row = { remote_account_id: string; access_token_enc: string; refresh_token_enc: string; expires_at: string | null };
type YT = Pick<youtube_v3.Youtube, "channels" | "playlistItems" | "videos">;
class ExpectedError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const input = z.object({
  channel: z.string().min(1).max(80),
  title: z.string().trim().min(3).max(100).regex(/^[^<>\r\n]+$/),
  description: z.string().trim().max(4500).regex(/^[^<>]*$/),
  format: z.enum(["short", "long"]),
  publish_at: z.string().datetime({ offset: true }),
  qa: z.literal("true"),
  synthetic: z.enum(["yes", "no"]),
});

function getClient(token: Row, env: EnvConfig): YT {
  const oauth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
  const expiry = Date.parse(token.expires_at || "");
  oauth.setCredentials({
    access_token: decryptToken(token.access_token_enc, env.tokenEncryptionKey) || undefined,
    refresh_token: decryptToken(token.refresh_token_enc, env.tokenEncryptionKey) || undefined,
    expiry_date: Number.isFinite(expiry) ? expiry : undefined,
  });
  return google.youtube({ version: "v3", auth: oauth });
}

export function installYouTubeScheduling(app: FastifyInstance, db: AppDb, configs: AppConfigs, env: EnvConfig,
  client: (token: Row, env: EnvConfig) => YT = getClient, postShare = publishToBluesky) {
  db.exec("CREATE TABLE IF NOT EXISTS youtube_native_schedule (" +
    "id INTEGER PRIMARY KEY, channel_slug TEXT NOT NULL REFERENCES channels(slug), title TEXT NOT NULL, format TEXT NOT NULL," +
    "publish_at TEXT NOT NULL, publish_day TEXT NOT NULL, video_sha TEXT NOT NULL, state TEXT NOT NULL, remote_id TEXT, created_at TEXT NOT NULL," +
    "UNIQUE(channel_slug,video_sha), UNIQUE(channel_slug,publish_day))");
  db.exec(`CREATE TABLE IF NOT EXISTS youtube_native_bluesky_shares (
    remote_id TEXT PRIMARY KEY, native_id INTEGER NOT NULL UNIQUE REFERENCES youtube_native_schedule(id),
    channel_slug TEXT NOT NULL, channel_id TEXT NOT NULL, bluesky_did TEXT NOT NULL,
    publish_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'waiting', checked_at TEXT, live_url TEXT
  )`);
  type Share = { remote_id:string; native_id:number; channel_slug:string; channel_id:string;
    bluesky_did:string; publish_at:string; state:string; checked_at:string|null; live_url:string|null };
  type BskyToken = { remote_account_id:string; remote_account_name:string; access_token_enc:string };
  const sharedHandle = () => String(configs.channelsFile.shared_hubs.bluesky?.handle || "").trim().toLowerCase().replace(/^@/, "");
  function sharedToken() {
    const r = db.prepare(`SELECT remote_account_id,remote_account_name,access_token_enc FROM oauth_tokens
      WHERE account_key='hub:bluesky' AND provider='bluesky' AND status='connected' AND scopes='verified_app_password'`).get() as BskyToken | undefined;
    return r?.access_token_enc.startsWith("enc:v1:") && r.remote_account_id.startsWith("did:")
      && r.remote_account_name.toLowerCase() === sharedHandle() ? r : undefined;
  }
  const shares = db.prepare("SELECT * FROM youtube_native_bluesky_shares WHERE remote_id=?");
  const owners = db.prepare("SELECT remote_account_id,access_token_enc,refresh_token_enc,expires_at FROM oauth_tokens " +
    "WHERE provider='youtube' AND account_key=? AND status IN ('connected','expiring_soon')");
  const pending = db.prepare("SELECT id,channel_slug,title,format,publish_at,state,remote_id,created_at FROM youtube_native_schedule WHERE channel_slug=? ORDER BY id DESC LIMIT 40");
  const save = db.prepare("UPDATE youtube_native_schedule SET state=?,remote_id=COALESCE(?,remote_id) WHERE id=?");
  const checkPause = (slug: string) => {
    if (getGlobalPause(db) || Boolean(db.prepare("SELECT paused FROM channels WHERE slug=?").get(slug)?.paused))
      throw new ExpectedError(409, "Publishing is paused. The video was not sent.");
  };
  async function owner(slug: string) {
    if (!Object.hasOwn(configs.channelsFile.channels, slug)) throw new ExpectedError(404,"Unknown channel");
    const channel = configs.channelsFile.channels[slug];
    if (!channel.destinations.youtube) throw new ExpectedError(409,"No YouTube destination configured");
    const token = owners.get(slug + ":youtube") as Row | undefined;
    if (!token || !channelPattern.test(token.remote_account_id) ||
      (channel.youtube_channel_id && channel.youtube_channel_id !== token.remote_account_id))
      throw new ExpectedError(409, "Connect the exact YouTube channel under Channels & OAuth first.");
    const yt = client(token, env);
    const response = await yt.channels.list({ part: ["snippet","contentDetails"], mine: true, maxResults: 10 }, opts);
    if ((response.data.items?.length || 0) !== 1 || response.data.items?.[0]?.id !== token.remote_account_id)
      throw new ExpectedError(409,"The existing login did not verify this exact YouTube channel. No upload was sent.");
    return { yt, channel, connectedId: token.remote_account_id,
      name: response.data.items?.[0]?.snippet?.title || channel.brand_name,
      playlist: response.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads || "" };
  }

  function exactStatus(v: youtube_v3.Schema$Video | undefined, when: string) {
    return Boolean(v?.status?.privacyStatus === "private" && Date.parse(v.status?.publishAt || "") === Date.parse(when)
      && !["failed","rejected","deleted"].includes(v.status?.uploadStatus || ""));
  }

  async function listVideos(account: Awaited<ReturnType<typeof owner>>, ledgerIds: string[]) {
    if (!account.playlist) throw new ExpectedError(502,"YouTube did not return the uploads playlist. Can't verify existing posts.");
    // Cover recent uploads, including videos scheduled from YouTube Studio. Owned videos only.
    const ids = new Set(ledgerIds.filter(x => idPattern.test(x)));
    let pageToken: string | undefined;
    for (let n=0; n<2; n++) {
      const playlist = await account.yt.playlistItems.list({ part: ["contentDetails"], playlistId: account.playlist, maxResults: 50, pageToken }, opts);
      for (const i of playlist.data.items ?? []) {
        const videoId = i.contentDetails?.videoId;
        if (videoId && idPattern.test(videoId)) ids.add(videoId);
      }
      pageToken = playlist.data.nextPageToken || undefined;
      if (!pageToken) break;
    }
    const values = [...ids];
    const entries: youtube_v3.Schema$Video[] = [];
    for (let n=0; n<values.length; n+=50) {
      const response = await account.yt.videos.list({ part:["snippet","status"], id:values.slice(n,n+50) }, opts);
      entries.push(...(response.data.items ?? []).filter(v=>v.id && idPattern.test(v.id) && v.snippet?.channelId === account.connectedId));
    }
    return { entries, capped: Boolean(pageToken) };
  }

  type LedgerRow = {id:number; channel_slug:string; title:string; format:string; publish_at:string; remote_id:string|null; state:string; created_at:string};
  const sendError = (error: unknown, reply: import("fastify").FastifyReply) => {
    if (error instanceof ExpectedError) return reply.code(error.status).send({error:error.message});
    return reply.code(502).send({error:"Could not verify the channel or read its schedule from YouTube. Nothing was scheduled by this check."});
  };

  app.get("/api/youtube-schedule/bluesky", async (_req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!env.studioApiSecret) return reply.code(503).send({error:"Studio authentication is required."});
    const records = db.prepare(`SELECT s.remote_id,s.channel_slug,s.publish_at,s.state,s.checked_at,s.live_url,n.title
      FROM youtube_native_bluesky_shares s JOIN youtube_native_schedule n ON n.id=s.native_id
      ORDER BY s.publish_at DESC LIMIT 100`).all();
    return { handle: sharedHandle(), connected: Boolean(sharedToken()), records };
  });

  app.post("/api/youtube-schedule/bluesky", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!env.studioApiSecret || !env.tokenEncryptionKey || env.dryRun) return reply.code(503).send({error:"Live, authenticated Studio with token encryption is required."});
    const input = z.object({ remote_id:z.string().regex(idPattern), channel:z.string().min(1).max(80), confirm:z.literal(true) }).strict().safeParse(req.body);
    if (!input.success) return reply.code(400).send({error:"Select a confirmed native booking and explicitly confirm the shared Bluesky destination."});
    const { remote_id, channel } = input.data;
    const token = sharedToken();
    if (!token) return reply.code(409).send({error:"Connect the verified shared Bluesky account first."});
    const n = db.prepare("SELECT * FROM youtube_native_schedule WHERE remote_id=? AND channel_slug=? AND state IN ('scheduled','published')")
      .get(remote_id,channel) as LedgerRow | undefined;
    if (!n) return reply.code(404).send({error:"No confirmed Vantalume booking matches that channel and video."});
    const legacy = db.prepare(`SELECT 1 FROM scheduled_posts yt JOIN scheduled_posts bs ON yt.job_id=bs.job_id
      WHERE yt.platform='youtube' AND yt.remote_post_id=? AND bs.platform='bluesky'`).get(remote_id);
    if (legacy || shares.get(remote_id)) return reply.code(409).send({error:"A Studio Bluesky share for this video already exists. Check its status instead."});
    try {
      checkPause(channel);
      const o = await owner(channel);
      const result = await o.yt.videos.list({part:["snippet","status"],id:[remote_id]},opts);
      const v = result.data.items?.[0];
      if (result.data.items?.length !== 1 || v?.id !== remote_id || v.snippet?.channelId !== o.connectedId ||
          !(v.status?.privacyStatus === "public" || exactStatus(v,n.publish_at))) {
        return reply.code(409).send({error:"YouTube could not confirm this exact video and booking."});
      }
      const currentToken = sharedToken();
      if (currentToken?.remote_account_id !== token.remote_account_id) return reply.code(409).send({error:"Shared Bluesky identity changed. Review and try again."});
      checkPause(channel);
      const inserted = db.prepare(`INSERT OR IGNORE INTO youtube_native_bluesky_shares
        (remote_id,native_id,channel_slug,channel_id,bluesky_did,publish_at) VALUES (?,?,?,?,?,?)`)
        .run(remote_id,n.id,channel,o.connectedId,token.remote_account_id,n.publish_at);
      if (!inserted.changes) return reply.code(409).send({error:"A share for this video already exists."});
      return reply.code(201).send({ state:"waiting", remote_id, channel, handle:sharedHandle(), publish_no_earlier_than:n.publish_at });
    } catch (err) { return sendError(err,reply); }
  });

  app.delete("/api/youtube-schedule/bluesky/:id", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!env.studioApiSecret) return reply.code(503).send({error:"Studio authentication is required."});
    const id = (req.params as {id:string}).id;
    if (!idPattern.test(id)) return reply.code(400).send({error:"Invalid video ID."});
    const out = db.prepare("UPDATE youtube_native_bluesky_shares SET state='cancelled' WHERE remote_id=? AND state='waiting'").run(id);
    if (!out.changes) return reply.code(409).send({error:"Only shares that have not started can be cancelled."});
    return {state:"cancelled"};
  });

  async function runBlueskyShares(now = new Date()) {
    if (env.dryRun || !env.studioApiSecret || !env.tokenEncryptionKey || getGlobalPause(db)) return;
    const token = sharedToken();
    if (!token) return;
    const today = now.toISOString();
    const ago = new Date(now.getTime()-10*60_000).toISOString();
    // A stale sending row is intentionally never replayed: the remote result may be ambiguous.
    // Count prior claims to avoid a burst when cron triggers overlap.
    const claim = db.prepare(`UPDATE youtube_native_bluesky_shares SET state='sending',checked_at=?
      WHERE remote_id=? AND state='waiting' AND NOT EXISTS(
        SELECT 1 FROM youtube_native_bluesky_shares WHERE state IN ('sending','posted','review_required') AND checked_at>?)`);
    const candidates = db.prepare(`SELECT s.* FROM youtube_native_bluesky_shares s JOIN channels c ON c.slug=s.channel_slug
      WHERE s.state='waiting' AND c.paused=0 AND s.publish_at<=? AND (s.checked_at IS NULL OR s.checked_at<=?)
      ORDER BY s.publish_at LIMIT 4`).all(today,ago) as Share[];
    for (const s of candidates) {
      db.prepare("UPDATE youtube_native_bluesky_shares SET checked_at=? WHERE remote_id=? AND state='waiting'").run(today,s.remote_id);
      const update = db.prepare("UPDATE youtube_native_bluesky_shares SET state=?,live_url=? WHERE remote_id=? AND state=?");
      if (token.remote_account_id !== s.bluesky_did) { update.run("review_required",null,s.remote_id,"waiting"); continue; }
      try {
        const o = await owner(s.channel_slug);
        if (o.connectedId !== s.channel_id) { update.run("review_required",null,s.remote_id,"waiting"); continue; }
        const result = await o.yt.videos.list({part:["snippet","status"],id:[s.remote_id]},opts);
        const v = result.data.items?.[0];
        if (result.data.items?.length !== 1 || v?.id !== s.remote_id || v.snippet?.channelId !== s.channel_id ||
            v.status?.privacyStatus !== "public" || v.status?.uploadStatus !== "processed") {
          if (Date.parse(s.publish_at) < now.getTime()-48*60*60_000) update.run("review_required",null,s.remote_id,"waiting");
          continue;
        }
        checkPause(s.channel_slug);
        const current = sharedToken();
        if (current?.remote_account_id !== s.bluesky_did) continue;
        const appPassword = decryptToken(current.access_token_enc,env.tokenEncryptionKey);
        if (!claim.run(today,s.remote_id,ago).changes) return;
        try {
          const out = await postShare({handle:sharedHandle(),appPassword,expectedDid:s.bluesky_did,
            caption:v.snippet?.title || o.name, youtubeUrl:`https://youtu.be/${s.remote_id}`, dryRun:false, jobIdStr:s.remote_id});
          update.run(out.ok && out.liveUrl ? "posted" : "review_required",out.ok ? out.liveUrl || null : null,s.remote_id,"sending");
        } catch { update.run("review_required",null,s.remote_id,"sending"); }
        return;
      } catch { /* Read-only checks can try again on the next eligible tick. */ }
    }
  }

  app.get("/api/youtube-schedule", async (req,reply) => {
    reply.header("Cache-Control","private, no-store");
    if (!env.studioApiSecret) return reply.code(503).send({error:"Studio must be locked by a password first"});
    const slug = (req.query as {channel?:string}).channel || "";
    try {
      const account = await owner(slug);
      const ledger = pending.all(slug) as LedgerRow[];
      const { entries, capped } = await listVideos(account, ledger.flatMap(row=>row.remote_id ? [row.remote_id] : []));
      const byId = new Map(entries.map(v=>[v.id,v]));
      for (const row of ledger) {
        const v = byId.get(row.remote_id);
        if (!v) continue;
        const next = v.status?.privacyStatus === "public" ? "published" :
          exactStatus(v,row.publish_at) ? "scheduled" : "verify_on_youtube";
        if (row.state !== next) { save.run(next,null,row.id); row.state=next; }
      }
      const registered = (db.prepare("SELECT remote_post_id FROM scheduled_posts WHERE channel_slug=? AND platform='youtube' AND remote_post_id IS NOT NULL")
        .all(slug) as {remote_post_id:string}[]).map(x=>x.remote_post_id);
      const external = entries.flatMap(v=>v.status?.publishAt && exactStatus(v,v.status.publishAt) &&
          (!v.id || !registered.includes(v.id)) ? [{
        remote_id:v.id!, title:v.snippet?.title || "Untitled", publish_at:new Date(v.status.publishAt).toISOString(),
        state:"scheduled", source:ledger.some(r=>r.remote_id===v.id) ? "Vantalume" : "YouTube",
      }] : []).sort((a,b)=>a.publish_at.localeCompare(b.publish_at));
      return { channel:account.name, checked_at:new Date().toISOString(), capped, videos:external,
        studio_history:ledger.filter(r=> r.state!=="scheduled" || !external.some(v=>v.remote_id===r.remote_id)) };
    } catch(error) { return sendError(error,reply); }
  });

  app.post("/api/youtube-schedule", async (req,reply) => {
    reply.header("Cache-Control","private, no-store");
    if (!env.studioApiSecret || env.dryRun) return reply.code(503).send({error:"Live, password-protected Studio is required for scheduling"});
    if (!req.isMultipart()) return reply.code(415).send({error:"Upload one MP4 file using the form"});
    let tmp = "";
    let rowId: number | null = null;
    let observedId: string | null = null;
    try {
      const fields: Record<string,string> = Object.create(null);
      let staged = "", hash="", metadata: z.infer<typeof input> | null = null;
      for await (const part of req.parts({ limits: { files:1, fields:7, parts:8, fieldSize:10000, fileSize:maxBytes } })) {
        if (part.type === "field") {
          if (staged || typeof part.value !== "string" || Object.hasOwn(fields,part.fieldname))
            throw new ExpectedError(400,"Invalid upload form");
          fields[part.fieldname]=part.value;
        } else {
          const validated = input.safeParse(fields);
          if (!validated.success || part.fieldname !== "video" || !/\.mp4$/i.test(part.filename) || !["video/mp4","application/octet-stream"].includes(part.mimetype)) {
            part.file.resume();
            throw new ExpectedError(400,"Fill out the schedule, confirm video QA and attach one MP4.");
          }
          metadata=validated.data;
          checkPause(metadata.channel);
          if (!Object.hasOwn(configs.channelsFile.channels,metadata.channel)) { part.file.resume(); throw new ExpectedError(404,"Unknown channel"); }
          tmp=await mkdtemp(path.join(tmpdir(),"vantalume-yt-"));
          staged=path.join(tmp,"video.mp4");
          const digest=createHash("sha256");
          await pipeline(part.file,new Transform({transform(chunk,_encoding,callback) {digest.update(chunk);callback(null,chunk);}}),
            createWriteStream(staged,{flags:"wx",mode:0o600}));
          if (part.file.truncated) throw new ExpectedError(413,"Use an MP4 up to 75 MiB.");
          hash=digest.digest("hex");
        }
      }
      if (!metadata || !staged) throw new ExpectedError(400,"No MP4 was attached.");
      const hdr=await open(staged,"r");
      try {
        const bytes=Buffer.alloc(16);
        const read=await hdr.read(bytes,0,16,0);
        if (read.bytesRead<16 || bytes.toString("ascii",4,8)!=="ftyp")
          throw new ExpectedError(400,"The file is not a recognised MP4.");
      } finally {await hdr.close();}
      const when=new Date(metadata.publish_at);
      if (!Number.isFinite(when.getTime())||when.getTime()>Date.now()+90*86400000)
        throw new ExpectedError(400,"Choose a valid date within the next 90 days.");
      const iso=when.toISOString();
      const day=iso.slice(0,10);
      const account=await owner(metadata.channel);
      const guard=validateSlot(db,configs,{ channelSlug:metadata.channel,title:metadata.title,language:account.channel.language,format:metadata.format,publishAt:when });
      if (!guard.ok) throw new ExpectedError(409,guard.errors.join("; "));
      const old = db.prepare("SELECT 1 FROM youtube_native_schedule WHERE channel_slug=? AND (video_sha=? OR publish_day=?)");
      if (old.get(metadata.channel,hash,day)) throw new ExpectedError(409,"This file or a slot on that date is already recorded. Check the schedule before trying again.");
      const remote=await listVideos(account,[]);
      const clash=remote.entries.find(v=>v.status?.publishAt && v.status.publishAt.slice(0,10)===day && exactStatus(v,v.status.publishAt));
      if (clash) throw new ExpectedError(409,"YouTube already has a scheduled video on this channel on that UTC date.");
      checkPause(metadata.channel);
      if (when.getTime()-Date.now()<30*60_000) throw new ExpectedError(409,"Choose a later time; processing needs a buffer.");
      const saved=db.prepare("INSERT OR IGNORE INTO youtube_native_schedule(channel_slug,title,format,publish_at,publish_day,video_sha,state,created_at) " +
        "VALUES(?,?,?,?,?,?,'sending',?)").run(metadata.channel,metadata.title,metadata.format,iso,day,hash,new Date().toISOString());
      if (!saved.changes) throw new ExpectedError(409,"Already submitted. Check YouTube before retrying.");
      rowId=Number(saved.lastInsertRowid);
      const youtubeStatus: youtube_v3.Schema$VideoStatus & {containsSyntheticMedia:boolean} = {
        privacyStatus:"private",publishAt:iso,selfDeclaredMadeForKids:false,containsSyntheticMedia:metadata.synthetic==="yes",
      };
      const result=await account.yt.videos.insert({
        part:["snippet","status"], requestBody:{
          snippet:{title:metadata.title,description:metadata.description,categoryId:"27",defaultLanguage:account.channel.language},
          status:youtubeStatus,
        }, media:{mimeType:"video/mp4",body:createReadStream(staged)}
      }, { timeout:95_000,retry:false });
      if (result.data.id && idPattern.test(result.data.id)) observedId=result.data.id;
      save.run("verify_on_youtube",observedId,rowId);
      const check = observedId ? await account.yt.videos.list({part:["snippet","status"],id:[observedId]},opts) : null;
      const video = check?.data.items?.[0];
      if (!observedId || video?.id!==observedId || video?.snippet?.channelId!==account.connectedId || !exactStatus(video,iso)) {
        return reply.code(202).send({verified:false,remote_id:observedId,message:"Upload was submitted, but YouTube has not confirmed the exact schedule. Check YouTube before retrying."});
      }
      save.run("scheduled",observedId,rowId);
      return reply.code(201).send({ verified:true,channel:account.name,title:metadata.title,publish_at:iso,remote_id:observedId,warnings:guard.warnings });
    } catch(error) {
      if (rowId!==null) {
        save.run("verify_on_youtube",observedId,rowId);
        return reply.code(202).send({verified:false,remote_id:observedId,message:"YouTube did not confirm the outcome. Check YouTube Studio before uploading again."});
      }
      if ((error as {statusCode?:number}).statusCode===413) return reply.code(413).send({error:"Upload too large. Use an MP4 up to 75 MiB."});
      return sendError(error,reply);
    } finally {
      if (tmp) await rm(tmp,{recursive:true,force:true}).catch(()=>{});
    }
  });
  return runBlueskyShares;
}
