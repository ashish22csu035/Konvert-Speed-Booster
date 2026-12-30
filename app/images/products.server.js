/**
 * @file Reads product image metadata for the Image Optimizer (Phase 5)
 * with the read_products scope. Read-only: only a query, never a mutation;
 * media IDs, order and product links are returned as Shopify gives them.
 */
export const PRODUCTS_SCOPE = "read_products";
export const PRODUCT_LIMIT = 25;
export const MEDIA_LIMIT = 10;

export const PRODUCT_IMAGES_QUERY = `#graphql
  query ImageOptimizerProducts($first: Int!, $media: Int!) {
    products(first: $first, sortKey: UPDATED_AT, reverse: true) {
      nodes {
        id
        title
        onlineStoreUrl
        media(first: $media) {
          nodes {
            id
            mediaContentType
            ... on MediaImage {
              mimeType
              image {
                url
                width
                height
                altText
              }
              originalSource {
                fileSize
              }
            }
          }
        }
      }
    }
  }`;

const hasScope = (session, scope) => String(session?.scope ?? "").split(",").map((item) => item.trim()).includes(scope);
const positive = (value) => (Number.isInteger(value) && value > 0 ? value : null);

/**
 * @param {{ graphql: Function }} admin
 * @param {{ scope?: string }} session
 * @returns {Promise<{ status: "ok" | "missing-scope" | "unavailable", images: object[] }>}
 *   Images of the 25 most recently updated products (10 media each).
 */
export async function readProductImages(admin, session) {
  if (!hasScope(session, PRODUCTS_SCOPE)) return { status: "missing-scope", images: [] };
  try {
    const response = await admin.graphql(PRODUCT_IMAGES_QUERY, { variables: { first: PRODUCT_LIMIT, media: MEDIA_LIMIT } });
    const body = await response.json();
    if (body.errors?.length || !body.data?.products) return { status: "unavailable", images: [] };
    const images = [];
    for (const product of body.data.products.nodes ?? []) {
      (product.media?.nodes ?? []).forEach((media, index) => {
        if (media.mediaContentType !== "IMAGE" || !media.image?.url) return;
        images.push({
          productId: product.id,
          productTitle: String(product.title ?? "").slice(0, 120),
          productUrl: product.onlineStoreUrl ?? null,
          mediaId: media.id,
          position: index + 1,
          url: media.image.url,
          width: positive(media.image.width),
          height: positive(media.image.height),
          alt: media.image.altText ?? null,
          mimeType: typeof media.mimeType === "string" ? media.mimeType : null,
          fileSize: positive(media.originalSource?.fileSize),
        });
      });
    }
    return { status: "ok", images };
  } catch (error) {
    console.error(`Image Optimizer: product images could not be read (${error?.name ?? "Error"}).`);
    return { status: "unavailable", images: [] };
  }
}
