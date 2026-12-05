# Hellotext for BigCommerce

The script Hellotext installs on BigCommerce storefronts through the Scripts API.

BigCommerce gates each script by its cookie category, so Hellotext registers this file once per category. The `part` in the URL says what that copy unlocks:

| `part` | Category | Unlocks |
| --- | --- | --- |
| `widgets` | Functional | Webchat and the WhatsApp widget |
| `popup` | Targeting | Popups |
| `tracking` | Analytics | Page, product and cart events, and customer identification |

Push stays off: it needs a service worker served by the store, which BigCommerce stores do not have yet. So no Smart Alert is shown either.

All copies share one SDK start. Purchases never come from here: BigCommerce reports them to Hellotext's backend.

As on VTEX:

- **Page sections:** the home page, a category (BODL `product.categoryViewed`) and a product page (`product.pageViewed`) set `Hellotext.page.section`, which events and Webchat carry.
- **Add to cart from Webchat:** a product card's button adds the product through the Storefront Cart API (its reference is `productId:variantId`), refreshes the header count on Cornerstone-based themes, and tracks `cart.added` with the message that sold it.
- **Page views:** the cart and product pages send `cart.viewed` and `product.viewed` instead. Product events carry the price, brand and categories BODL reports, and a product view its URL and image.

Requires `@hellotext/hellotext` with the `tracking` option, and BODL enabled on the store for product and cart events.

## Test

```bash
npm test
```
