const test = require('node:test')
const assert = require('node:assert')
const { configFor, eventFrom, reportSession, startTracking, boot } = require('./bridge')

const sessionStorage = () => {
  const data = new Map()
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
}

const json = (body, ok = true) => ({ ok, json: async () => body })

function fakeWindow(routes = {}) {
  const calls = []
  return {
    calls,
    sessionStorage: sessionStorage(),
    fetch: async (url, options) => {
      calls.push({ url, options })
      const route = Object.keys(routes).find(key => url.includes(key))
      return route ? routes[route] : json({}, false)
    },
  }
}

const hellotext = () => ({ session: 'session-1', headers: { Authorization: 'Bearer b' }, events: [], track(action, params) { this.events.push([action, params]); return Promise.resolve() } })

test('starts only what the shopper accepted', () => {
  assert.deepStrictEqual(configFor(new Set(['widgets'])), { tracking: false, popup: false, push: false })
  assert.deepStrictEqual(configFor(new Set(['popup'])), { tracking: false, webchat: false, whatsappWidget: false })
  assert.deepStrictEqual(configFor(new Set(['tracking'])), { tracking: true, webchat: false, whatsappWidget: false, popup: false, push: false })
  assert.deepStrictEqual(configFor(new Set(['widgets', 'popup', 'tracking'])), { tracking: true })
})

test('maps a cart line to the variant the backend stores', () => {
  const event = eventFrom('cart.added', { line_items: [{ product_id: 77, variant_id: 701, quantity: 2, product_name: 'Tee', sku: 'T' }] })

  assert.strictEqual(event.action, 'cart.added')
  assert.deepStrictEqual(event.params.object_parameters.items[0], {
    quantity: 2,
    product: { reference: 'variant:701', name: 'Tee', source: 'big_commerce', sku: 'T', product: { reference: '77', name: 'Tee', source: 'big_commerce' } },
  })
})

test('uses the product when BigCommerce names no variant', () => {
  const event = eventFrom('product.viewed', { line_items: [{ product_id: 77, name: 'Tee' }] })

  assert.deepStrictEqual(event.params.object_parameters, { reference: '77', name: 'Tee', source: 'big_commerce' })
})

test('ignores an event with nothing in it', () => {
  assert.strictEqual(eventFrom('cart.added', {}), null)
  assert.strictEqual(eventFrom('product.viewed', null), null)
})

test('reports the cart and the signed-in shopper once', async () => {
  const window = fakeWindow({ '/api/storefront/carts': json([{ id: 'cart-1' }]), 'current.jwt': json({ token: 'jwt' }), '/big_commerce/sessions': json({}) })
  const Hellotext = hellotext()

  await reportSession(window, Hellotext, 'client')
  await reportSession(window, Hellotext, 'client')

  const reports = window.calls.filter(call => call.url.includes('/big_commerce/sessions'))
  assert.strictEqual(reports.length, 1)
  assert.deepStrictEqual(JSON.parse(reports[0].options.body), { session: 'session-1', cart_id: 'cart-1', customer_token: 'jwt' })
})

test('reports again when the cart changes', async () => {
  const routes = { '/api/storefront/carts': json([{ id: 'cart-1' }]), '/big_commerce/sessions': json({}) }
  const window = fakeWindow(routes)
  const Hellotext = hellotext()

  await reportSession(window, Hellotext, null)
  routes['/api/storefront/carts'] = json([{ id: 'cart-2' }])
  await reportSession(window, Hellotext, null)

  assert.strictEqual(window.calls.filter(call => call.url.includes('/big_commerce/sessions')).length, 2)
})

test('reports nothing for a guest with an empty cart', async () => {
  const window = fakeWindow({ '/api/storefront/carts': json([]) })

  await reportSession(window, hellotext(), 'client')

  assert.strictEqual(window.calls.filter(call => call.url.includes('/big_commerce/sessions')).length, 0)
})

test('keeps working when session storage is blocked', async () => {
  const window = fakeWindow({ '/api/storefront/carts': json([{ id: 'cart-1' }]), '/big_commerce/sessions': json({}) })
  window.sessionStorage = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') } }

  await assert.doesNotReject(reportSession(window, hellotext(), null))
})

test('tracks the page and subscribes to the events BigCommerce offers', async () => {
  const handlers = {}
  const window = fakeWindow({ '/api/storefront/carts': json([{ id: 'cart-1' }]), '/big_commerce/sessions': json({}) })
  window.bodlEvents = { cart: { addItem: callback => { handlers.add = callback } }, product: {} }
  const Hellotext = hellotext()

  startTracking(window, Hellotext, null)
  await handlers.add({ line_items: [{ product_id: 1, quantity: 1 }] })

  assert.deepStrictEqual(Hellotext.events.map(([action]) => action), ['page.viewed', 'cart.added'])
  assert.strictEqual(Hellotext.events[1][1].object_parameters.reference, 'cart-1')
})

test('starts once for several copies, and again only when more was accepted', async () => {
  const initialized = []
  const Hellotext = { ...hellotext(), initialize: async (business, config) => initialized.push([business, config]) }
  const window = { ...fakeWindow(), Hellotext }
  const state = { parts: new Set(['widgets']), business: 'b' }

  await boot(window, {}, state)
  await boot(window, {}, state)
  assert.strictEqual(initialized.length, 1)

  state.parts.add('tracking')
  await boot(window, {}, state)

  assert.strictEqual(initialized.length, 2)
  assert.strictEqual(initialized[1][1].tracking, true)
  assert.deepStrictEqual(Hellotext.events.map(([action]) => action), ['page.viewed'])
})
