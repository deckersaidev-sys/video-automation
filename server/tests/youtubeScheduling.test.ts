import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { google } from "googleapis";
import Fastify from "fastify";
import { installYouTubeScheduling } from "../src/services/youtubeScheduling.js";
import { encryptToken } from "../src/services/oauthMonitor.js";
import { buildServer } from "../src/index.js";

test("Native YouTube scheduling is authenticated, owner-verified, private until the exact date, and never fans out", async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"studio-native-schedule-"));
  const { app, db, configs }=buildServer({dbPath:path.join(dir,"db.sqlite"),mediaDir:path.join(dir,"media"),
    studioApiSecret:"native-test-auth",tokenEncryptionKey:"",enableCron:false,dryRun:false});
  const slug="a-little-forward";
  const owned=configs.channelsFile.channels[slug].youtube_channel_id;
  const headers={"x-studio-secret":"native-test-auth"};
  const starts=new Date(Date.now()+4*86400000);
  starts.setUTCHours(18,0,0,0);
  const day=starts.toISOString().slice(0,10);
  const when=starts.toISOString();
  const earlier=new Date(starts.getTime()-86400000).toISOString();
  const external={id:"aaaaaaaaaaa",snippet:{channelId:owned,title:"An external appointment"},
    status:{privacyStatus:"private",publishAt:earlier,uploadStatus:"processed"}};
  let accountId=owned, inserts=0, mediaReads=0;
  let failInsert=false;
  let created: any;
  t.mock.method(google,"youtube",(() => ({
    channels:{list:async()=>({data:{items:[{id:accountId,snippet:{title:"A Little Forward"},contentDetails:{relatedPlaylists:{uploads:"fixture"}}}]}})},
    playlistItems:{list:async()=>({data:{items:[{contentDetails:{videoId:"aaaaaaaaaaa"}}]}})},
    videos:{
      list:async (p:any)=>({data:{items:[...p.id.includes(external.id)?[external]:[], ...created && p.id.includes(created.id)?[created]:[]]}}),
      insert:async (p:any, network:any)=>{
        inserts++;
        assert.equal(network.retry,false);
        for await(const chunk of p.media.body) mediaReads+=chunk.length;
        if(failInsert) throw new Error("Unknown upload outcome");
        assert.equal(p.requestBody.status.privacyStatus,"private");
        assert.equal(p.requestBody.status.publishAt,when);
        assert.equal(p.requestBody.status.selfDeclaredMadeForKids,false);
        assert.equal(p.requestBody.status.containsSyntheticMedia,true);
        created={id:"bbbbbbbbbbb",snippet:{channelId:owned,title:p.requestBody.snippet.title},status:p.requestBody.status};
        return {data:{id:created.id}};
      }
    }
  })) as typeof google.youtube);
  async function submit(values: {date?:string,file?:string,auth?:boolean,qa?:boolean}={}) {
    const form=new FormData();
    form.set("channel",slug); form.set("title","Two lights along the hill");
    form.set("description","An original fable"); form.set("format","short"); form.set("synthetic","yes");
    if(values.qa!==false) form.set("qa","true");
    form.set("publish_at",values.date||when);
    form.append("video",new Blob([values.file||"0000ftypisomfakemp4"],{type:"video/mp4"}),"test.mp4");
    const req=new Request("https://example.test",{method:"POST",body:form});
    return app.inject({method:"POST",url:"/api/youtube-schedule",headers:{...(values.auth===false?{}:headers),"content-type":req.headers.get("content-type")!},
      payload:Buffer.from(await req.arrayBuffer())});
  }
  try {
    assert.equal((await submit({auth:false})).statusCode,401);
    assert.equal((await submit()).statusCode,409);
    db.prepare("UPDATE oauth_tokens SET status='connected',remote_account_id=?,access_token_enc='fixture' WHERE account_key=?")
      .run(owned,slug+":youtube");
    assert.equal((await submit({qa:false})).statusCode,400);
    assert.equal((await submit({file:"not a video file!"})).statusCode,400);
    accountId="UCaaaaaaaaaaaaaaaaaaaaaa";
    assert.equal((await submit()).statusCode,409);
    accountId=owned;
    const list=await app.inject({url:"/api/youtube-schedule?channel="+slug,headers});
    assert.equal(list.statusCode,200,list.body);
    assert.deepEqual(list.json().videos.map((v:any)=>[v.remote_id,v.source]),[[external.id,"YouTube"]]);
    assert.equal((await submit({date:earlier})).statusCode,409);
    const ok=await submit();
    assert.equal(ok.statusCode,201,ok.body);
    assert.equal(ok.json().verified,true);
    assert.equal(ok.json().remote_id,"bbbbbbbbbbb");
    assert.equal(ok.json().publish_at,when);
    assert.equal(inserts,1);
    assert.equal(mediaReads,"0000ftypisomfakemp4".length);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scheduled_posts").get()?.n,0);
    assert.equal((await submit()).statusCode,409);
    assert.equal(db.prepare("SELECT state FROM youtube_native_schedule WHERE publish_day=?").get(day)?.state,"scheduled");
    const withNew=await app.inject({url:"/api/youtube-schedule?channel="+slug,headers});
    assert.deepEqual(withNew.json().videos.map((v:any)=>[v.remote_id,v.source]),[[external.id,"YouTube"],["bbbbbbbbbbb","Vantalume"]]);
    failInsert=true;
    const next=new Date(starts.getTime()+86400000).toISOString();
    const lost=await submit({date:next,file:"0000ftypisomanother"});
    assert.equal(lost.statusCode,202,lost.body);
    assert.equal(lost.json().verified,false);
    assert.equal((await submit({date:next,file:"0000ftypisomanother"})).statusCode,409);
    assert.equal(inserts,2);
  } finally {
    await app.close();
    fs.rmSync(dir,{force:true,recursive:true});
  }
});



