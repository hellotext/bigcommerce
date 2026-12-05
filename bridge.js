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

  function itemFrom(line) {
    const reference = line.variant_id ? `variant:${line.variant_id}` : String(line.product_id)

    return {
      quantity: Number(line.quantity) || 1,
      product: {
        reference,
        name: line.product_name || line.name,
        source: SOURCE,
        ...(line.sku ? { sku: line.sku } : {}),
        ...(line.variant_id ? { product: { reference: String(line.product_id), name: line.product_name || line.name, source: SOURCE } } : {}),
      },
    }
  }

  // The cart keeps BigCommerce's id, so the backend finds the same cart when BigCommerce reports it abandoned.
  function eventFrom(action, payload, cartId) {
    const items = (payload && payload.line_items) || []

    if (action === 'product.viewed') return items[0] ? { action, params: { object_parameters: itemFrom(items[0]).product } } : null
    if (!items.length) return null

    return { action, params: { object_parameters: { source: SOURCE, ...(cartId ? { reference: cartId } : {}), items: items.map(itemFrom) } } }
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

  function startTracking(window, Hellotext, clientId, apiRoot) {
    send(Hellotext, { action: 'page.viewed', params: {} })

    // BigCommerce deletes the cart with its last item, so that removal is reported with the cart seen before it.
    let lastCartId = null
    const remember = cartId => {
      if (cartId) lastCartId = cartId
      return cartId
    }

    const report = () => reportSession(window, Hellotext, clientId, apiRoot).then(remember).catch(() => {})
    report()

    const bodl = window.bodlEvents
    if (!bodl) return

    SUBSCRIPTIONS.forEach(([namespace, method, action]) => {
      const subscribe = bodl[namespace] && bodl[namespace][method]
      if (typeof subscribe !== 'function') return

      subscribe.call(bodl[namespace], async payload => {
        const cartId = namespace === 'cart' ? remember(await currentCartId(window).catch(() => null)) || lastCartId : null

        send(Hellotext, eventFrom(action, payload, cartId))
        if (namespace === 'cart') report()
      })
    })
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

    // Marked only once it worked, so a later copy can try again after a failure.
    await Hellotext.initialize(state.business, { ...configFor(parts), ...(state.apiRoot ? { apiRoot: state.apiRoot } : {}) })
    state.booted = key

    if (parts.has('tracking') && !state.tracking) {
      state.tracking = true
      startTracking(window, Hellotext, state.clientId, state.apiRoot || API_ROOT)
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
    module.exports = { configFor, eventFrom, reportSession, startTracking, boot, install }
  } else {
    install(window, document)
  }
})()
