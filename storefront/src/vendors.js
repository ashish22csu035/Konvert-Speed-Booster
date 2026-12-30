/**
 * @file Known vendors and Shopify paths used by the classifier (classify.js).
 *
 * Matching is by host (the exact domain or a subdomain of it) and, for
 * Shopify's own files, by path prefix. A vendor's name appearing anywhere
 * else in a URL never counts: `https://evil.example/www.youtube.com/x.js` is
 * not YouTube.
 *
 * Adding a vendor here only changes how a resource is labelled. Whether
 * anything may be optimized is decided separately by rules.js, and no entry
 * here makes a script safe to change.
 */

/**
 * Categories, with the merchant-facing label. `critical` categories are
 * essential shopping, payment, consent or platform functionality: they are
 * never optimized automatically.
 */
export const CATEGORIES = {
  "shopify-core": { label: "Shopify core", critical: true },
  theme: { label: "Theme", critical: false },
  app: { label: "App (Shopify app extension)", critical: false },
  analytics: { label: "Analytics", critical: false },
  advertising: { label: "Advertising", critical: false },
  marketing: { label: "Marketing", critical: false },
  reviews: { label: "Reviews", critical: false },
  search: { label: "Search", critical: false },
  chat: { label: "Chat widget", critical: false },
  consent: { label: "Consent management", critical: true },
  payment: { label: "Payment", critical: true },
  cart: { label: "Cart", critical: true },
  checkout: { label: "Checkout", critical: true },
  product: { label: "Product functionality", critical: true },
  "customer-account": { label: "Customer accounts and security", critical: true },
  video: { label: "Video", critical: false },
  fonts: { label: "Fonts", critical: false },
  images: { label: "Images", critical: false },
  unknown: { label: "Unknown", critical: false },
};

/**
 * Third-party vendors by host. `hosts` match the exact domain or any of its
 * subdomains; `paths` (optional) further restrict to path prefixes.
 */
