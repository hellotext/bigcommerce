// Runs on BigCommerce storefronts. BigCommerce loads one copy of this file per cookie category the shopper accepted
// (see `part` in its URL), so the SDK is started once, with only what was accepted. Nothing here may break the store.
(function () {
  'use strict'

  const SDK_URL = 'https://cdn.jsdelivr.net/npm/@hellotext/hellotext/dist/hellotext.min.js'
  const API_ROOT = 'https://api.hellotext.com/v1'
  const SOURCE = 'big_commerce'
  const STATE_KEY = '__hellotextBigCommerce'

  function configFor(parts) {
    // Push needs a service worker served by the store itself, which BigCommerce stores do not have yet.
    const config = { tracking: parts.has('tracking'), push: false }

    if (!parts.has('widgets')) Object.assign(config, { webchat: false, whatsappWidget: false })
    if (!parts.has('popup')) Object.assign(config, { popup: false })

    return config
  }

  // What the shopper pays: the price after discounts when BODL knows it.
  function priceOf(line, currency) {
    const amount = [line.purchase_price, line.sale_price, line.base_price].map(Number).find(value => value > 0)
    const code = line.currency || currency

    return amount && code ? { amount, currency: code } : null
  }

  function itemFrom(line, currency) {
    const reference = line.variant_id ? `variant:${line.variant_id}` : String(line.product_id)
    const name = line.product_name || line.name
    const price = priceOf(line, currency)
    const details = {
      ...(line.brand_name ? { brand: line.brand_name } : {}),
      ...(line.category_names && line.category_names.length ? { categories: line.category_names } : {}),
    }

    return {
      quantity: Number(line.quantity) || 1,
      ...(price ? { price } : {}),
      product: {
        reference,
        name,
        source: SOURCE,
        ...(line.sku ? { sku: line.sku } : {}),
        ...(price ? { price } : {}),
        ...details,
        ...(line.variant_id ? { product: { reference: String(line.product_id), name, source: SOURCE, ...details } } : {}),
      },
    }
  }

  // The cart keeps BigCommerce's id, so the backend finds the same cart when BigCommerce reports it abandoned. A product
  // view carries the page it was seen on.
  function eventFrom(action, payload, cartId, page = {}) {
    const items = (payload && payload.line_items) || []
    const currency = payload && payload.currency

    if (action === 'product.viewed') return items[0] ? { action, params: { object_parameters: { ...itemFrom(items[0], currency).product, ...page } } } : null
    if (!items.length) return null

    return { action, params: { object_parameters: { source: SOURCE, ...(cartId ? { reference: cartId } : {}), items: items.map(line => itemFrom(line, currency)) } } }
  }

  function meta(window, property) {
    const element = window.document && window.document.querySelector && window.document.querySelector(`meta[property="${property}"]`)
    return (element && element.content) || null
  }

  // The product page's address without its query, and the image BigCommerce shares for it.
  function pageDetails(window) {
    const location = window.location
    const image = meta(window, 'og:image')

    return { ...(location ? { url: `${location.origin}${location.pathname}` } : {}), ...(image ? { image_url: image } : {}) }
  }

  // As on VTEX, the cart and product pages are no page views: cart.viewed and product.viewed report them.
  function pageView(window) {
    const path = (window.location && window.location.pathname) || ''
    if (/^\/cart\.php/i.test(path) || meta(window, 'og:type') === 'product') return null

    return { action: 'page.viewed', params: {} }
  }

  // Hellotext's page sections, from what BODL reports of the page. Push is off on BigCommerce, so no Smart Alert is
  // shown for them: the section tells events and Webchat which kind of page the shopper is on.
  const SECTION_EVENTS = [
    ['pageViewed', 'product_details'],
    ['categoryViewed', 'product_collection'],
  ]

  // Kept on the state too: starting the SDK again, after more consent, gives it a new page.
  function setSection(Hellotext, state, section) {
    state.section = section

    try {
      if (Hellotext.page) Hellotext.page.section = section
    } catch (_) {}
  }

  function watchSections(window, Hellotext, state) {
    if (window.location && window.location.pathname === '/') setSection(Hellotext, state, 'homepage')

    const product = window.bodlEvents && window.bodlEvents.product
    if (!product) return

    SECTION_EVENTS.forEach(([method, section]) => {
      if (typeof product[method] === 'function') product[method].call(product, () => setSection(Hellotext, state, section))
    })
  }

  const SUBSCRIPTIONS = [
    ['product', 'pageViewed', 'product.viewed'],
    ['cart', 'addItem', 'cart.added'],
    ['cart', 'removeItem', 'cart.removed'],
    ['cart', 'viewed', 'cart.viewed'],
  ]

  function storage(window, method, key, value) {
    try {
      return window.sessionStorage[method](key, value)
    } catch (_) {
      return null
    }
  }

  async function currentCartId(window) {
    const response = await window.fetch('/api/storefront/carts', { credentials: 'same-origin' })
    if (!response.ok) return null

    const carts = await response.json()
    return (carts[0] && carts[0].id) || null
  }

  // Asked on every report, so a shopper who signs out or into another account is noticed.
  async function customerToken(window, clientId) {
    if (!clientId) return null

    // BigCommerce answers with the JWT as plain text, and 404 for a guest.
    const response = await window.fetch(`/customer/current.jwt?app_client_id=${encodeURIComponent(clientId)}`, { credentials: 'same-origin' })
    if (!response.ok) return null

    return (await response.text()).trim() || null
  }

  // Each token is new, so the customer it names is what tells whether this one was already reported. Only to skip
  // repeats: Hellotext verifies the token itself. An unreadable token is simply reported again.
  function customerOf(token) {
    try {
      const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
      return String(JSON.parse(atob(payload)).customer.id)
    } catch (_) {
      return token
    }
  }

  // Tells Hellotext which cart this visit holds, and who is signed in. Backend orders are attributed through it.
  // Returns the current cart id. Each lookup fails alone, so a broken one never hides the other.
  async function reportSession(window, Hellotext, clientId, apiRoot = API_ROOT) {
    const [cartId, token] = await Promise.all([
      currentCartId(window).catch(() => null),
      customerToken(window, clientId).catch(() => null),
    ])
    const cartKey = `${STATE_KEY}:cart`
    const customerKey = `${STATE_KEY}:identified`
    const reportedCart = `${Hellotext.session}:${cartId}`
    const reportedCustomer = token && `${Hellotext.session}:${customerOf(token)}`
    const body = { session: Hellotext.session }

    if (cartId && storage(window, 'getItem', cartKey) !== reportedCart) body.cart_id = cartId
    if (token && storage(window, 'getItem', customerKey) !== reportedCustomer) body.customer_token = token
    if (!body.cart_id && !body.customer_token) return cartId

    const response = await window.fetch(`${apiRoot}/big_commerce/sessions`, {
      method: 'POST',
      headers: Hellotext.headers,
      body: JSON.stringify(body),
    })
    if (!response.ok) return cartId

    if (body.cart_id) storage(window, 'setItem', cartKey, reportedCart)
    if (body.customer_token) storage(window, 'setItem', customerKey, reportedCustomer)
    return cartId
  }

  function send(Hellotext, event) {
    if (event) Promise.resolve(Hellotext.track(event.action, event.params)).catch(() => {})
  }

  // A Webchat product card's reference is the `productId:variantId` the Storefront Cart API takes.
  function lineFrom(item) {
    if (!item || (item.source && item.source !== SOURCE)) return null

    const [productId, variantId] = String(item.reference || '').split(':').map(Number)
    if (!productId) return null

    return { productId, ...(variantId ? { variantId } : {}), quantity: Number(item.quantity) || 1 }
  }

  function cartLines(cart) {
    const items = (cart && cart.lineItems) || {}
    return [...(items.physicalItems || []), ...(items.digitalItems || [])]
  }

  // Cornerstone, and the themes built on it, redraw the header count on this event. Others show it on the next page.
  function refreshCartCount(window, cart) {
    const $ = window.jQuery || window.$
    if (typeof $ !== 'function') return

    try {
      $('body').trigger('cart-quantity-update', cartLines(cart).reduce((sum, line) => sum + (Number(line.quantity) || 0), 0))
    } catch (_) {}
  }

  // Adds what a Webchat product card asks for to the shopper's cart, as the VTEX scripts do. The storefront fires no
  // BODL event for it, so cart.added is tracked here, with the message that sold it.
  async function addToCart(window, Hellotext, state, data) {
    const lineItems = ((data && data.object_parameters && data.object_parameters.items) || []).map(lineFrom).filter(Boolean)
    if (!lineItems.length) return

    const cartId = await currentCartId(window).catch(() => null)
    const response = await window.fetch(cartId ? `/api/storefront/carts/${cartId}/items` : '/api/storefront/carts', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lineItems }),
    })
    // Refused for a product that needs a choice from the shopper (a size, an engraving), or no longer on sale.
    if (!response.ok) return

    const cart = await response.json()
    refreshCartCount(window, cart)
    if (!state.tracking) return

    const lines = cartLines(cart)
    const added = lineItems.map(item => {
      const line = lines.find(it => it.productId === item.productId && (!item.variantId || it.variantId === item.variantId)) || {}
      return { product_id: item.productId, variant_id: item.variantId || line.variantId, product_name: line.name, sku: line.sku, sale_price: line.salePrice, quantity: item.quantity }
    })
    const event = eventFrom('cart.added', { line_items: added, currency: cart.currency && cart.currency.code }, cart.id)
    if (event && data.source) event.params.source = data.source

    send(Hellotext, event)
    if (state.report) state.report()
  }

  // Answers the session report, so a cart added from Webchat is reported too.
  function startTracking(window, Hellotext, clientId, apiRoot) {
    send(Hellotext, pageView(window))

    // BigCommerce deletes the cart with its last item, so that removal is reported with the cart seen before it.
    let lastCartId = null
    const remember = cartId => {
      if (cartId) lastCartId = cartId
      return cartId
    }

    const report = () => reportSession(window, Hellotext, clientId, apiRoot).then(remember).catch(() => {})
    report()

    const bodl = window.bodlEvents
    if (!bodl) return report

    SUBSCRIPTIONS.forEach(([namespace, method, action]) => {
      const subscribe = bodl[namespace] && bodl[namespace][method]
      if (typeof subscribe !== 'function') return

      subscribe.call(bodl[namespace], async payload => {
        const cartId = namespace === 'cart' ? remember(await currentCartId(window).catch(() => null)) || lastCartId : null

        send(Hellotext, eventFrom(action, payload, cartId, action === 'product.viewed' ? pageDetails(window) : {}))
        if (namespace === 'cart') report()
      })
    })

    return report
  }

  function loadSdk(window, document, url) {
    if (window.Hellotext) return Promise.resolve(window.Hellotext)

    return new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = url || SDK_URL
      script.async = true
      script.onload = () => resolve(window.Hellotext)
      script.onerror = reject
      document.head.appendChild(script)
    })
  }

  // Copies that arrive while the SDK is still loading wait for that start, so the SDK loads and starts once.
  function boot(window, document, state) {
    state.queue = (state.queue || Promise.resolve()).catch(() => {}).then(() => start(window, document, state))
    return state.queue
  }

  // Starts again only when the shopper accepted more without reloading the page.
  // Reads what was accepted only once the SDK is loaded, so copies that arrived meanwhile start with it.
  async function start(window, document, state) {
    const Hellotext = await loadSdk(window, document, state.sdkUrl)
    const parts = new Set(state.parts)
    const key = [...parts].sort().join(',')
    if (key === state.booted) return

    // Listened to before the SDK starts, as on VTEX, so nothing it emits while starting is missed.
    if (!state.listening && typeof Hellotext.on === 'function') {
      state.listening = true
      Hellotext.on('cart.added', data => addToCart(window, Hellotext, state, data).catch(() => {}))
    }

    // Marked only once it worked, so a later copy can try again after a failure.
    await Hellotext.initialize(state.business, { ...configFor(parts), ...(state.apiRoot ? { apiRoot: state.apiRoot } : {}) })
    state.booted = key

    // Before tracking starts, so a product view already carries its section.
    if (state.watching) setSection(Hellotext, state, state.section)
    else {
      state.watching = true
      watchSections(window, Hellotext, state)
    }

    if (parts.has('tracking') && !state.tracking) {
      state.tracking = true
      state.report = startTracking(window, Hellotext, state.clientId, state.apiRoot || API_ROOT)
    }
  }

  function install(window, document) {
    const query = new URL(document.currentScript.src).searchParams
    const state = (window[STATE_KEY] = window[STATE_KEY] || { parts: new Set() })

    state.parts.add(query.get('part'))
    state.business = query.get('business')
    state.clientId = query.get('client')
    state.apiRoot = query.get('api')
    state.sdkUrl = query.get('sdk')

    const run = () => boot(window, document, state).catch(() => {})

    // The copies load one after another: waiting for the page lets one start see them all.
    if (document.readyState === 'complete') window.setTimeout(run, 0)
    else if (!state.waiting) {
      state.waiting = true
      window.addEventListener('load', run, { once: true })
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { configFor, eventFrom, reportSession, startTracking, addToCart, watchSections, boot, install }
  } else {
    install(window, document)
  }
})()
