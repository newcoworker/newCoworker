// Tests for the Meta Graph client subset port (meta-graph.mjs).
// Fetch is stubbed; no test touches the network.
// Run from vps/social-post-worker/:  node --test src/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createInstagramMediaContainer,
  getInstagramContainerStatus,
  getInstagramMediaPermalink,
  isAmbiguousGraphError,
  isMetaPermissionDenied,
  isMetaTokenDead,
  MetaApiError,
  publishFacebookPagePhoto,
  publishInstagramMedia,
} from "./meta-graph.mjs";

function okResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function errResponse(status, payload) {
  return {
    ok: false,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

describe("createInstagramMediaContainer", () => {
  it("returns the container id and posts image_url + caption", async () => {
    let seenUrl;
    let seenOpts;
    const fetchImpl = async (url, opts) => {
      seenUrl = url;
      seenOpts = opts;
      return okResponse({ id: "container-123" });
    };
    const id = await createInstagramMediaContainer(
      "ig-1",
      "tok",
      "https://example.com/img.jpg",
      "hi",
      { fetchImpl },
    );
    assert.equal(id, "container-123");
    assert.equal(seenOpts.method, "POST");
    assert.match(seenUrl, /\/ig-1\/media/);
    assert.match(seenUrl, /image_url=/);
  });

  it("throws request_failed when Meta returns no id", async () => {
    const fetchImpl = async () => okResponse({});
    await assert.rejects(
      createInstagramMediaContainer("ig-1", "tok", "https://x/y.jpg", "hi", {
        fetchImpl,
      }),
      (err) => err instanceof MetaApiError && err.code === "request_failed",
    );
  });
});

describe("container status and publish", () => {
  it("reads status_code, empty string when absent", async () => {
    const fetchImpl = async () => okResponse({ status_code: "FINISHED" });
    assert.equal(
      await getInstagramContainerStatus("c-1", "tok", { fetchImpl }),
      "FINISHED",
    );
    const empty = async () => okResponse({});
    assert.equal(await getInstagramContainerStatus("c-1", "tok", { fetchImpl: empty }), "");
  });

  it("publish returns the media id, throws when absent", async () => {
    const fetchImpl = async () => okResponse({ id: "media-9" });
    assert.equal(
      await publishInstagramMedia("ig-1", "tok", "c-1", { fetchImpl }),
      "media-9",
    );
    const empty = async () => okResponse({});
    await assert.rejects(
      publishInstagramMedia("ig-1", "tok", "c-1", { fetchImpl: empty }),
      (err) => err instanceof MetaApiError && err.code === "request_failed",
    );
  });

  it("permalink returns null when absent", async () => {
    const fetchImpl = async () => okResponse({ permalink: "https://ig.me/p/1" });
    assert.equal(
      await getInstagramMediaPermalink("m-1", "tok", { fetchImpl }),
      "https://ig.me/p/1",
    );
    const empty = async () => okResponse({});
    assert.equal(
      await getInstagramMediaPermalink("m-1", "tok", { fetchImpl: empty }),
      null,
    );
  });
});

describe("publishFacebookPagePhoto", () => {
  it("returns photo id and feed story id", async () => {
    const fetchImpl = async () =>
      okResponse({ id: "photo-1", post_id: "feed-1" });
    assert.deepEqual(
      await publishFacebookPagePhoto("page-1", "tok", "https://x/y.jpg", "hi", {
        fetchImpl,
      }),
      { photoId: "photo-1", postId: "feed-1" },
    );
  });

  it("falls back to the photo id when Meta omits post_id", async () => {
    const fetchImpl = async () => okResponse({ id: "photo-1" });
    assert.deepEqual(
      await publishFacebookPagePhoto("page-1", "tok", "https://x/y.jpg", "hi", {
        fetchImpl,
      }),
      { photoId: "photo-1", postId: "photo-1" },
    );
  });

  it("throws when Meta returns no photo id", async () => {
    const fetchImpl = async () => okResponse({});
    await assert.rejects(
      publishFacebookPagePhoto("page-1", "tok", "https://x/y.jpg", "hi", {
        fetchImpl,
      }),
      (err) => err instanceof MetaApiError && err.code === "request_failed",
    );
  });
});

describe("error mapping", () => {
  it("non-2xx parses Meta error code and subcode", async () => {
    const fetchImpl = async () =>
      errResponse(400, {
        error: { message: "expired", code: 190, error_subcode: 463 },
      });
    await assert.rejects(
      createInstagramMediaContainer("ig-1", "tok", "https://x/y.jpg", "hi", {
        fetchImpl,
      }),
      (err) =>
        err instanceof MetaApiError &&
        err.code === "request_failed" &&
        err.status === 400 &&
        err.metaCode === 190 &&
        err.metaSubcode === 463,
    );
  });

  it("transport failure maps to upstream_unreachable", async () => {
    const fetchImpl = async () => {
      throw new Error("ECONNRESET");
    };
    await assert.rejects(
      createInstagramMediaContainer("ig-1", "tok", "https://x/y.jpg", "hi", {
        fetchImpl,
      }),
      (err) => err instanceof MetaApiError && err.code === "upstream_unreachable",
    );
  });

  it("classifiers agree with the central engine", () => {
    const dead = new MetaApiError("request_failed", "x", 400, 190);
    assert.equal(isMetaTokenDead(dead), true);
    assert.equal(isMetaPermissionDenied(dead), false);
    assert.equal(isAmbiguousGraphError(dead), false);

    const denied = new MetaApiError("request_failed", "x", 400, 200);
    assert.equal(isMetaPermissionDenied(denied), true);
    assert.equal(isMetaTokenDead(denied), false);

    const timeout = new MetaApiError("upstream_timeout", "timed out");
    assert.equal(isAmbiguousGraphError(timeout), true);
    assert.equal(isMetaTokenDead(timeout), false);
  });
});
