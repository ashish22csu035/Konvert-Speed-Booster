// Phase 5: Image Optimizer catalogue analysis (pure) and the read-only
// product image reader (fake Admin API).
import test from "node:test";
import assert from "node:assert/strict";
import { analyseCatalog, filterImages, imageKey, LARGE_FILE_BYTES } from "../app/images/catalog.js";
import { PRODUCT_IMAGES_QUERY, readProductImages } from "../app/images/products.server.js";

const image = (overrides = {}) => ({
  productId: "gid://shopify/Product/1",
  productTitle: "Blue shirt",
  productUrl: "https://shop.example/products/blue-shirt",
  mediaId: `gid://shopify/MediaImage/${Math.random()}`,
  position: 1,
  url: "https://cdn.shopify.com/s/files/1/0001/files/blue-shirt.jpg?v=1",
  width: 1600,
  height: 1600,
  alt: "Blue cotton shirt, front view",
  mimeType: "image/jpeg",
  fileSize: 300_000,
  ...overrides,
});
const ids = (entry) => entry.findings.map((item) => item.id).sort();

test("a well-prepared image has no findings", () => {
  const { images, counts } = analyseCatalog({ images: [image()] });
  assert.deepEqual(images[0].findings, []);
  assert.deepEqual(counts, {});
});

test("metadata findings are confirmed; the PNG one is only suspected", () => {
  const { images, counts } = analyseCatalog({
    images: [
      image({ width: 6000, height: 4000, fileSize: LARGE_FILE_BYTES + 1, mimeType: "image/png", alt: "" }),
      image({ width: null, height: null, alt: "IMG_2034.JPG" }),
      image({ alt: "ab" }),
    ],
  });
  assert.deepEqual(ids(images[0]), ["large-file", "large-source", "missing-alt", "png-photo"]);
  assert.equal(images[0].findings.find((item) => item.id === "png-photo").confidence, "SUSPECTED");
  assert.ok(images[0].findings.filter((item) => item.id !== "png-photo").every((item) => item.confidence === "CONFIRMED"));
  assert.deepEqual(ids(images[1]), ["missing-metadata", "weak-alt"]);
  assert.deepEqual(ids(images[2]), ["weak-alt"]);
  assert.equal(counts["weak-alt"], 2);
});

test("audit and scan evidence are matched by file name across CDN size variants", () => {
  const product = image({ url: "https://cdn.shopify.com/s/files/1/0001/files/hero-banner.jpg?v=9" });
  const { images } = analyseCatalog({
    images: [product],
    lighthouse: [{ url: "https://shop.example/cdn/shop/files/hero-banner_1500x.jpg?v=9&width=1500", totalBytes: 512_000, wastedBytes: 300_000, reasons: ["Larger than displayed"] }],
    lcpSnippet: '<img src="//shop.example/cdn/shop/files/hero-banner.jpg?v=9&width=1500" class="hero">',
    scanImages: [{ url: "https://shop.example/cdn/shop/files/hero-banner.jpg", details: { hasDimensions: false, responsive: false } }],
  });
  assert.deepEqual(ids(images[0]), ["lcp-image", "lighthouse-oversized", "missing-dimensions", "not-responsive"]);
  assert.match(images[0].findings.find((item) => item.id === "lighthouse-oversized").detail, /Lighthouse estimate 293 KB/);
  assert.equal(imageKey("https://x/files/a_800x.jpg?v=1"), "a");
  assert.equal(imageKey("https://x/files/a_800x600_crop_center.png"), "a");
});

test("savings are never invented: no Lighthouse figure, no estimate", () => {
  const { images } = analyseCatalog({
    images: [image({ url: "https://cdn.shopify.com/files/b.jpg" })],
    lighthouse: [{ url: "https://cdn.shopify.com/files/b.jpg", totalBytes: 400_000, wastedBytes: null, reasons: [] }],
  });
  const detail = images[0].findings[0].detail;
  assert.equal(detail.includes("could be saved"), false);
});

test("analysis keeps media IDs, positions and product links; filters and sorting do not change data", () => {
  const input = [image({ mediaId: "m1", position: 2, fileSize: 10 }), image({ mediaId: "m2", position: 1, alt: "", fileSize: 99 })];
  const copy = structuredClone(input);
  const { images } = analyseCatalog({ images: input });
  assert.deepEqual(input, copy, "the input is not modified");
  assert.deepEqual(images.map((item) => [item.mediaId, item.position, item.productId]), [["m1", 2, input[0].productId], ["m2", 1, input[1].productId]]);
  assert.deepEqual(filterImages(images, { finding: "missing-alt" }).map((item) => item.mediaId), ["m2"]);
  assert.deepEqual(filterImages(images, { confidence: "SUSPECTED" }), []);
  assert.deepEqual(filterImages(images, { sort: "size" }).map((item) => item.mediaId), ["m2", "m1"]);
  assert.deepEqual(filterImages(images, { sort: "product" }).map((item) => item.mediaId), ["m2", "m1"]);
});

test("empty catalogue", () => {
  assert.deepEqual(analyseCatalog({ images: [] }), { images: [], counts: {}, analysed: 0 });
});

test("the product reader only queries, needs read_products, and maps media as given", async () => {
  const calls = [];
  const admin = {
    async graphql(query, options) {
      calls.push({ query, options });
      return new Response(JSON.stringify({
        data: {
          products: {
            nodes: [{
              id: "gid://shopify/Product/1",
              title: "Shirt",
              onlineStoreUrl: "https://shop.example/products/shirt",
              media: {
                nodes: [
                  { id: "gid://shopify/Video/9", mediaContentType: "VIDEO" },
                  { id: "gid://shopify/MediaImage/2", mediaContentType: "IMAGE", mimeType: "image/png", image: { url: "https://cdn.shopify.com/a.png", width: 800, height: 600, altText: null }, originalSource: { fileSize: 1234 } },
                  { id: "gid://shopify/MediaImage/3", mediaContentType: "IMAGE", image: { url: "https://cdn.shopify.com/b.jpg", width: null, height: 0, altText: "B" }, originalSource: null },
                ],
              },
            }],
          },
        },
      }));
    },
  };
  assert.deepEqual(await readProductImages(admin, { scope: "read_themes" }), { status: "missing-scope", images: [] });
  assert.equal(calls.length, 0);

  const result = await readProductImages(admin, { scope: "read_themes,read_products" });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.images.map((item) => [item.mediaId, item.position, item.width, item.height, item.fileSize, item.mimeType]), [
    ["gid://shopify/MediaImage/2", 2, 800, 600, 1234, "image/png"],
    ["gid://shopify/MediaImage/3", 3, null, null, null, null],
  ]);
  assert.equal(/\bmutation\b/.test(PRODUCT_IMAGES_QUERY), false, "read-only");

  const failing = { graphql: async () => { throw new Error("down"); } };
  const original = console.error;
  console.error = () => {};
  try {
    assert.equal((await readProductImages(failing, { scope: "read_products" })).status, "unavailable");
  } finally {
    console.error = original;
  }
});
