/**
 * 公式 X のポストからセトリを自動で取り込むときの判断（API やファイルに触れない部分）。
 */
import { findSong, isLiveEvent, looksLikeSetlistAnnouncement, type ResolvedEvent, type Setlist, type Song } from "@lovely-memory/core";
import { buildSetlist } from "./setlist-build.ts";
import { extractPosts, headerNamesEvent, matchPosts, toJst, type CollectedTweet, type SetlistPost } from "./tweet-match.ts";

/** セトリ告知を待つのは開演から翌日のこの時刻（JST）まで（朝から夜までの大型イベントもあるので「開演から N 時間」にしない） */
export const WATCH_UNTIL_NEXT_DAY = "02:00";
/** 開演が遅いイベントでも、開演からこの時間は待つ */
export const MIN_WATCH_HOURS = 4;
/** 開演時刻が無いイベントはこの時刻に始まったとみなす */
const DEFAULT_START = "10:00";
/**
 * Webhook の購読は開演のこの時間前から開いておく。
 * 購読を開くのは定期実行だけで、GitHub の schedule は 1 時間ごとの指定でも数時間空くことがあるため、
 * 開演後に開くのでは間に合わない（2026-11-21 は開演 7 時間後に開き、セトリ告知を Webhook で受け取れなかった）
 */
export const SUBSCRIBE_HOURS_BEFORE = 24;
/** キャッシュに残すポストの期間 */
export const KEEP_HOURS = 36;

export const startOf = (e: ResolvedEvent) => new Date(`${e.date}T${e.start ?? DEFAULT_START}:00+09:00`);

/** セトリ告知を待つ時間の終わり（翌日 02:00 JST。ただし開演から MIN_WATCH_HOURS は待つ） */
export function watchEnd(e: ResolvedEvent): Date {
  const next = new Date(`${e.date}T${WATCH_UNTIL_NEXT_DAY}:00+09:00`);
  next.setUTCDate(next.getUTCDate() + 1);
  return new Date(Math.max(next.getTime(), startOf(e).getTime() + MIN_WATCH_HOURS * 3_600_000));
}

/**
 * セトリ告知を待っているイベント（ライブで、開演から翌日 02:00 まで・セトリが確定していない）。
 * この間だけ X を読み、Webhook の購読も開いておく。
 * 自動で取り込んだだけのセトリは、続きのポストで更新するかもしれないので「確定」に含めない。
 */
export function pendingEvents(events: ResolvedEvent[], settled: (id: number) => boolean, now: Date, leadHours = 0): ResolvedEvent[] {
  return events.filter((e) => {
    if (!isLiveEvent(e) || settled(e.id)) return false;
    return startOf(e).getTime() - leadHours * 3_600_000 <= now.getTime() && now.getTime() <= watchEnd(e).getTime();
  });
}

/** Webhook の購読を開いておくイベント（開演の SUBSCRIBE_HOURS_BEFORE 前から、セトリを待ち終えるまで） */
export const subscribeEvents = (events: ResolvedEvent[], settled: (id: number) => boolean, now: Date) =>
  pendingEvents(events, settled, now, SUBSCRIBE_HOURS_BEFORE);

