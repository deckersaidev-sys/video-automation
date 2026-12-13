import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { google } from "googleapis";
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

