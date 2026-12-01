import { describe, expect, test } from "bun:test";
import { INITIAL_WORKDIR, submitWorkdir } from "../mods/collie-space/workdir.js";

describe("New space workdir", () => {
  test("initial value is blank instead of cwd", () => {
    expect(INITIAL_WORKDIR).toBe("");
  });

  test("empty folder runs no command and creates nothing", async () => {
    let called = false;
    const result = await submitWorkdir("", {
      exists: async () => { called = true; return true; },
      submit: async () => { called = true; },
    });
    expect(result.error).toBe("Choose a folder.");
    expect(called).toBe(false);
  });

  test("missing folder fails without submitting or creating a directory", async () => {
    let submitted = false;
    const result = await submitWorkdir("/missing", {
      exists: async () => false,
      submit: async () => { submitted = true; },
    });
    expect(result.error).toBe("Folder doesn't exist: /missing");
    expect(submitted).toBe(false);
  });

  test("existing folder submits exactly the selected path", async () => {
    let folder = null;
    const result = await submitWorkdir("/repo", {
      exists: async () => true,
      submit: async (selected) => { folder = selected; },
    });
    expect(result).toEqual({ ok: true });
    expect(folder).toBe("/repo");
  });
});
