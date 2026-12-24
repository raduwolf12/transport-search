'use strict'
const test = require('node:test')
const assert = require('node:assert')
const Module = require('node:module')

// The host provides the SDK at runtime; definePlugin just returns the definition.
const load = Module._load
Module._load = (id, ...rest) => (id === 'trek-plugin-sdk' ? { definePlugin: p => p } : load(id, ...rest))
const plugin = require('../server/index.js')

const call = async (path, req, ctx) => JSON.parse((await plugin.routes.find(r => r.path === path).handler(req, ctx)).body)

// `currency` differs per test because the plugin caches rates by trip currency.
function makeCtx(currency, rates) {
  const saved = []
  return {
    saved,
    log: { info() {} },
    trips: { listMine: async () => [{ id: 1, currency }], getDays: async () => [] },
    rates: { get: async () => { if (!rates) throw new Error('rates down'); return rates } },
    reservations: { create: async (_id, payload) => { saved.push(payload); return { id: 1 } } },
  }
}
const save = async (ctx, trip, people) => {
  const res = await call('/save-transport', { body: { tripId: 1, people, trip: { mode: 'Flight', ...trip } } }, ctx)
  assert.equal(res.ok, true)
  return ctx.saved[0]
}

test('booking URL carries the date and travellers', async () => {
  const { url } = await call('/book-url', { query: { tripKey: 'k', godate: '2027-02-17 06:50:00', fromSlug: 'tokyo', toSlug: 'sapporo', people: '2' } })
  const u = new URL(url)
  assert.equal(u.pathname, '/en/travel/tokyo/sapporo')
  assert.equal(u.searchParams.get('date'), '2027-02-17')
  assert.equal(u.searchParams.get('people'), '2')
  assert.equal(u.searchParams.get('adults'), '2')
})

test('cost is the per-person fare times travellers', async () => {
  const p = await save(makeCtx('EUR', {}), { price: { value: 37.5, currency: 'EUR' } }, 2)
  assert.equal(p.create_budget_entry.total_price, 75)
})

test('per-vehicle fares are not multiplied', async () => {
  const p = await save(makeCtx('EUR', {}), { perVehicle: true, price: { value: 50, currency: 'EUR' } }, 3)
  assert.equal(p.create_budget_entry.total_price, 50)
})

test('a fare that cannot be converted is noted, not added to Costs', async () => {
  const p = await save(makeCtx('SEK', null), { price: { value: 6000, currency: 'JPY' } }, 1)
  assert.equal(p.create_budget_entry, undefined)
  assert.match(p.notes, /JPY 6000/)
})

test('recheck goes through traveling.com with the token, and converts prices', async t => {
  const raw = { id: 'a', vehclasses: ['avia'], travel_options: [{ trip_key: 'k', is_multi_pax: true, price: { value: 1600, fxcode: 'JPY' } }] }
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ trips: [raw] }) }))
  const { trips } = await call('/recheck', { body: { urls: ['https://recheck10.12go.com/x'], token: 'tok', tripId: 1 } }, makeCtx('CHF', { JPY: 160 }))
  const [url, { headers }] = fetchMock.mock.calls[0].arguments
  assert.equal(new URL(url).host, 'traveling.com')
  assert.equal(headers.recheckURL, 'https://recheck10.12go.com/x')
  assert.equal(headers.token, 'tok')
  assert.equal(trips[0].price.display, 'CHF 10')
  assert.equal(trips[0].perVehicle, true)
})

test('each logo is sent once, and oversized ones are skipped', async t => {
  const trip = (id, path) => ({ id, operators: [{ name: id, logo: { path } }] })
  const raw = [trip('a', 'images/small.png'), trip('b', 'images/small.png'), trip('c', 'images/huge.png')]
  t.mock.method(globalThis, 'fetch', async url => ({
    ok: true,
    headers: new Headers({ 'content-type': 'image/png' }),
    json: async () => ({ trips: raw }),
    arrayBuffer: async () => new ArrayBuffer(url.includes('huge') ? 200 * 1024 : 3),
  }))
  const { trips, logos } = await call('/search', { query: { fromId: '1', toId: '2', date: '2027-02-17' } }, makeCtx('EUR', {}))
  assert.deepEqual(logos, { 'images/small.png': 'data:image/png;base64,AAAA' })
  assert.equal(trips[1].operators[0].logo, 'images/small.png')
})
