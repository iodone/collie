import { describe, expect, test } from "bun:test";
import { fillBox } from "../core/box.js";

const fakeBox = () => {
  const calls = [];
  let value = "";
  return {
    calls,
    value: () => value,
    set_value: (next) => { calls.push(["set_value", next]); value = next; },
    set_selected_range: (range) => calls.push(["set_selected_range", range]),
    focus: () => calls.push(["focus"]),
  };
};

describe("filling the composer", () => {
  test("leaves the caret on a line of its own, after the last character", () => {
    const box = fakeBox();
    const text = "Task：@SD-3\nReceipt：rc_1";
    const filled = `${text}\n`;
    fillBox(box, text);
    expect(box.calls).toEqual([
      ["set_value", filled],
      ["focus"],
      ["set_selected_range", { start: filled.length, end: filled.length }],
    ]);
  });

  test("a text that already ends in a newline gets no second one", () => {
    const box = fakeBox();
    fillBox(box, "Task：@SD-3\n");
    expect(box.calls[0]).toEqual(["set_value", "Task：@SD-3\n"]);
  });

  test("the caret is a collapsed range at the end of what the box reports", () => {
    const box = fakeBox();
    fillBox(box, "abc");
    const range = box.calls.find(([name]) => name === "set_selected_range")[1];
    expect(range).toEqual({ start: box.value().length, end: box.value().length });
    expect(range.start).toBe(range.end);
  });
});
