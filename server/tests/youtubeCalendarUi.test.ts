import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

test("The native calendar keeps confirmed bookings separate from upload, joins channel schedules, and reports incomplete coverage", async () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /Confirmed YouTube bookings/);
  assert.match(html, /Vantalume worker queue/);
  assert.match(html, /Schedule through Vantalume/);
  assert.match(html, /id="studio-upload-channel"/);
  assert.match(html, /name="qa"[^>]+required/);

  const script = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const dom = new Map<string, {value:string; innerHTML:string; textContent:string; hidden:boolean; disabled:boolean}>();
  const el = (id: string) => {
    if (!dom.has(id)) dom.set(id, {value:"",innerHTML:"",textContent:"",hidden:false,disabled:false});
    return dom.get(id)!;
  };
  const channels = [{slug:"maestro",brand_name:"Maestro Nilo"}, {slug:"curio",brand_name:"CurioNila"}, {slug:"off",brand_name:"Unlinked channel"}];
  const results = {
    maestro: {channel:"Maestro Nilo",checked_at:"2026-12-13T20:00:00Z",capped:false,
      videos:[{title:"Fable <b>literal</b>",remote_id:"aaaaaaaaaaa",source:"YouTube",publish_at:"2026-12-14T20:00:00Z"}]},
    curio: {channel:"CurioNila",checked_at:"2026-12-13T20:01:00Z",capped:true,
      videos:[{title:"July booking",remote_id:"bbbbbbbbbbb",source:"Vantalume",publish_at:"2027-07-04T15:30:00Z"}]},
  };
  const calls: string[] = [];
  const c = vm.createContext({URL, AbortSignal, testChannels:channels, document:{ getElementById:el, addEventListener(){} },
    localStorage:{getItem:()=>""}, fetch:async (url:string, opts:RequestInit) => {
      assert.equal(opts.method, undefined);
      calls.push(url);
      const slug = new URL(url, "https://example.test").searchParams.get("channel");
      const entry = slug ? results[slug as keyof typeof results] : undefined;
      return {status:entry?200:409, ok:!!entry, json:async () => entry || {error:"Connect the exact YouTube channel under Channels & OAuth first."}};
    }
  });
  vm.runInContext(script, c);
  await vm.runInContext("state.channels=testChannels; loadNativeYouTubeSchedule()", c);
  assert.equal(calls.length, 3);
  const status = el("native-yt-status").textContent;
  const rows = el("native-yt-list").innerHTML;
  assert.match(status, /2 confirmed bookings across 2\/3 channels checked/);
  assert.match(status, /Last checked/);
  assert.match(rows, /Maestro Nilo/);
  assert.match(rows, /Fable &lt;b&gt;literal&lt;\/b&gt;/);
  assert.match(rows, /studio.youtube.com\/video\/aaaaaaaaaaa\/edit/);
  assert.match(rows, /16:30 BST/);
  assert.match(rows, /15:30 UTC/);
  assert.ok(rows.indexOf("Fable") < rows.indexOf("July booking"));
  assert.match(el("native-yt-coverage").innerHTML, /Unlinked channel/);
  assert.match(el("native-yt-coverage").innerHTML, /not counted as empty/);
  assert.match(el("native-yt-coverage").innerHTML, /100 videos on: CurioNila/);
  el("native-yt-channel").value="off";
  vm.runInContext("renderNativeYouTubeSchedule()", c);
  assert.match(el("native-yt-status").textContent, /No verified YouTube schedule/);
  assert.equal(el("native-yt-list").innerHTML,"");
  el("native-yt-channel").value="maestro";
  vm.runInContext("renderNativeYouTubeSchedule()", c);
  assert.match(el("native-yt-list").innerHTML, /Fable/);
  assert.doesNotMatch(el("native-yt-list").innerHTML, /July booking/);
  assert.equal(el("native-yt-coverage").hidden,true);
  assert.equal(calls.length,3);
});
