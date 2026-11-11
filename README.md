# Hellotext for BigCommerce

The script Hellotext installs on BigCommerce storefronts through the Scripts API.

BigCommerce gates each script by its cookie category, so Hellotext registers this file once per category. The `part` in the URL says what that copy unlocks:

| `part` | Category | Unlocks |
| --- | --- | --- |
| `widgets` | Functional | Webchat and the WhatsApp widget |
| `popup` | Targeting | Popups |

Push stays off: it needs a service worker served by the store, which BigCommerce stores do not have yet.
| `tracking` | Analytics | Page, product and cart events, and customer identification |

All copies share one SDK start. Purchases never come from here: BigCommerce reports them to Hellotext's backend.

Requires `@hellotext/hellotext` with the `tracking` option, and BODL enabled on the store for product and cart events.

## Test

```bash
npm test
```