export const VENDORS = [
  // Analytics
  { id: "google-analytics", vendor: "Google Analytics / Tag Manager", category: "analytics", hosts: ["googletagmanager.com", "google-analytics.com", "analytics.google.com"] },
  { id: "hotjar", vendor: "Hotjar", category: "analytics", hosts: ["hotjar.com", "hotjar.io"] },
  { id: "microsoft-clarity", vendor: "Microsoft Clarity", category: "analytics", hosts: ["clarity.ms"] },
  { id: "segment", vendor: "Segment", category: "analytics", hosts: ["segment.com", "segment.io"] },
  { id: "lucky-orange", vendor: "Lucky Orange", category: "analytics", hosts: ["luckyorange.com", "luckyorange.net"] },
  // Advertising
  { id: "meta-pixel", vendor: "Meta Pixel", category: "advertising", hosts: ["connect.facebook.net", "facebook.com"] },
  { id: "google-ads", vendor: "Google Ads", category: "advertising", hosts: ["googleadservices.com", "doubleclick.net", "googlesyndication.com"] },
  { id: "tiktok-pixel", vendor: "TikTok Pixel", category: "advertising", hosts: ["analytics.tiktok.com"] },
  { id: "pinterest-tag", vendor: "Pinterest Tag", category: "advertising", hosts: ["s.pinimg.com", "ct.pinterest.com"] },
  { id: "snap-pixel", vendor: "Snap Pixel", category: "advertising", hosts: ["sc-static.net", "tr.snapchat.com"] },
  { id: "microsoft-ads", vendor: "Microsoft Advertising", category: "advertising", hosts: ["bat.bing.com"] },
  { id: "linkedin-insight", vendor: "LinkedIn Insight", category: "advertising", hosts: ["snap.licdn.com", "px.ads.linkedin.com"] },
  { id: "criteo", vendor: "Criteo", category: "advertising", hosts: ["criteo.com", "criteo.net"] },
  // Marketing
  { id: "klaviyo", vendor: "Klaviyo", category: "marketing", hosts: ["klaviyo.com"] },
  { id: "attentive", vendor: "Attentive", category: "marketing", hosts: ["attn.tv", "attentivemobile.com"] },
  { id: "omnisend", vendor: "Omnisend", category: "marketing", hosts: ["omnisnippet1.com", "omnisrc.com", "omnisend.com"] },
  { id: "privy", vendor: "Privy", category: "marketing", hosts: ["privy.com"] },
  { id: "mailchimp", vendor: "Mailchimp", category: "marketing", hosts: ["chimpstatic.com", "list-manage.com"] },
  { id: "postscript", vendor: "Postscript", category: "marketing", hosts: ["postscript.io"] },
  // Reviews
  { id: "judge-me", vendor: "Judge.me", category: "reviews", hosts: ["judge.me"] },
  { id: "yotpo", vendor: "Yotpo", category: "reviews", hosts: ["yotpo.com"] },
  { id: "loox", vendor: "Loox", category: "reviews", hosts: ["loox.io"] },
  { id: "stamped", vendor: "Stamped", category: "reviews", hosts: ["stamped.io"] },
  { id: "okendo", vendor: "Okendo", category: "reviews", hosts: ["okendo.io"] },
  { id: "reviews-io", vendor: "REVIEWS.io", category: "reviews", hosts: ["reviews.io"] },
  // Search
  { id: "searchanise", vendor: "Searchanise", category: "search", hosts: ["searchanise.com", "searchserverapi.com", "searchserverapi1.com"] },
  { id: "boost-commerce", vendor: "Boost Commerce", category: "search", hosts: ["boostcommerce.io", "boostcommerce.net", "bc-solutions.net"] },
  { id: "klevu", vendor: "Klevu", category: "search", hosts: ["klevu.com"] },
  { id: "algolia", vendor: "Algolia", category: "search", hosts: ["algolia.net", "algolianet.com"] },
  // Chat
  { id: "intercom", vendor: "Intercom", category: "chat", hosts: ["intercom.io", "intercomcdn.com"] },
  { id: "zendesk", vendor: "Zendesk", category: "chat", hosts: ["zdassets.com", "zendesk.com"] },
  { id: "tawk", vendor: "tawk.to", category: "chat", hosts: ["tawk.to"] },
  { id: "crisp", vendor: "Crisp", category: "chat", hosts: ["crisp.chat"] },
  { id: "tidio", vendor: "Tidio", category: "chat", hosts: ["tidio.co", "tidiochat.com"] },
  { id: "drift", vendor: "Drift", category: "chat", hosts: ["driftt.com", "drift.com"] },
  { id: "gorgias", vendor: "Gorgias", category: "chat", hosts: ["gorgias.chat", "gorgias.io"] },
  // Consent
  { id: "onetrust", vendor: "OneTrust", category: "consent", hosts: ["cookielaw.org", "onetrust.com"] },
  { id: "cookiebot", vendor: "Cookiebot", category: "consent", hosts: ["cookiebot.com"] },
  { id: "iubenda", vendor: "iubenda", category: "consent", hosts: ["iubenda.com"] },
  { id: "termly", vendor: "Termly", category: "consent", hosts: ["termly.io"] },
  { id: "usercentrics", vendor: "Usercentrics", category: "consent", hosts: ["usercentrics.eu"] },
  // Payment
  { id: "stripe", vendor: "Stripe", category: "payment", hosts: ["js.stripe.com", "m.stripe.network"] },
  { id: "paypal", vendor: "PayPal", category: "payment", hosts: ["paypal.com", "paypalobjects.com"] },
  { id: "google-pay", vendor: "Google Pay", category: "payment", hosts: ["pay.google.com"] },
  { id: "afterpay", vendor: "Afterpay", category: "payment", hosts: ["afterpay.com", "afterpay-cdn.com"] },
  { id: "klarna", vendor: "Klarna", category: "payment", hosts: ["klarna.com", "klarnacdn.net", "klarnaservices.com"] },
  { id: "affirm", vendor: "Affirm", category: "payment", hosts: ["affirm.com"] },
  { id: "sezzle", vendor: "Sezzle", category: "payment", hosts: ["sezzle.com"] },
  { id: "shop-pay", vendor: "Shop Pay", category: "payment", hosts: ["shop.app", "shoppay.com"] },
  // Security used by login, signup and contact forms
  { id: "hcaptcha", vendor: "hCaptcha", category: "customer-account", hosts: ["hcaptcha.com"] },
  { id: "recaptcha", vendor: "Google reCAPTCHA", category: "customer-account", hosts: ["www.google.com", "www.gstatic.com", "recaptcha.net"], paths: ["/recaptcha/"] },
  // Video
  { id: "youtube", vendor: "YouTube", category: "video", hosts: ["youtube.com", "youtube-nocookie.com", "ytimg.com"] },
  { id: "vimeo", vendor: "Vimeo", category: "video", hosts: ["vimeo.com", "vimeocdn.com"] },
  { id: "wistia", vendor: "Wistia", category: "video", hosts: ["wistia.com", "wistia.net"] },
  // Fonts
  { id: "google-fonts", vendor: "Google Fonts", category: "fonts", hosts: ["fonts.googleapis.com", "fonts.gstatic.com"] },
  { id: "adobe-fonts", vendor: "Adobe Fonts", category: "fonts", hosts: ["use.typekit.net", "p.typekit.net"] },
  { id: "shopify-fonts", vendor: "Shopify fonts", category: "fonts", hosts: ["fonts.shopifycdn.com"] },
];

