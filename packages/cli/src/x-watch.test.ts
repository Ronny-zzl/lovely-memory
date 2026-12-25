import { describe, expect, it } from "vitest";
import { Song, type ResolvedEvent } from "@lovely-memory/core";
import type { CollectedTweet } from "./tweet-match.ts";
import { postText } from "./x-api.ts";
import { decide, pendingEvents, prune, subscribeEvents, watchEnd } from "./x-watch.ts";

const ev = (id: number, date: string, start: string, title: string): ResolvedEvent => ({
  id,
  date,
  start,
  title,
  types: ["taiban"],
  performers: [],
  members: [],
  membersSource: "assumed",
  partialLineup: false,
});
const jst = (s: string) => new Date(`${s}:00+09:00`);
const tw = (id: string, at: string, text: string): CollectedTweet => ({
  id,
  url: `https://x.com/taiyototsukiyo/status/${id}`,
  time: jst(at).toISOString(),
  text,
});
const songs = ["宣言前夜", "対戦ありがとうございました", "もしも", "君宛て紙ヒコーキ", "ラブリィフェリス"].map((title, i) =>
  Song.parse({ id: `s${i}`, title }),
);

const events = [ev(1, "2026-11-18", "19:00", "#ﾆｷﾌﾟﾚ「セイエン。」2026.11.18"), ev(2, "2026-11-19", "19:00", "次の日のライブ")];
const SETLIST =
  "#ﾆｷﾌﾟﾚ『セイエン。』 セトリ📣\n\nM1_ 宣言前夜\n作詞：中村彼方\n\nM2_ 対戦ありがとうございました\n\nM3_ もしも\n\n #太陽月夜";

const run = (tweets: CollectedTweet[], opts: { has?: number[]; own?: number[]; handled?: string[] } = {}) =>
  decide({
    tweets,
    events,
    songs,
    artistName: "太陽と踊れ月夜に唄え",
    hasSetlist: (id) => (opts.has ?? []).includes(id),
    ownImport: (id) => (opts.own ?? []).includes(id),
    handled: new Set(opts.handled),
  });

describe("pendingEvents", () => {
  it("waits from the start time until 02:00 the next day, only for events whose setlist is not settled", () => {
    const at = (now: string, has: number[] = []) => pendingEvents(events, (id) => has.includes(id), jst(now)).map((e) => e.id);
    expect(at("2026-11-18T18:59")).toEqual([]);
    expect(at("2026-11-18T19:00")).toEqual([1]);
    expect(at("2026-11-19T02:00")).toEqual([1]);
    expect(at("2026-11-19T02:01")).toEqual([]);
    expect(at("2026-11-18T22:00", [1])).toEqual([]);
  });

  it("waits at least MIN_WATCH_HOURS for late shows and covers all-day festivals", () => {
    const late = ev(3, "2026-11-20", "23:30", "深夜のライブ");
    expect(watchEnd(late).toISOString()).toBe(jst("2026-11-21T03:30").toISOString());
    const fes = ev(4, "2026-11-20", "08:00", "朝から夜までのフェス");
    expect(pendingEvents([fes], () => false, jst("2026-11-20T21:30")).map((e) => e.id)).toEqual([4]);
  });

  it("opens the webhook subscription 24 hours before the start, and closes it with the watch", () => {
    const at = (now: string, has: number[] = []) => subscribeEvents(events, (id) => has.includes(id), jst(now)).map((e) => e.id);
    expect(at("2026-11-17T18:59")).toEqual([]);
    expect(at("2026-11-17T19:00")).toEqual([1]);
    expect(at("2026-11-18T22:00")).toEqual([1, 2]);
    expect(at("2026-11-18T22:00", [1])).toEqual([2]);
    expect(at("2026-11-19T02:01")).toEqual([2]);
    expect(at("2026-11-20T02:01")).toEqual([]);
  });
});

describe("decide", () => {
  const first = tw("100", "2026-11-18T21:55", SETLIST);
  const cont = tw("101", "2026-11-18T21:56", "M4_ 君宛て紙ヒコーキ\nM5_ ラブリィフェリス");

  it("imports a setlist announcement right away", () => {
    const [d] = run([first]);
    expect(d).toMatchObject({ kind: "import", key: "100@100", event: { id: 1 }, update: false });
    if (d?.kind !== "import") throw new Error();
    expect(d.setlist).toMatchObject({
      event: 1,
      source: "https://x.com/taiyototsukiyo/status/100",
      items: ["宣言前夜", "対戦ありがとうございました", "もしも"],
    });
  });

  it("re-imports its own import when a thread continuation arrives", () => {
    const [d] = run([first, cont], { has: [1], own: [1], handled: ["100@100"] });
    expect(d).toMatchObject({ kind: "import", key: "100@101", update: true });
    if (d?.kind !== "import") throw new Error();
    expect(d.setlist.items).toHaveLength(5);
  });

  it("does not overwrite setlists entered or edited by hand", () => {
    expect(run([first, cont], { has: [1], handled: ["100@100"] })).toEqual([
      { kind: "ignore", key: "100@101", reason: "1 はセトリ登録済み" },
    ]);
  });

  it("does not repeat handled posts", () => {
    expect(run([first], { handled: ["100@100"] })).toEqual([]);
  });

  it("reports unknown songs instead of importing", () => {
    const [d] = run([tw("100", "2026-11-18T21:55", `${SETLIST}\nM4_ 知らない新曲`)]);
    expect(d).toMatchObject({ kind: "unknown-songs", unknown: ["知らない新曲"] });
  });

  it("ignores numbered lists that are not setlist announcements", () => {
    expect(run([tw("100", "2026-11-18T21:55", "NEW EP 収録曲\nM1_ 宣言前夜\nM2_ もしも")])).toEqual([]);
  });

  it("imports an announcement without a セトリ heading when it starts with the event name", () => {
    const xmas = ev(
      5,
      "2026-12-25",
      "18:00",
      "【12/25】『ArcJewelクリスマスLIVE 2026 -NIGHT公演：Happy Merry Christmas☆-in池袋harevutai』",
    );
    const text = "ArcJewelクリスマスLIVE 2026\n\nM1_ 宣言前夜\n作詞・作曲：前山田健一\n\nM2_ もしも\n作詞・作曲・編曲：Akki\n\n#太陽月夜";
    const out = decide({
      tweets: [tw("200", "2026-12-25T21:15", text)],
      events: [xmas],
      songs,
      artistName: "太陽と踊れ月夜に唄え",
      hasSetlist: () => false,
      ownImport: () => false,
      handled: new Set(),
    });
    expect(out.map((d) => [d.kind, "event" in d ? d.event.id : undefined])).toEqual([["import", 5]]);
  });
});

describe("x-api helpers", () => {
  it("prefers the long-post text, unescapes entities and drops t.co links", () => {
    const text = postText({
      id: "1",
      created_at: "",
      text: "short… https://t.co/abc",
      note_tweet: { text: "M1_ A&amp;B &lt;3 https://t.co/xyz\nM2_ C" },
    });
    expect(text).toBe("M1_ A&B <3\nM2_ C");
  });

  it("prunes old posts", () => {
    expect(prune([tw("1", "2026-11-17T09:00", "a"), tw("2", "2026-11-18T09:00", "b")], jst("2026-11-18T22:00")).map((t) => t.id)).toEqual([
      "2",
    ]);
  });
});
