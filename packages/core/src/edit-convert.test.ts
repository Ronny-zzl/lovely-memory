import { describe, expect, it } from "vitest";
import { draftRow, upgradeDraft, type Draft } from "./edit-convert.ts";

describe("upgradeDraft", () => {
  it("re-keys restored rows so that rows added afterwards never share a key", () => {
    // 画面を開き直すと key は振り直しになる。前に開いたときの下書きには、これから振られる key が残っている
    const { key, ...base } = draftRow("probe");
    const next = key + 1;
    const stored: Draft = {
      stages: [{ name: "", collab: false, rest: {}, items: ["A", "B", "C"].map((song, i) => ({ ...base, song, key: next + i })) }],
      completeness: "",
      source: "",
      note: "",
      rest: {},
    };
    const restored = upgradeDraft(JSON.parse(JSON.stringify(stored)) as Draft);
    const added = draftRow("D");
    const keys = [...restored.stages[0]!.items.map((r) => r.key), added.key];
    expect(new Set(keys).size).toBe(keys.length);
    expect(restored.stages[0]!.items.map((r) => r.song)).toEqual(["A", "B", "C"]);
  });
});