/**
 * Hosts that belong to Shopify's platform. Resources here are "shopify"
 * party, never the store's own and never an unknown third party.
 */
export const SHOPIFY_HOSTS = [
  "cdn.shopify.com",
  "shopifycloud.com",
  "shopifysvc.com",
  "shopifycdn.com",
  "shopify.com",
  "myshopify.com",
];

/**
 * Shopify paths, served from the store's own domain (`/cdn/...`) or from
 * cdn.shopify.com. Checked in order; the first match wins.
 */
export const SHOPIFY_PATHS = [
  { prefix: "/shopifycloud/portable-wallets/", vendor: "Shopify accelerated checkout", category: "payment" },
  { prefix: "/shopifycloud/shop-js/", vendor: "Shop Pay", category: "payment" },
  { prefix: "/shopifycloud/payment-sheet/", vendor: "Shopify payments", category: "payment" },
  { prefix: "/shopifycloud/checkout-web/", vendor: "Shopify checkout", category: "checkout" },
  { prefix: "/shopifycloud/consent-tracking-api/", vendor: "Shopify consent", category: "consent" },
  { prefix: "/shopifycloud/privacy-banner/", vendor: "Shopify privacy banner", category: "consent" },
  { prefix: "/shopifycloud/storefront-forms-hcaptcha/", vendor: "Shopify form protection", category: "customer-account" },
  { prefix: "/shopifycloud/customer-account", vendor: "Shopify customer accounts", category: "customer-account" },
  { prefix: "/shopifycloud/shopify_chat/", vendor: "Shopify Inbox", category: "chat" },
  { prefix: "/shopifycloud/", vendor: "Shopify", category: "shopify-core" },
  { prefix: "/wpm", vendor: "Shopify Web Pixels", category: "shopify-core" },
  { prefix: "/checkouts/", vendor: "Shopify checkout", category: "checkout" },
  { prefix: "/fonts/", vendor: "Shopify fonts", category: "fonts" },
];

/**
 * Store-relative paths (on the store's own domain) that identify Shopify
 * storefront features. Matched after the `/cdn` prefix rules.
 */
export const STORE_PATHS = [
  { pattern: /^(\/[a-z]{2}(-[a-z]{2})?)?\/cart(\/|\.js|$)/i, vendor: "Shopify cart", category: "cart" },
  { pattern: /^(\/[a-z]{2}(-[a-z]{2})?)?\/checkouts?(\/|$)/i, vendor: "Shopify checkout", category: "checkout" },
  { pattern: /^(\/[a-z]{2}(-[a-z]{2})?)?\/account(\/|$)/i, vendor: "Shopify customer accounts", category: "customer-account" },
  { pattern: /^(\/[a-z]{2}(-[a-z]{2})?)?\/search\/suggest/i, vendor: "Shopify search", category: "search" },
  { pattern: /^(\/[a-z]{2}(-[a-z]{2})?)?\/recommendations\//i, vendor: "Shopify recommendations", category: "product" },
  { pattern: /^(\/[a-z]{2}(-[a-z]{2})?)?\/products\/[^/]+\.(js|json)$/i, vendor: "Shopify product data", category: "product" },
  { pattern: /^\/api\/[^/]+\/graphql\.json$/i, vendor: "Shopify Storefront API", category: "shopify-core" },
  { pattern: /^\/(\.well-known|web-pixels)/i, vendor: "Shopify", category: "shopify-core" },
];