/** 告知の識別子。続きのポストが付くと最後のポストの id が変わるので、もう一度処理される */
export const postKey = (p: SetlistPost) => `${p.part ? `${p.id}#${p.part}` : p.id}@${p.tweets.at(-1)!.id}`;
/** postKey の先頭のポストの id */
export const keyPostId = (key: string) => key.split(/[#@]/)[0]!;

export type Decision =
  /** update: 前に自動で取り込んだセトリを、続きのポストを合わせたもので置き換える */
  | { kind: "import"; key: string; post: SetlistPost; event: ResolvedEvent; setlist: Setlist; warnings: string[]; update: boolean }
  /** 告知は見つかったが取り込めない（曲名が songs.json に無い） */
  | { kind: "unknown-songs"; key: string; post: SetlistPost; event: ResolvedEvent; unknown: string[] }
  /** 告知は見つかったがイベントを 1 つに絞れない（候補のうちセトリ待ちのもの） */
  | { kind: "ambiguous"; key: string; post: SetlistPost; candidates: ResolvedEvent[] }
  /** 処理済みにするだけ（既にセトリがある・対象外） */
  | { kind: "ignore"; key: string; reason: string };

/**
 * 集めたポストから、何を取り込むかを決める。
 * - 「セトリ」等の見出しがあるか、冒頭にイベント名がある告知だけを対象にする（リリース告知の収録曲一覧などを拾わない）
 * - 見つけたらすぐに取り込む。スレッドの続きが後から来たら、合わせたもので取り込み直す
 * - 既にセトリがあるイベントは上書きしない（手動で入れたもの・修正したものを優先）。
 *   例外は ownImport（自動で取り込んだまま、誰も手を加えていないもの）
 * - songs に無い曲があれば取り込まずに知らせる（新曲かどうかは人が判断する）
 */
export function decide(opts: {
  tweets: CollectedTweet[];
  events: ResolvedEvent[];
  songs: Song[];
  artistName: string;
  hasSetlist: (id: number) => boolean;
  /** 自動で取り込んだまま変更されていないセトリか */
  ownImport: (id: number) => boolean;
  handled: Set<string>;
}): Decision[] {
  const { songs } = opts;
  const live = opts.events.filter(isLiveEvent);
  const posts = extractPosts(opts.tweets, { isKnownSong: (item) => findSong(songs, item) !== undefined }).filter((p) => {
    const first = p.tweets[0]!.text;
    // 見出しが無くても、冒頭がイベント名なら告知とみなす（2026-12-25 の「ArcJewelクリスマスLIVE 2026\nM1_ …」）
    return looksLikeSetlistAnnouncement(first) || live.some((e) => headerNamesEvent(first, e.title, [opts.artistName]));
  });

  const out: Decision[] = [];
  // 処理済みの告知も照合には含める（同じイベントに後の告知が割り当てられないように）
  for (const r of matchPosts(posts, opts.events, {}, [opts.artistName])) {
    const key = postKey(r.post);
    if (opts.handled.has(key)) continue;
    if (r.kind === "unmatched") {
      out.push({ kind: "ignore", key, reason: "イベントが見つからない" });
    } else if (r.kind === "ambiguous") {
      const candidates = r.candidates.filter((e) => !opts.hasSetlist(e.id));
      out.push(
        candidates.length
          ? { kind: "ambiguous", key, post: r.post, candidates }
          : { kind: "ignore", key, reason: "候補はすべてセトリ登録済み" },
      );
    } else if (opts.hasSetlist(r.event.id) && !opts.ownImport(r.event.id)) {
      out.push({ kind: "ignore", key, reason: `${r.event.id} はセトリ登録済み` });
    } else {
      // addUnknown は使わないので songs は変更されない
      const built = buildSetlist(r.post.stages, songs, { eventId: r.event.id, source: r.post.url, addUnknown: false });
      out.push(
        built.setlist
          ? {
              kind: "import",
              key,
              post: r.post,
              event: r.event,
              setlist: built.setlist,
              warnings: built.warnings,
              update: opts.hasSetlist(r.event.id),
            }
          : { kind: "unknown-songs", key, post: r.post, event: r.event, unknown: built.unknown },
      );
    }
  }
  return out;
}

/** 古いポストをキャッシュから落とす */
export function prune(tweets: CollectedTweet[], now: Date): CollectedTweet[] {
  const limit = now.getTime() - KEEP_HOURS * 3_600_000;
  return tweets.filter((t) => new Date(t.time).getTime() >= limit);
}

export const jstLabel = (iso: string) => toJst(iso).replace("T", " ");
