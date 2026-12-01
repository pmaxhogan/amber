import { describe, expect, it } from "vitest";
import { walkForks, type ListForks } from "../src/forkSync/walk.ts";
import { ProviderError } from "../src/providers/http.ts";
import type { DiscoveredFork } from "../src/providers/types.ts";
import { context } from "./providers/support.ts";

function fork(path: string, parent: string, forkCount: number | null = 0): DiscoveredFork {
  return {
    path,
    defaultBranch: "main",
    isPrivate: false,
    archived: false,
    description: null,
    isFork: true,
    forkParent: parent,
    forkCount,
  };
}

/** A fork tree as parent -> children, each child `[path, forkCount]`. */
type Tree = Record<string, [string, number | null][]>;

function lister(
  tree: Tree,
  options: { fail?: Record<string, unknown> } = {},
): { listForks: ListForks; asked: string[]; yielded: string[] } {
  const asked: string[] = [];
  const yielded: string[] = [];
  const listForks: ListForks = async function* (_context, path) {
    asked.push(path);
    const failure = options.fail?.[path];
    if (failure !== undefined) {
      throw failure;
    }
    for (const [child, count] of tree[path] ?? []) {
      yielded.push(child);
      yield fork(child, path, count);
    }
  };
  return { listForks, asked, yielded };
}

const TREE: Tree = {
  "acme/root": [
    ["a/root", 2],
    ["b/root", 0],
    ["c/root", null],
  ],
  "a/root": [
    ["a1/root", 1],
    ["a2/root", 0],
  ],
  "a1/root": [["a1x/root", 0]],
  "c/root": [],
};

describe("walkForks", () => {
  it("walks breadth first and asks only forks that may have forks", async () => {
    const { listForks, asked } = lister(TREE);
    const result = await walkForks({
      listForks,
      context: context(),
      rootPath: "acme/root",
      maxForks: 100,
    });

    expect(result.forks.map((entry) => entry.path)).toEqual([
      "a/root",
      "b/root",
      "c/root",
      "a1/root",
      "a2/root",
      "a1x/root",
    ]);
    // b, a2 and a1x said they have no forks; c did not say, so it is asked.
    expect(asked).toEqual(["acme/root", "a/root", "c/root", "a1/root"]);
    expect(result).toMatchObject({ truncated: false, stopped: null, error: null, listings: 4 });
    expect(result.forks.find((entry) => entry.path === "a1x/root")?.forkParent).toBe("a1/root");
  });

  it("stops at the cap without asking for anything more, and says it was cut short", async () => {
    const { listForks, asked, yielded } = lister(TREE);
    const result = await walkForks({
      listForks,
      context: context(),
      rootPath: "acme/root",
      maxForks: 2,
    });

    expect(result.forks.map((entry) => entry.path)).toEqual(["a/root", "b/root"]);
    expect(result.truncated).toBe(true);
    expect(asked).toEqual(["acme/root"]);
    // The listing was abandoned at the first fork past the cap.
    expect(yielded).toEqual(["a/root", "b/root", "c/root"]);
  });

  it("is not truncated when the tree holds exactly the cap", async () => {
    const { listForks } = lister({ "acme/root": [["a/root", 0]] });
    const result = await walkForks({
      listForks,
      context: context(),
      rootPath: "acme/root",
      maxForks: 1,
    });
    expect(result.forks).toHaveLength(1);
    expect(result.truncated).toBe(false);
  });

  it("never lists the same fork twice, whatever the case, and never the root", async () => {
    const { listForks, asked } = lister({
      "acme/root": [
        ["a/root", 1],
        ["A/Root", 1],
        ["ACME/root", 0],
      ],
      "a/root": [["acme/ROOT", 0]],
    });
    const result = await walkForks({
      listForks,
      context: context(),
      rootPath: "acme/root",
      maxForks: 10,
    });
    expect(result.forks.map((entry) => entry.path)).toEqual(["a/root"]);
    expect(asked).toEqual(["acme/root", "a/root"]);
  });

  it("loses only the subtree of a fork that vanished, but stops on any other failure", async () => {
    const gone = new ProviderError("not found", { kind: "not_found", status: 404 });
    const skipped = await walkForks({
      ...lister(TREE, { fail: { "a/root": gone } }),
      context: context(),
      rootPath: "acme/root",
      maxForks: 100,
    });
    expect(skipped.forks.map((entry) => entry.path)).toEqual(["a/root", "b/root", "c/root"]);
    expect(skipped.skipped).toBe(1);
    expect(skipped.error).toBeNull();

    const limited = new ProviderError("slow down", { kind: "rate_limited", status: 429 });
    const stopped = await walkForks({
      ...lister(TREE, { fail: { "a/root": limited } }),
      context: context(),
      rootPath: "acme/root",
      maxForks: 100,
    });
    expect(stopped.forks.map((entry) => entry.path)).toEqual(["a/root", "b/root", "c/root"]);
    expect(stopped.error).toBe(limited);
  });

  it("reports a failure of the root's own listing, even a 404", async () => {
    const gone = new ProviderError("not found", { kind: "not_found", status: 404 });
    const result = await walkForks({
      ...lister(TREE, { fail: { "acme/root": gone } }),
      context: context(),
      rootPath: "acme/root",
      maxForks: 100,
    });
    expect(result.forks).toEqual([]);
    expect(result.error).toBe(gone);
  });

  it("stops before a listing the gate refuses and reports every listing's size", async () => {
    const { listForks, asked } = lister(TREE);
    const sizes: number[] = [];
    let allowed = 2;
    const result = await walkForks({
      listForks,
      context: context(),
      rootPath: "acme/root",
      maxForks: 100,
      beforeListing: () => {
        allowed -= 1;
        return allowed >= 0 ? { ok: true } : { ok: false, reason: "budget spent" };
      },
      afterListing: (entries) => sizes.push(entries),
    });
    expect(asked).toEqual(["acme/root", "a/root"]);
    expect(result.stopped).toBe("budget spent");
    expect(sizes).toEqual([3, 2]);
    expect(result.forks.map((entry) => entry.path)).toEqual([
      "a/root",
      "b/root",
      "c/root",
      "a1/root",
      "a2/root",
    ]);
  });
});