test("Native Bluesky opt-in verifies exact identity, dedupes, and only posts after YouTube confirms public", async () => {
  const d=fs.mkdtempSync(path.join(os.tmpdir(),"studio-native-bluesky-"));
  const built=buildServer({dbPath:path.join(d,"db.sqlite"),mediaDir:path.join(d,"media"), studioApiSecret:"test-auth",
    tokenEncryptionKey:"test-key",enableCron:false,dryRun:false});
  const { db, configs, env } = built;
  const shareApp=Fastify();
  const slug="a-little-forward";
  const owner=configs.channelsFile.channels[slug].youtube_channel_id!;
  const when="2030-01-03T18:00:00.000Z";
  const remoteId="fixtureid01";
  const did="did:plc:verified";
  let posts=0;
  let publicState="private";
  let actualVideoOwner=owner;
  const fakeYT = {
    channels:{list:async()=>({data:{items:[{id:owner,snippet:{title:"A Little Forward"}}]}})},
    videos:{list:async()=>({data:{items:[{id:remoteId, snippet:{channelId:actualVideoOwner,title:"Kindness in the rain"},
      status:{privacyStatus:publicState,publishAt:when,uploadStatus:"processed"}}]}})},
  };
  const run = installYouTubeScheduling(shareApp,db,configs,env,() => fakeYT as never, async params => {
    posts++;
    assert.equal(params.expectedDid,did);
    assert.equal(params.youtubeUrl,"https://youtu.be/"+remoteId);
    assert.equal(params.appPassword,"mock-password");
    return {ok:true,liveUrl:"https://bsky.app/profile/curio3dlab.bsky.social/post/confirmed"};
  });
  db.prepare("UPDATE oauth_tokens SET status='connected',remote_account_id=?,access_token_enc='test' WHERE account_key=?")
    .run(owner,slug+":youtube");
  db.prepare("UPDATE oauth_tokens SET provider='bluesky',status='connected',remote_account_id=?,remote_account_name='curio3dlab.bsky.social',scopes='verified_app_password',access_token_enc=? WHERE account_key='hub:bluesky'")
    .run(did,encryptToken("mock-password","test-key"));
  db.prepare("INSERT INTO youtube_native_schedule(channel_slug,title,format,publish_at,publish_day,video_sha,state,remote_id,created_at) VALUES(?,?,?,?,?,?,'scheduled',?,?)")
    .run(slug,"Kindness in the rain","short",when,when.slice(0,10),"native-hash",remoteId,when);
  const route="/api/youtube-schedule/bluesky";
  const submit=(patch:Record<string,unknown>={})=>shareApp.inject({method:"POST",url:route,payload:{channel:slug,remote_id:remoteId,confirm:true,...patch}});
  try {
    assert.equal((await submit({confirm:false})).statusCode,400);
    assert.equal((await submit({channel:"maestro-nilo"})).statusCode,404);
    actualVideoOwner="UCaaaaaaaaaaaaaaaaaaaaaa";
    assert.equal((await submit()).statusCode,409);
    actualVideoOwner=owner;
    const queued=await submit();
    assert.equal(queued.statusCode,201,queued.body);
    assert.equal((await submit()).statusCode,409);
    await run(new Date("2030-01-03T17:56:00Z"));
    await run(new Date("2030-01-03T18:01:00Z"));
    assert.equal(posts,0);
    publicState="public";
    actualVideoOwner="UCaaaaaaaaaaaaaaaaaaaaaa";
    await run(new Date("2030-01-03T18:12:00Z"));
    assert.equal(posts,0);
    actualVideoOwner=owner;
    await Promise.all([run(new Date("2030-01-03T18:23:00Z")), run(new Date("2030-01-03T18:23:00Z"))]);
    await run(new Date("2030-01-03T18:39:00Z"));
    assert.equal(posts,1);
    const q=await shareApp.inject({url:route});
    assert.equal(q.json().records[0].state,"posted");
    assert.equal((await shareApp.inject({method:"DELETE",url:route+"/"+remoteId})).statusCode,409);
  } finally {await shareApp.close(); await built.app.close(); fs.rmSync(d,{force:true,recursive:true});}
});
