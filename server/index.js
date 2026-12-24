'use strict'
const { definePlugin } = require('trek-plugin-sdk')

function safeJson(status, obj) {
  try { return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) } }
  catch (e) { return { status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: String(e) }) } }
}

async function tryAttempt(fn) {
  try { return await fn() } catch (e) { return { error: e?.message || String(e) } }
}

// A user's own key/value always wins; the instance-wide admin default
// (ctx.config, set once under Admin → Plugins → Instance settings) only
// covers users who haven't configured their own.
async function resolveSetting(ctx, userKey, instanceKey) {
  const userValue = await ctx.settings.get(userKey)
  if (userValue) return userValue
  return ctx.config?.[instanceKey] || undefined
}

// Shared headers that mimic a real browser request
const HEADERS = {
  'accept': 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
  'x-onetwogo-nuxt': 'true',
  'referer': 'https://traveling.com/en',
}

async function fetchJson(url, _ctx) {
  const res = await fetch(url, { headers: HEADERS })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`)
  return res.json()
}

// ── Operator logo proxy ──────────────────────────────────────────────────────
// The sandboxed iframe's CSP only allows img-src 'self' data: blob: — a raw
// https://i.12go.co/... <img src> is blocked. Fetch each distinct logo
// once server-side (network access is fine there — http:outbound:i.12go.co
// is granted) and inline it as a data: URI, which the CSP always allows.
// In-process cache, capped, so repeat operators (same airline across many
// results/searches) cost one fetch for the life of the plugin process.
const LOGO_CACHE_MAX = 300
const LOGO_MAX_BYTES = 100 * 1024 // some originals are ~700 KB, far too much for a small icon
const logoCache = new Map() // path -> data: URI | null (null = fetch failed, don't retry endlessly)

async function fetchLogoDataUri(path) {
  if (!path) return null
  if (logoCache.has(path)) return logoCache.get(path)
  let result = null
  try {
    const res = await fetch(`https://i.12go.co/${path}`, { signal: AbortSignal.timeout(5000) })
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer())
      const contentType = res.headers.get('content-type') || 'image/png'
      if (buf.length <= LOGO_MAX_BYTES) result = `data:${contentType};base64,${buf.toString('base64')}`
    }
  } catch (_e) { /* leave result null, e.g. a broken/expired logo path */ }
  if (logoCache.size >= LOGO_CACHE_MAX) logoCache.delete(logoCache.keys().next().value)
  logoCache.set(path, result)
  return result
}

// path -> data: URI for every distinct operator logo in `trips`. Sent once per
// response, beside the trips: inlined per trip, 444 results came to 164 MB.
async function collectLogos(trips) {
  const paths = [...new Set(trips.flatMap(t => t.operators.map(o => o.logo)).filter(Boolean))]
  const entries = await Promise.all(paths.map(async p => [p, await fetchLogoDataUri(p)]))
  return Object.fromEntries(entries.filter(([, uri]) => uri))
}

// ── Trip-currency conversion (rates:read) ────────────────────────────────────
// traveling.com prices each fare in whatever currency the fare itself is
// quoted in (a single search commonly mixes USD/EUR/GBP/etc) — riders want to
// see everything in the trip's own currency instead. ctx.rates.get(base)
// resolves a map of quote-currency -> rate PER 1 UNIT OF base, so converting
// an amount FROM `fromCurrency` INTO `base` means dividing by rates[fromCurrency].
const ratesCache = new Map() // base currency -> { rates, ts }
const RATES_CACHE_TTL_MS = 60 * 60 * 1000 // host says "cached upstream" anyway; just avoid a call per request

async function getRatesCached(ctx, base) {
  const key = String(base).toUpperCase()
  const cached = ratesCache.get(key)
  if (cached && Date.now() - cached.ts < RATES_CACHE_TTL_MS) return cached.rates
  const rates = await ctx.rates.get(key)
  if (rates) ratesCache.set(key, { rates, ts: Date.now() })
  return rates
}

async function getTripCurrency(ctx, tripId) {
  if (!tripId) return null
  try {
    const trips = await ctx.trips.listMine()
    return (trips || []).find(t => t.id === Number(tripId))?.currency || null
  } catch (_e) { return null }
}

// Converts `amount` (quoted in `fromCurrency`) into `tripCurrency`. Falls back
// to returning it unconverted (with `converted: false`) whenever either
// currency is missing, they already match, or the rates broker can't help —
// never throws, so a rates outage degrades to "show native currency" instead
// of breaking the whole response.
async function convertToTripCurrency(ctx, amount, fromCurrency, tripCurrency) {
  if (!amount || !fromCurrency) return { amount, currency: fromCurrency, converted: false }
  if (!tripCurrency || tripCurrency.toUpperCase() === fromCurrency.toUpperCase()) {
    return { amount, currency: tripCurrency || fromCurrency, converted: false }
  }
  try {
    const rates = await getRatesCached(ctx, tripCurrency)
    const rate = rates?.[fromCurrency.toUpperCase()]
    if (rate > 0) {
      const converted = Math.round((amount / rate) * 100) / 100
      return { amount: converted, currency: tripCurrency, converted: true, rate }
    }
  } catch (_e) { /* fall through to unconverted */ }
  return { amount, currency: fromCurrency, converted: false }
}

// Walks a normalized trips array, converting each trip's price into
// `tripCurrency` in place. One rates lookup total (getRatesCached caches by
// base=tripCurrency, and that single map already covers every quote currency).
async function convertTripsPricesToCurrency(trips, tripCurrency, ctx) {
  if (!tripCurrency) return trips
  for (const t of trips) {
    if (!t || !t.price || !t.price.value || !t.price.currency) continue
    const r = await convertToTripCurrency(ctx, t.price.value, t.price.currency, tripCurrency)
    if (!r.converted) continue
    t.price.value = r.amount
    t.price.currency = r.currency
    t.price.display = `${r.currency} ${Number(r.amount).toFixed(0)}`
  }
  return trips
}

// Everything a raw upstream trips array needs before it reaches the client.
async function prepareTrips(rawTrips, tripCurrency, ctx) {
  const trips = rawTrips.filter(Boolean).map(normalizeTrip)
  const logos = await collectLogos(trips)
  return { trips: await convertTripsPricesToCurrency(trips, tripCurrency, ctx), logos }
}

// Same idea for rail passes — each class option's minPrice is
// { value, fxcode } rather than { value, currency }, but otherwise identical.
async function convertPassesToCurrency(passes, tripCurrency, ctx) {
  if (!tripCurrency) return passes
  for (const p of passes) {
    for (const c of p.classes || []) {
      if (!c.minPrice || !c.minPrice.value || !c.minPrice.fxcode) continue
      const r = await convertToTripCurrency(ctx, c.minPrice.value, c.minPrice.fxcode, tripCurrency)
      if (!r.converted) continue
      c.minPrice = { value: r.amount, fxcode: r.currency }
    }
  }
  return passes
}

// ── Supplemental Nordic domestic transit (Trafiklab/ResRobot for Sweden,
// Rejseplanen for Denmark) ──────────────────────────────────────────────────
// Traveling.com's own train coverage inside Sweden/Denmark is sometimes thin;
// both providers cover their whole country's public transport (train/bus/
// metro/tram/ferry) and are used here strictly as a same-country fallback/
// supplement, not a replacement — and both happen to be the same underlying
// HAFAS REST dialect, so they share all the parsing below.
const HAFAS_PROVIDERS = {
  trafiklab: { source: 'trafiklab', baseUrl: 'https://api.resrobot.se/v2.1', settingsKey: 'trafiklab_api_key', instanceSettingsKey: 'trafiklab_api_key_instance', countryCode: 'SE', attribution: 'Trafiklab.se' },
  rejseplanen: { source: 'rejseplanen', baseUrl: 'https://www.rejseplanen.dk/api', settingsKey: 'rejseplanen_api_key', instanceSettingsKey: 'rejseplanen_api_key_instance', countryCode: 'DK', attribution: 'Rejseplanen (rejseplanen.dk)' },
}

// "PT2H15M" / "PT45M" -> minutes
function parseIsoDuration(iso) {
  if (!iso) return null
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?$/.exec(iso)
  if (!m) return null
  return Number(m[1] || 0) * 60 + Number(m[2] || 0)
}

function hafasDateTimeToStr(date, time) {
  if (!date) return null
  const t = time || '00:00:00'
  return `${date} ${t.length === 5 ? t + ':00' : t}`
}

// catOut/product naming is a HAFAS convention that varies a bit by region and
// language (sv/da) — this is a best-effort keyword mapping onto this plugin's
// existing mode vocabulary (Flight/Bus/Train/Transfer/Ferry), not an
// exhaustive enum.
function mapHafasMode(product) {
  const name = ((product?.catOutL || product?.name || product?.catOut || '') + '').toLowerCase()
  if (/tåg|tog|train|pendel|regional|snabb|intercity|lyn|express/.test(name)) return 'Train'
  if (/tunnelbana|metro|subway|spårvagn|letbane|tram/.test(name)) return 'Transfer'
  if (/färja|ferry|båt|boat|færge/.test(name)) return 'Ferry'
  if (/flyg|fly\b|air|flight/.test(name)) return 'Flight'
  return 'Bus'
}

// Traveling.com's own place data is transliterated to ASCII ("Malmo",
// "Goteborg", "Copenhagen"), but these HAFAS stop databases are spelled
// natively ("Malmö", "Göteborg", "København") — an unrestored name can miss
// even with fuzzy matching. Small fixup table for the common cases across
// both countries; extend as more come up.
const NORDIC_NAME_FIX = {
  malmo: 'Malmö', goteborg: 'Göteborg', gothenburg: 'Göteborg', orebro: 'Örebro',
  umea: 'Umeå', vasteras: 'Västerås', jonkoping: 'Jönköping', linkoping: 'Linköping',
  norrkoping: 'Norrköping', ornskoldsvik: 'Örnsköldsvik', skovde: 'Skövde',
  vaxjo: 'Växjö', ostersund: 'Östersund', gavle: 'Gävle', boras: 'Borås',
  molndal: 'Mölndal', harnosand: 'Härnösand', sodertalje: 'Södertälje',
  hassleholm: 'Hässleholm', angelholm: 'Ängelholm',
  copenhagen: 'København', kobenhavn: 'København', koebenhavn: 'København',
  elsinore: 'Helsingør', helsingor: 'Helsingør', koge: 'Køge', naestved: 'Næstved',
  sonderborg: 'Sønderborg', nykobing: 'Nykøbing', ronne: 'Rønne', arhus: 'Aarhus',
}

// These HAFAS-derived JSON APIs commonly collapse a single-element array to a
// bare object (a leftover of their XML origins) — normalize either shape.
function toArray(x) { return x == null ? [] : Array.isArray(x) ? x : [x] }

async function hafasLocationNameRaw(baseUrl, input, apiKey, ctx, label) {
  const url = `${baseUrl}/location.name?input=${encodeURIComponent(input)}&format=json&accessId=${encodeURIComponent(apiKey)}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HAFAS location.name HTTP ${res.status}`)
  const data = await res.json()
  // Real (observed live) shape: { stopLocationOrCoordLocation: [{ StopLocation: {...} }, ...] }
  // at the ROOT — no "LocationList" wrapper, despite some docs implying one.
  // Kept both root and LocationList-nested paths since HAFAS deployments vary.
  const nested = toArray(data?.stopLocationOrCoordLocation ?? data?.LocationList?.stopLocationOrCoordLocation)
    .map(x => x?.StopLocation || x).filter(Boolean)
  const flat = toArray(data?.StopLocation ?? data?.LocationList?.StopLocation)
  const stops = flat.length ? flat : nested
  ctx?.log?.info?.(`HAFAS location.name(${baseUrl}, ${label}="${input}"): ${stops.length} hit(s), raw keys: ${Object.keys(data || {}).join(',')}`)
  return stops[0] || null
}

async function hafasLocationSearch(baseUrl, name, apiKey, ctx) {
  // Trailing "?" turns on fuzzy/substring matching. Try that, then an exact
  // match, then — if this is a name known to lose a diacritic in transit —
  // the same two attempts with the diacritic restored.
  const fixed = NORDIC_NAME_FIX[name.trim().toLowerCase()]
  const attempts = fixed ? [name + '?', name, fixed + '?', fixed] : [name + '?', name]
  for (const input of attempts) {
    const hit = await hafasLocationNameRaw(baseUrl, input, apiKey, ctx, name)
    if (hit) return hit
  }
  return null
}

async function hafasTrip(baseUrl, originId, destId, date, time, apiKey) {
  const url = `${baseUrl}/trip?format=json&originId=${encodeURIComponent(originId)}&destId=${encodeURIComponent(destId)}` +
    `&date=${encodeURIComponent(date)}${time ? `&time=${encodeURIComponent(time)}` : ''}&accessId=${encodeURIComponent(apiKey)}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HAFAS trip HTTP ${res.status}`)
  const data = await res.json()
  return toArray(data?.TripList?.Trip || data?.Trip)
}

function hafasPlace(o, countryCode) {
  if (!o) return null
  return { id: null, name: o.name, nameFull: o.name, code: null, countryCode, lat: o.lat, lng: o.lon }
}

function normalizeHafasTrip(trip, i, provider) {
  const legs = toArray(trip?.LegList?.Leg)
  const realLegs = legs.filter(l => toArray(l?.Product).length)
  const origin = trip?.Origin || {}
  const destination = trip?.Destination || {}
  const cc = provider.countryCode

  const segments = realLegs.map(leg => {
    const product = toArray(leg.Product)[0] || {}
    return {
      depTime: hafasDateTimeToStr(leg.Origin?.date, leg.Origin?.time),
      arrTime: hafasDateTimeToStr(leg.Destination?.date, leg.Destination?.time),
      durationMin: parseIsoDuration(leg.duration),
      from: hafasPlace(leg.Origin, cc),
      to: hafasPlace(leg.Destination, cc),
      operator: product.operator || null,
      flightNo: product.line || null,
      class: null,
    }
  })

  // The gap between consecutive real legs (covers WALK/TRSF transfer legs
  // without needing to parse each one individually).
  const layovers = []
  for (let s = 1; s < segments.length; s++) {
    layovers.push({ durationMin: null, description: `Change at ${realLegs[s]?.Origin?.name || ''}` })
  }

  const operators = []
  segments.forEach(s => { if (s.operator && !operators.find(o => o.name === s.operator)) operators.push({ id: null, name: s.operator, logo: null, rating: null }) })

  return {
    id: provider.source + '-' + i,
    tripKey: null,
    isBookable: false,
    vehclass: 'transit',
    mode: mapHafasMode(toArray(realLegs[0]?.Product)[0]),
    depTime: hafasDateTimeToStr(origin.date, origin.time),
    arrTime: hafasDateTimeToStr(destination.date, destination.time),
    durationMin: parseIsoDuration(trip?.duration),
    from: hafasPlace(origin, cc),
    to: hafasPlace(destination, cc),
    operators,
    price: { value: null, currency: null, display: null },
    class: null,
    seats: null,
    isRefundable: false,
    features: [{ key: 'source_' + provider.source, text: 'Data from ' + provider.attribution, type: 'default', variant: 'info' }],
    segments,
    layovers,
    isMultiSegment: segments.length > 1,
    addToCartParams: null,
    source: provider.source,
  }
}

// ── Supplemental worldwide domestic transit (Transitous / MOTIS) ───────────
// Free, open, community-run, NO API key at all — the best-fit fallback when
// it has coverage, tried first among the generic (non-Nordic) providers.
// Their terms require a descriptive User-Agent (app + real contact) and a
// visible link to https://transitous.org/sources/ wherever results are
// shown, plus OSM attribution — so this is gated on a contact string being
// configured rather than ever sending an anonymous/non-compliant request to
// their volunteer-run, best-effort infrastructure.
const TRANSITOUS_BASE = 'https://api.transitous.org/api'
const TRANSITOUS_CONTACT_SETTINGS_KEY = 'transitous_contact'
const TRANSITOUS_CONTACT_INSTANCE_SETTINGS_KEY = 'transitous_contact_instance'
const TRANSITOUS_MONTHLY_CAP = 900 // no published limit; same self-imposed courtesy cap as the other providers

// Full transit-mode enum verified against MOTIS's own OpenAPI spec (not an
// AI-summarized guess) — `RAIL` is a wildcard that expands to a whole family
// of more specific values (HIGHSPEED_RAIL/LONG_DISTANCE/NIGHT_RAIL/etc.), and
// real legs use the specific one (e.g. REGIONAL_RAIL for "InterRegional
// Călători"), not the bare "RAIL" value — missing any of these silently fell
// through to the wrong default.
const MOTIS_MODE_MAP = {
  RAIL: 'Train', HIGHSPEED_RAIL: 'Train', LONG_DISTANCE: 'Train', NIGHT_RAIL: 'Train',
  REGIONAL_FAST_RAIL: 'Train', REGIONAL_RAIL: 'Train', SUBURBAN: 'Train',
  BUS: 'Bus', COACH: 'Bus',
  SUBWAY: 'Transfer', METRO: 'Transfer', TRAM: 'Transfer', FUNICULAR: 'Transfer',
  AERIAL_LIFT: 'Transfer', AREAL_LIFT: 'Transfer', CABLE_CAR: 'Transfer',
  FERRY: 'Ferry',
  AIRPLANE: 'Flight',
}
function mapMotisMode(mode) { return MOTIS_MODE_MAP[(mode || '').toUpperCase()] || 'Bus' }

function transitousHeaders(contact) {
  return { 'User-Agent': `transport-search-trek-plugin/1.0 (${contact})` }
}

async function transitousGeocode(name, contact, ctx) {
  await consumeQuota(ctx, 'transitous', TRANSITOUS_MONTHLY_CAP)
  const url = `${TRANSITOUS_BASE}/v1/geocode?text=${encodeURIComponent(name)}&type=STOP&numResults=5`
  const res = await fetch(url, { headers: transitousHeaders(contact) })
  if (!res.ok) throw new Error(`Transitous geocode HTTP ${res.status}`)
  const results = await res.json()
  const hit = Array.isArray(results) ? results[0] : null
  if (!hit) return null
  // Real (observed live) shape is flat — lat/lon/tz directly on the hit, not
  // nested under a "coordinate" object as some docs implied. `tz` is a real
  // per-stop IANA zone, better than any country-level guess.
  return { name: hit.name, lat: hit.lat, lon: hit.lon, tz: hit.tz || null, countryCode: hit.country || null }
}

async function transitousPlan(fromLat, fromLon, toLat, toLon, dateTimeUtcIso, contact, ctx) {
  await consumeQuota(ctx, 'transitous', TRANSITOUS_MONTHLY_CAP)
  const url = `${TRANSITOUS_BASE}/v6/plan?fromPlace=${fromLat},${fromLon}&toPlace=${toLat},${toLon}&time=${encodeURIComponent(dateTimeUtcIso)}`
  const res = await fetch(url, { headers: transitousHeaders(contact) })
  if (!res.ok) throw new Error(`Transitous plan HTTP ${res.status}`)
  const data = await res.json()
  return Array.isArray(data?.itineraries) ? data.itineraries : []
}

function normalizeTransitousItinerary(itin, i, countryCode, tz) {
  const legs = Array.isArray(itin.legs) ? itin.legs : []
  const realLegs = legs.filter(l => l.mode && l.mode !== 'WALK' && l.mode !== 'BIKE' && l.mode !== 'CAR')

  // Real (observed live) shape: lat/lon/tz are flat on the stop object, not
  // nested under a "coordinate" object as some docs implied — same mistake
  // as the geocode endpoint. Each stop carries its own tz; fall back to the
  // origin's tz (passed in) if a particular leg's stop omits it.
  function place(o) {
    if (!o) return null
    return { id: null, name: o.name, nameFull: o.name, code: null, countryCode, lat: o.lat, lng: o.lon }
  }

  const segments = realLegs.map(leg => {
    const legTz = leg.from?.tz || leg.to?.tz || tz
    const depMs = leg.startTime ? new Date(leg.startTime).getTime() : null
    const arrMs = leg.endTime ? new Date(leg.endTime).getTime() : null
    return {
      depTime: epochMsToLocalStrTz(depMs, legTz),
      arrTime: epochMsToLocalStrTz(arrMs, legTz),
      durationMin: (depMs != null && arrMs != null) ? Math.round((arrMs - depMs) / 60000) : null,
      from: place(leg.from),
      to: place(leg.to),
      operator: leg.agencyName || null,
      flightNo: leg.routeShortName || null,
      class: null,
    }
  })

  const layovers = []
  for (let s = 1; s < segments.length; s++) {
    layovers.push({ durationMin: null, description: `Change at ${segments[s].from?.name || ''}` })
  }

  const operators = []
  segments.forEach(s => { if (s.operator && !operators.find(o => o.name === s.operator)) operators.push({ id: null, name: s.operator, logo: null, rating: null }) })

  return {
    id: 'transitous-' + i,
    tripKey: null,
    isBookable: false,
    vehclass: 'transit',
    mode: mapMotisMode(realLegs[0]?.mode),
    depTime: segments[0]?.depTime || null,
    arrTime: segments[segments.length - 1]?.arrTime || null,
    durationMin: itin.duration != null ? Math.round(itin.duration / 60) : null,
    from: segments[0]?.from || null,
    to: segments[segments.length - 1]?.to || null,
    operators,
    price: { value: null, currency: null, display: null },
    class: null,
    seats: null,
    isRefundable: false,
    // Required by Transitous's terms: a visible link + OSM attribution
    // wherever results are shown (the client renders this as real <a> links).
    features: [{ key: 'source_transitous', text: 'Routing by Transitous · Map data © OpenStreetMap contributors', type: 'default', variant: 'info' }],
    segments,
    layovers,
    isMultiSegment: segments.length > 1,
    addToCartParams: null,
    source: 'transitous',
  }
}

// ── Supplemental worldwide domestic transit (Transitland) ─────────────────
// Fallback for any same-country route the Nordic HAFAS providers above don't
// cover. Transitland aggregates GTFS feeds worldwide and answers real trip
// queries via an OpenTripPlanner-backed routing API — coverage varies feed by
// feed, so this can come back empty even for a real route; that's expected.
// As of this beta, Interline scopes the Routing API to US operators only, so
// non-US searches will reliably return zero trips until that changes — this
// is written to degrade to empty results, not to error, so it's harmless to
// leave wired in for whenever coverage expands.
const TRANSITLAND_SETTINGS_KEY = 'transitland_api_key'
const TRANSITLAND_INSTANCE_SETTINGS_KEY = 'transitland_api_key_instance'
// Self-imposed courtesy cap. Kept under the real "Transitland Routing API -
// Beta" plan's own limit (1,000 routing queries/month) with some headroom,
// since that's the tighter of the two Transitland products this plugin uses
// (the base "Free" REST plan's own monthly quota, if any, isn't published).
// Counts actual outbound requests to transit.land — each search makes up to
// 3: 2 stop lookups (Free plan) + 1 plan call (Routing Beta plan).
const TRANSITLAND_MONTHLY_CAP = 900

// Persisted in the plugin's own SQLite (survives restarts), one row per
// (provider, month). Increments first, then checks — a tiny race between
// concurrent calls can overshoot the cap by a request or two, which is fine
// for a soft courtesy cap (this isn't a hard billing boundary).
async function consumeQuota(ctx, provider, cap) {
  await ctx.db.migrate('provider_quota_v1', 'CREATE TABLE IF NOT EXISTS provider_quota (provider TEXT NOT NULL, month TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (provider, month))')
  const month = new Date().toISOString().slice(0, 7) // 'YYYY-MM'
  await ctx.db.exec(
    'INSERT INTO provider_quota (provider, month, count) VALUES (?, ?, 1) ON CONFLICT(provider, month) DO UPDATE SET count = count + 1',
    provider, month,
  )
  const rows = await ctx.db.query('SELECT count FROM provider_quota WHERE provider = ? AND month = ?', provider, month)
  if ((rows[0]?.count || 0) > cap) {
    throw new Error(`${provider} monthly request cap (${cap}) reached for ${month} — try again next month`)
  }
}
async function transitlandQuotaConsume(ctx) { return consumeQuota(ctx, 'transitland', TRANSITLAND_MONTHLY_CAP) }

// OTP's `startTime`/`endTime` are UTC epoch-ms with no timezone field in the
// response at all — this maps a same-country query to its one dominant IANA
// zone so times display correctly. Multi-timezone countries aren't a concern
// here since every query this plugin makes is domestic (same country both
// ends); extend as more countries come up.
const COUNTRY_TIMEZONE = {
  RO: 'Europe/Bucharest', DE: 'Europe/Berlin', FR: 'Europe/Paris', NL: 'Europe/Amsterdam',
  BE: 'Europe/Brussels', AT: 'Europe/Vienna', CH: 'Europe/Zurich', IT: 'Europe/Rome',
  ES: 'Europe/Madrid', PT: 'Europe/Lisbon', PL: 'Europe/Warsaw', CZ: 'Europe/Prague',
  SK: 'Europe/Bratislava', HU: 'Europe/Budapest', HR: 'Europe/Zagreb', SI: 'Europe/Ljubljana',
  GR: 'Europe/Athens', BG: 'Europe/Sofia', RS: 'Europe/Belgrade', UA: 'Europe/Kyiv',
  GB: 'Europe/London', IE: 'Europe/Dublin', FI: 'Europe/Helsinki', EE: 'Europe/Tallinn',
  LV: 'Europe/Riga', LT: 'Europe/Vilnius', LU: 'Europe/Luxembourg',
}

function epochMsToLocalStrTz(ms, tz) {
  if (ms == null) return null
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(ms))
  const get = t => parts.find(p => p.type === t)?.value
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`
}
function epochMsToLocalStr(ms, countryCode) {
  return epochMsToLocalStrTz(ms, COUNTRY_TIMEZONE[countryCode] || 'UTC')
}

// OTP's own clean mode enum — no per-region keyword guessing needed here,
// unlike the HAFAS product-name matching above.
const OTP_MODE_MAP = {
  RAIL: 'Train', SUBWAY: 'Transfer', TRAM: 'Transfer', GONDOLA: 'Transfer',
  FUNICULAR: 'Transfer', CABLE_CAR: 'Transfer', BUS: 'Bus', FERRY: 'Ferry', AIRPLANE: 'Flight',
}
function mapOtpMode(mode) { return OTP_MODE_MAP[(mode || '').toUpperCase()] || 'Bus' }

async function transitlandStopSearch(name, apiKey, ctx) {
  await transitlandQuotaConsume(ctx)
  const url = `https://transit.land/api/v2/rest/stops?search=${encodeURIComponent(name)}&limit=5&api_key=${encodeURIComponent(apiKey)}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Transitland stops HTTP ${res.status}`)
  const data = await res.json()
  const stops = Array.isArray(data?.stops) ? data.stops : []
  ctx?.log?.info?.(`Transitland stops(${name}): ${stops.length} hit(s)`)
  const hit = stops[0]
  if (!hit) return null
  const [lon, lat] = hit.geometry?.coordinates || []
  return { name: hit.stop_name, lat, lon, countryCode: hit.place?.adm0_iso || null }
}

async function transitlandPlan(fromLat, fromLon, toLat, toLon, date, time, apiKey, ctx) {
  await transitlandQuotaConsume(ctx)
  const url = `https://transit.land/api/v2/routing/otp/plan?fromPlace=${fromLat},${fromLon}&toPlace=${toLat},${toLon}` +
    `&date=${encodeURIComponent(date)}&time=${encodeURIComponent(time || '08:00:00')}&api_key=${encodeURIComponent(apiKey)}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Transitland routing HTTP ${res.status}`)
  const data = await res.json()
  return data?.plan?.itineraries || []
}

function normalizeTransitlandTrip(itin, i, countryCode) {
  const legs = Array.isArray(itin.legs) ? itin.legs : []
  const realLegs = legs.filter(l => l.mode && l.mode !== 'WALK')

  function place(o) {
    if (!o) return null
    return { id: null, name: o.name, nameFull: o.name, code: null, countryCode, lat: o.lat, lng: o.lon }
  }

  const segments = realLegs.map(leg => ({
    depTime: epochMsToLocalStr(leg.startTime, countryCode),
    arrTime: epochMsToLocalStr(leg.endTime, countryCode),
    durationMin: leg.duration != null ? Math.round(leg.duration / 60) : null,
    from: place(leg.from),
    to: place(leg.to),
    operator: leg.agencyName || null,
    flightNo: leg.routeShortName || leg.routeLongName || null,
    class: null,
  }))

  const layovers = []
  for (let s = 1; s < segments.length; s++) {
    layovers.push({ durationMin: null, description: `Change at ${realLegs[s]?.from?.name || ''}` })
  }

  const operators = []
  segments.forEach(s => { if (s.operator && !operators.find(o => o.name === s.operator)) operators.push({ id: null, name: s.operator, logo: null, rating: null }) })

  const first = legs[0]
  const last = legs[legs.length - 1]

  return {
    id: 'transitland-' + i,
    tripKey: null,
    isBookable: false,
    vehclass: 'transit',
    mode: mapOtpMode(realLegs[0]?.mode),
    depTime: epochMsToLocalStr(itin.startTime, countryCode),
    arrTime: epochMsToLocalStr(itin.endTime, countryCode),
    durationMin: itin.duration != null ? Math.round(itin.duration / 60) : null,
    from: place(first?.from),
    to: place(last?.to),
    operators,
    price: { value: null, currency: null, display: null },
    class: null,
    seats: null,
    isRefundable: false,
    features: [{ key: 'source_transitland', text: 'Data from Transitland (transit.land)', type: 'default', variant: 'info' }],
    segments,
    layovers,
    isMultiSegment: segments.length > 1,
    addToCartParams: null,
    source: 'transitland',
  }
}

// ── Supplemental worldwide domestic transit (Google Routes API) ────────────
// Real global transit coverage (unlike Transitland's currently US-only
// routing beta), and origin/destination can be plain address strings — no
// separate geocoding step needed, one request per search. Unlike the other
// three providers this is a paid commercial API requiring a Google Cloud
// billing account; a self-imposed monthly cap (below) guards against runaway
// billing since Google just charges past its bundled free volume rather than
// hard-blocking like Transitland's 401.
const GOOGLE_ROUTES_SETTINGS_KEY = 'google_routes_api_key'
const GOOGLE_ROUTES_INSTANCE_SETTINGS_KEY = 'google_routes_api_key_instance'
const GOOGLE_ROUTES_MONTHLY_CAP = 9000 // headroom under the ~10k Compute Routes Essentials calls bundled free

const GOOGLE_VEHICLE_MODE_MAP = {
  RAIL: 'Train', HEAVY_RAIL: 'Train', HIGH_SPEED_TRAIN: 'Train', LONG_DISTANCE_TRAIN: 'Train',
  COMMUTER_TRAIN: 'Train', MONORAIL: 'Train',
  BUS: 'Bus', INTERCITY_BUS: 'Bus', TROLLEYBUS: 'Bus', SHARE_TAXI: 'Bus',
  SUBWAY: 'Transfer', METRO_RAIL: 'Transfer', TRAM: 'Transfer', CABLE_CAR: 'Transfer',
  GONDOLA_LIFT: 'Transfer', FUNICULAR: 'Transfer',
  FERRY: 'Ferry',
}
function mapGoogleVehicleMode(type) { return GOOGLE_VEHICLE_MODE_MAP[(type || '').toUpperCase()] || 'Bus' }

// The request needs departureTime as a UTC instant, but we only have the
// origin's LOCAL wall-clock date+time — convert using the same country-level
// zone guess used for Transitland (fine: every query here is domestic).
function localDateTimeToUtcIso(dateStr, timeStr, tz) {
  const [y, mo, d] = dateStr.split('-').map(Number)
  const [h, mi, s] = (timeStr || '08:00:00').split(':').map(Number)
  const naiveUtcMs = Date.UTC(y, mo - 1, d, h, mi, s || 0)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(naiveUtcMs))
  const get = t => Number(parts.find(p => p.type === t)?.value)
  const asUtcIfLocal = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return new Date(naiveUtcMs - (asUtcIfLocal - naiveUtcMs)).toISOString()
}

// Converts one of Google's own RFC3339 instants using the IANA zone Google
// itself reports for that stop (localizedValues.*.timeZone) — more precise
// than the country-guess table since it's the API's own answer, not ours.
function googleInstantToLocalStr(iso, tz) {
  if (!iso) return null
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(iso))
  const get = t => parts.find(p => p.type === t)?.value
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`
}

async function googleComputeTransitRoutes(fromName, fromCountry, toName, toCountry, date, time, apiKey, ctx) {
  await consumeQuota(ctx, 'google_routes', GOOGLE_ROUTES_MONTHLY_CAP)
  const tz = COUNTRY_TIMEZONE[fromCountry] || 'UTC'
  const body = {
    origin: { address: `${fromName}, ${fromCountry}` },
    destination: { address: `${toName}, ${toCountry}` },
    travelMode: 'TRANSIT',
    departureTime: localDateTimeToUtcIso(date, time || '08:00:00', tz),
    computeAlternativeRoutes: true,
  }
  const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'routes.duration,routes.legs.duration,routes.legs.steps.transitDetails',
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const errBody = await res.text().catch(() => '')
    throw new Error(`Google Routes HTTP ${res.status}${errBody ? ': ' + errBody.slice(0, 200) : ''}`)
  }
  const data = await res.json()
  return Array.isArray(data?.routes) ? data.routes : []
}

function normalizeGoogleRoute(route, i, countryCode) {
  const leg = (route.legs || [])[0] || {}
  const steps = Array.isArray(leg.steps) ? leg.steps : []
  const transitSteps = steps.filter(s => s.transitDetails)

  function place(stop) {
    if (!stop) return null
    return { id: null, name: stop.name, nameFull: stop.name, code: null, countryCode, lat: stop.location?.latLng?.latitude, lng: stop.location?.latLng?.longitude }
  }

  const segments = transitSteps.map(step => {
    const td = step.transitDetails
    const sd = td.stopDetails || {}
    const tz = td.localizedValues?.arrivalTime?.timeZone || td.localizedValues?.departureTime?.timeZone
    const depMs = sd.departureTime ? new Date(sd.departureTime).getTime() : null
    const arrMs = sd.arrivalTime ? new Date(sd.arrivalTime).getTime() : null
    return {
      depTime: googleInstantToLocalStr(sd.departureTime, tz),
      arrTime: googleInstantToLocalStr(sd.arrivalTime, tz),
      durationMin: (depMs != null && arrMs != null) ? Math.round((arrMs - depMs) / 60000) : null,
      from: place(sd.departureStop),
      to: place(sd.arrivalStop),
      operator: (td.transitLine?.agencies || [])[0]?.name || null,
      flightNo: td.transitLine?.nameShort || td.transitLine?.name || null,
      class: null,
    }
  })

  const layovers = []
  for (let s = 1; s < segments.length; s++) {
    layovers.push({ durationMin: null, description: `Change at ${segments[s].from?.name || ''}` })
  }

  const operators = []
  segments.forEach(s => { if (s.operator && !operators.find(o => o.name === s.operator)) operators.push({ id: null, name: s.operator, logo: null, rating: null }) })

  const firstMode = transitSteps[0]?.transitDetails?.transitLine?.vehicle?.type
  const durSec = Number((route.duration || '0s').replace('s', '')) || null

  return {
    id: 'google-' + i,
    tripKey: null,
    isBookable: false,
    vehclass: 'transit',
    mode: mapGoogleVehicleMode(firstMode),
    depTime: segments[0]?.depTime || null,
    arrTime: segments[segments.length - 1]?.arrTime || null,
    durationMin: durSec ? Math.round(durSec / 60) : null,
    from: segments[0]?.from || null,
    to: segments[segments.length - 1]?.to || null,
    operators,
    price: { value: null, currency: null, display: null },
    class: null,
    seats: null,
    isRefundable: false,
    // Required by Google's Terms of Service when not shown on a Google Map.
    features: [{ key: 'source_google_routes', text: 'Powered by Google', type: 'default', variant: 'info' }],
    segments,
    layovers,
    isMultiSegment: segments.length > 1,
    addToCartParams: null,
    source: 'google_routes',
  }
}

// ── Core "try one provider" helpers ─────────────────────────────────────────
// Shared by both the automatic priority waterfall and an explicit
// single-provider request (Advanced Search mode) — each assumes its
// credential is already resolved and present, and always resolves (never
// throws) to { trips, source } or { trips: [], error }.
async function tryHafasProvider(provider, fromName, toName, date, time, apiKey, ctx) {
  try {
    const [origin, dest] = await Promise.all([
      hafasLocationSearch(provider.baseUrl, fromName, apiKey, ctx),
      hafasLocationSearch(provider.baseUrl, toName, apiKey, ctx),
    ])
    if (!origin || !dest) {
      return { trips: [], error: `stop lookup failed (${!origin ? `origin "${fromName}"` : `destination "${toName}"`} had no match)` }
    }
    const trips = await hafasTrip(provider.baseUrl, origin.extId || origin.id, dest.extId || dest.id, date, time, apiKey)
    return { trips: trips.map((t, i) => normalizeHafasTrip(t, i, provider)), source: provider.source }
  } catch (e) {
    ctx?.log?.info?.(`${provider.source} failed: ${e.message}`)
    return { trips: [], error: e.message }
  }
}

async function tryTransitous(fromName, toName, fc, date, time, contact, ctx) {
  try {
    const [origin, dest] = await Promise.all([
      transitousGeocode(fromName, contact, ctx),
      transitousGeocode(toName, contact, ctx),
    ])
    if (!origin || !dest) {
      return { trips: [], error: `stop lookup failed (${!origin ? `origin "${fromName}"` : `destination "${toName}"`} had no match)` }
    }
    // Prefer the origin's own real tz (from geocoding) over the country-level
    // guess table — only fall back if it's missing.
    const tz = origin.tz || COUNTRY_TIMEZONE[fc] || 'UTC'
    const depDateTime = localDateTimeToUtcIso(date, time || '08:00:00', tz)
    const itineraries = await transitousPlan(origin.lat, origin.lon, dest.lat, dest.lon, depDateTime, contact, ctx)
    return { trips: itineraries.map((it, i) => normalizeTransitousItinerary(it, i, origin.countryCode || fc, tz)), source: 'transitous' }
  } catch (e) {
    ctx?.log?.info?.(`Transitous failed: ${e.message}`)
    return { trips: [], error: e.message }
  }
}

async function tryGoogleRoutes(fromName, fc, toName, tc, date, time, apiKey, ctx) {
  try {
    const routes = await googleComputeTransitRoutes(fromName, fc, toName, tc, date, time, apiKey, ctx)
    return { trips: routes.map((r, i) => normalizeGoogleRoute(r, i, fc)), source: 'google_routes' }
  } catch (e) {
    ctx?.log?.info?.(`Google Routes failed: ${e.message}`)
    return { trips: [], error: e.message }
  }
}

async function tryTransitland(fromName, toName, date, time, fc, apiKey, ctx) {
  try {
    const [origin, dest] = await Promise.all([
      transitlandStopSearch(fromName, apiKey, ctx),
      transitlandStopSearch(toName, apiKey, ctx),
    ])
    if (!origin || !dest) {
      return { trips: [], error: `stop lookup failed (${!origin ? `origin "${fromName}"` : `destination "${toName}"`} had no match)` }
    }
    const itineraries = await transitlandPlan(origin.lat, origin.lon, dest.lat, dest.lon, date, time, apiKey, ctx)
    return { trips: itineraries.map((it, i) => normalizeTransitlandTrip(it, i, fc)), source: 'transitland' }
  } catch (e) {
    return { trips: [], error: e.message }
  }
}

module.exports = definePlugin({
  async onLoad(ctx) { ctx.log.info('transport-search loaded') },

  routes: [

    // ── Trip date range (bounds for the Depart/Return date pickers) ────────────
    {
      method: 'GET',
      path: '/trip-range',
      auth: true,
      async handler(req, ctx) {
        const tripId = Number(req.query.tripId)
        if (!tripId) return safeJson(200, { startDate: null, endDate: null })
        try {
          const trips = await ctx.trips.listMine()
          const trip = (trips || []).find(t => t.id === tripId)
          return safeJson(200, { startDate: trip?.start_date || null, endDate: trip?.end_date || null })
        } catch (e) {
          return safeJson(200, { startDate: null, endDate: null, error: e.message })
        }
      },
    },

    // ── Place autocomplete ────────────────────────────────────────────────────
    {
      method: 'GET',
      path: '/places',
      auth: true,
      async handler(req, ctx) {
        const q = req.query.q || ''
        if (q.length < 2) return safeJson(200, { places: [] })
        try {
          const url = `https://traveling.com/api/nuxt/en/typeahead/fetch?query=${encodeURIComponent(q)}`
          const data = await fetchJson(url, ctx)
          // Response is a flat array of place objects
          const arr = Array.isArray(data) ? data : []
          const places = arr.slice(0, 12).map(p => ({
            id: p.id,                          // e.g. "978p" or "123208s"
            name: p.name_en || p.name,
            nameFull: p.name_en || p.name,
            slug: p.slug,
            countryCode: p.c,
            countrySlug: p.countrySlug,
            country: p.country,
            type: p.v || null,                 // bus | train | avia | charter | ""
            code: p.code || null,
          }))
          return safeJson(200, { places })
        } catch (e) {
          return safeJson(200, { places: [], error: e.message })
        }
      },
    },

    // ── Main search ───────────────────────────────────────────────────────────
    {
      method: 'GET',
      path: '/search',
      auth: true,
      async handler(req, ctx) {
        const { fromId, toId, fromSlug, toSlug, fromCountrySlug, toCountrySlug, date, people, adults, tripId } = req.query
        if (!fromId || !toId || !date) return safeJson(200, { error: 'fromId, toId, date required' })

        const p = people || '1'
        const a = adults || p
        const csrf = 'plugin1'

        const searchUrl = `https://traveling.com/api/nuxt/en/tripsV2/search` +
          `?fromId=${fromId}&toId=${toId}` +
          `&fromSlug=${fromSlug||''}&toSlug=${toSlug||''}` +
          `&fromCountrySlug=${fromCountrySlug||''}&toCountrySlug=${toCountrySlug||''}` +
          `&people=${p}&adults=${a}&children=undefined&infants=undefined` +
          `&date=${date}&date2=undefined&csrf=${csrf}` +
          `&direction=forward&cartHash=&outboundTripKey=&outboundGodate=`

        try {
          const data = await fetchJson(searchUrl, ctx)
          const trips = data.trips || []
          const recheck = data.recheck || []
          const token = data.token || null
          const tripCurrency = await getTripCurrency(ctx, tripId)
          const prepared = await prepareTrips(trips, tripCurrency, ctx)

          return safeJson(200, {
            ...prepared,
            recheck: recheck.length > 0,
            recheckUrls: recheck,
            token,
            tripCurrency,
            fromId, toId, date,
          })
        } catch (e) {
          return safeJson(200, { trips: [], error: e.message })
        }
      },
    },

    // ── Supplemental domestic transit search (waterfall, or an explicit
    // single provider for Advanced Search mode) ────────────────────────────────
    {
      method: 'GET',
      path: '/transit-search',
      auth: true,
      async handler(req, ctx) {
        const { fromName, toName, fromCountry, toCountry, date, time, provider } = req.query
        if (!fromName || !toName || !date) return safeJson(200, { trips: [] })

        const fc = (fromCountry || '').toUpperCase()
        const tc = (toCountry || '').toUpperCase()
        // Domestic-only for every provider here — none of them cover
        // cross-border journeys, so both ends must match the same country.
        if (fc !== tc || !fc) return safeJson(200, { trips: [] })

        // Advanced Search mode: the client asked for exactly one named
        // provider — skip the priority waterfall entirely and try only that.
        if (provider) {
          const hafasProvider = HAFAS_PROVIDERS[provider]
          if (hafasProvider) {
            const apiKey = await resolveSetting(ctx, hafasProvider.settingsKey, hafasProvider.instanceSettingsKey)
            if (!apiKey) return safeJson(200, { trips: [], error: 'not_configured' })
            return safeJson(200, await tryHafasProvider(hafasProvider, fromName, toName, date, time, apiKey, ctx))
          }
          if (provider === 'transitous') {
            const contact = await resolveSetting(ctx, TRANSITOUS_CONTACT_SETTINGS_KEY, TRANSITOUS_CONTACT_INSTANCE_SETTINGS_KEY)
            if (!contact) return safeJson(200, { trips: [], error: 'not_configured' })
            return safeJson(200, await tryTransitous(fromName, toName, fc, date, time, contact, ctx))
          }
          if (provider === 'google_routes') {
            const apiKey = await resolveSetting(ctx, GOOGLE_ROUTES_SETTINGS_KEY, GOOGLE_ROUTES_INSTANCE_SETTINGS_KEY)
            if (!apiKey) return safeJson(200, { trips: [], error: 'not_configured' })
            return safeJson(200, await tryGoogleRoutes(fromName, fc, toName, tc, date, time, apiKey, ctx))
          }
          if (provider === 'transitland') {
            const apiKey = await resolveSetting(ctx, TRANSITLAND_SETTINGS_KEY, TRANSITLAND_INSTANCE_SETTINGS_KEY)
            if (!apiKey) return safeJson(200, { trips: [], error: 'not_configured' })
            return safeJson(200, await tryTransitland(fromName, toName, date, time, fc, apiKey, ctx))
          }
          return safeJson(200, { trips: [], error: `unknown provider "${provider}"` })
        }

        // Simple-mode default: a real waterfall — try each configured
        // provider in order, and keep falling through, including past a
        // dedicated country provider, whenever one comes up empty,
        // unconfigured, or erroring. A country having its own HAFAS provider
        // doesn't mean that provider finds a trip for every route/date; it
        // should get first shot, not exclusive custody of that country.
        let anyConfigured = false
        let lastError = null

        const hafasProvider = Object.values(HAFAS_PROVIDERS).find(p => p.countryCode === fc)
        if (hafasProvider) {
          const apiKey = await resolveSetting(ctx, hafasProvider.settingsKey, hafasProvider.instanceSettingsKey)
          if (apiKey) {
            anyConfigured = true
            const r = await tryHafasProvider(hafasProvider, fromName, toName, date, time, apiKey, ctx)
            if (r.trips.length) return safeJson(200, r)
            lastError = r.error
          }
        }

        // Generic worldwide fallbacks, tried in order: Transitous (free, no
        // key, best-effort community infra — best fit when it has coverage),
        // Google Routes (paid, real worldwide coverage), Transitland
        // (currently US-only during its routing beta, so mostly a no-op
        // elsewhere for now). Each is skipped if unconfigured; the first to
        // return real results wins.
        const transitousContact = await resolveSetting(ctx, TRANSITOUS_CONTACT_SETTINGS_KEY, TRANSITOUS_CONTACT_INSTANCE_SETTINGS_KEY)
        if (transitousContact) {
          anyConfigured = true
          const r = await tryTransitous(fromName, toName, fc, date, time, transitousContact, ctx)
          if (r.trips.length) return safeJson(200, r)
          lastError = r.error
        }

        const googleKey = await resolveSetting(ctx, GOOGLE_ROUTES_SETTINGS_KEY, GOOGLE_ROUTES_INSTANCE_SETTINGS_KEY)
        if (googleKey) {
          anyConfigured = true
          const r = await tryGoogleRoutes(fromName, fc, toName, tc, date, time, googleKey, ctx)
          if (r.trips.length) return safeJson(200, r)
          lastError = r.error
        }

        const tlKey = await resolveSetting(ctx, TRANSITLAND_SETTINGS_KEY, TRANSITLAND_INSTANCE_SETTINGS_KEY)
        if (tlKey) {
          anyConfigured = true
          const r = await tryTransitland(fromName, toName, date, time, fc, tlKey, ctx)
          if (r.trips.length) return safeJson(200, r)
          lastError = r.error
        }

        if (!anyConfigured) return safeJson(200, { trips: [], error: 'not_configured' })
        return safeJson(200, { trips: [], error: lastError || undefined })
      },
    },

    // ── Save to Transports tab ─────────────────────────────────────────────────
    {
      method: 'POST',
      path: '/save-transport',
      auth: true,
      async handler(req, ctx) {
        const tripId = Number(req.body?.tripId)
        const trip = req.body?.trip
        if (!tripId || !trip) return safeJson(200, { error: 'tripId and trip required' })
        const people = trip.perVehicle ? 1 : Math.max(1, Number(req.body.people) || 1)
        const result = await tryAttempt(async () => {
          const typeMap = { Flight: 'flight', Bus: 'bus', Train: 'train', Transfer: 'car', Ferry: 'ferry' }
          const type = typeMap[trip.mode] || 'transport_other'
          const opName = (trip.operators || [])[0]?.name || trip.mode
          const title = opName + ' ' + (trip.from?.name || '') + ' → ' + (trip.to?.name || '')

          // "YYYY-MM-DD HH:mm:ss" -> { date: 'YYYY-MM-DD', time: 'HH:mm' }
          function splitDateTime(s) {
            if (!s) return { date: null, time: null }
            const [date, time] = String(s).split(' ')
            return { date: date || null, time: time ? time.slice(0, 5) : null }
          }
          // Nearest day in the trip matching a date, so the booking lands on the
          // right day even if the trip's day range doesn't exactly cover it.
          function resolveDayId(days, date) {
            if (!date || !days.length) return null
            const exact = days.find(d => d.date === date)
            if (exact) return exact.id
            const target = new Date(date).getTime()
            let best = null, bestDiff = Infinity
            for (const d of days) {
              if (!d.date) continue
              const diff = Math.abs(new Date(d.date).getTime() - target)
              if (diff < bestDiff) { bestDiff = diff; best = d.id }
            }
            return best
          }
          function formatDuration(min) {
            if (min == null) return null
            const h = Math.floor(min / 60), m = min % 60
            return h ? `${h}h ${m}m` : `${m}m`
          }
          function buildNotes(trip) {
            const lines = []
            if (trip.class) lines.push(`Class: ${trip.class}`)
            if (trip.seats != null) lines.push(`Seats available: ${trip.seats}`)
            lines.push(`Refundable: ${trip.isRefundable ? 'Yes' : 'No'}`)
            const dur = formatDuration(trip.durationMin)
            if (dur) lines.push(`Duration: ${dur}`)
            if (trip.price?.display) lines.push(`Price: ${trip.price.display}${trip.perVehicle ? ' per vehicle' : ` per person × ${people}`}`)
            const ratedOps = (trip.operators || []).filter(o => o.rating).map(o => `${o.name} (${o.rating}/5)`)
            if (ratedOps.length) lines.push(`Operator rating: ${ratedOps.join(', ')}`)
            if (trip.features?.length) lines.push(`Notes: ${trip.features.map(f => f.text).join('; ')}`)
            if (trip.isMultiSegment && trip.segments?.length) {
              lines.push('Segments:')
              trip.segments.forEach((seg, i) => {
                const legDur = formatDuration(seg.durationMin)
                lines.push(`  ${i + 1}. ${seg.from?.name || ''} → ${seg.to?.name || ''}` +
                  (seg.operator ? ` (${seg.operator}${seg.flightNo ? ' ' + seg.flightNo : ''})` : '') +
                  ` ${seg.depTime || ''} - ${seg.arrTime || ''}${legDur ? ' (' + legDur + ')' : ''}`)
              })
            }
            if (trip.layovers?.length) {
              trip.layovers.forEach(l => {
                const d = formatDuration(l.durationMin)
                lines.push(`Layover${d ? ` (${d})` : ''}: ${l.description || ''}`)
              })
            }
            return lines.join('\n')
          }

          let days = []
          try { days = (await ctx.trips.getDays(tripId)) || [] } catch (_e) { days = [] }
          const dep = splitDateTime(trip.depTime)
          const arr = splitDateTime(trip.arrTime)
          const day_id = resolveDayId(days, dep.date)
          const end_day_id = resolveDayId(days, arr.date)
          const reservation_time = (dep.date && dep.time) ? `${dep.date}T${dep.time}` : null
          const reservation_end_time = (arr.date && arr.time) ? `${arr.date}T${arr.time}` : null

          // A bare 3-letter code is only meaningful for airports — the edit form's
          // AirportSelect re-parses "City (CODE)" out of the endpoint name and needs
          // an exact IATA code to do it, so only stamp `code`/that name format for
          // flights (bus/train stops keep their plain name, matching the app itself).
          const IATA_RE = /^[A-Za-z]{3}$/
          function ep(role, sequence, place, dateTimeStr) {
            const { date, time } = splitDateTime(dateTimeStr)
            const code = (type === 'flight' && place?.code && IATA_RE.test(place.code)) ? place.code.toUpperCase() : null
            const plainName = place?.nameFull || place?.name || role
            const name = code ? `${(place?.name || plainName).replace(/\s*\([A-Za-z]{3}\)\s*$/, '')} (${code})` : plainName
            const e = { role, sequence, name, code, local_date: date, local_time: time }
            if (place?.lat != null) e.lat = place.lat
            if (place?.lng != null) e.lng = place.lng
            return e
          }
          // One waypoint per stop (N segments -> N+1 waypoints), not two per segment —
          // otherwise a layover airport is duplicated as both a 'stop' and the next
          // leg's 'from', which broke the edit form's airport/time lookup.
          const endpoints = []
          if (trip.segments && trip.segments.length > 1) {
            trip.segments.forEach((seg, i) => {
              if (i === 0) endpoints.push(ep('from', 0, seg.from, seg.depTime))
              const role = (i === trip.segments.length - 1) ? 'to' : 'stop'
              endpoints.push(ep(role, i + 1, seg.to, seg.arrTime))
            })
          } else {
            endpoints.push(ep('from', 0, trip.from, trip.depTime))
            endpoints.push(ep('to', 1, trip.to, trip.arrTime))
          }

          // The edit form reads airline/flight-or-train-number and per-leg times from
          // `metadata`, not from the endpoints or the top-level reservation fields —
          // without this a saved flight showed no airline and blank leg times.
          const metadata = {}
          if (type === 'flight' || type === 'train') {
            const segs = trip.segments?.length ? trip.segments : [{
              from: trip.from, to: trip.to, depTime: trip.depTime, arrTime: trip.arrTime, operator: opName, flightNo: null,
            }]
            const first = segs[0]
            const last = segs[segs.length - 1]
            if (type === 'flight') {
              if (first.operator) metadata.airline = first.operator
              if (first.flightNo) metadata.flight_number = first.flightNo
              if (first.from?.code) metadata.departure_airport = first.from.code.toUpperCase()
              if (last.to?.code) metadata.arrival_airport = last.to.code.toUpperCase()
            } else if (first.flightNo) {
              metadata.train_number = first.flightNo
            }
            if (segs.length > 1) {
              metadata.legs = segs.map(seg => {
                const segDep = splitDateTime(seg.depTime)
                const segArr = splitDateTime(seg.arrTime)
                const leg = {
                  from: type === 'flight' ? (seg.from?.code || seg.from?.name || '') : (seg.from?.nameFull || seg.from?.name || ''),
                  to: type === 'flight' ? (seg.to?.code || seg.to?.name || '') : (seg.to?.nameFull || seg.to?.name || ''),
                  dep_day_id: resolveDayId(days, segDep.date),
                  dep_time: segDep.time,
                  arr_day_id: resolveDayId(days, segArr.date),
                  arr_time: segArr.time,
                }
                if (type === 'flight') {
                  if (seg.operator) leg.airline = seg.operator
                  if (seg.flightNo) leg.flight_number = seg.flightNo
                } else if (seg.flightNo) {
                  leg.train_number = seg.flightNo
                }
                return leg
              })
            }
          }

          // create_budget_entry has no currency of its own — it's stored verbatim in
          // the trip's base currency. Convert the fare (often USD/JPY/etc from the
          // search API) into that currency first, and add no cost at all when that isn't
          // possible, so Costs never shows e.g. a JPY amount mislabeled as EUR.
          async function toTripCurrency(amount, fromCurrency) {
            if (!amount || !fromCurrency) return { amount, currency: fromCurrency, note: null }
            const tripCurrency = await getTripCurrency(ctx, tripId)
            const r = await convertToTripCurrency(ctx, amount, fromCurrency, tripCurrency)
            if (!tripCurrency || !r.converted) {
              if (tripCurrency && tripCurrency.toUpperCase() === fromCurrency.toUpperCase()) return { amount, currency: tripCurrency, note: null }
              return { amount: null, currency: null, note: `Could not convert ${fromCurrency} ${amount} to the trip currency — not added to Costs, add it manually` }
            }
            return { amount: r.amount, currency: r.currency, note: `Converted from ${fromCurrency} ${amount} at ~${r.rate.toFixed(4)} ${fromCurrency}/${tripCurrency}` }
          }

          const payload = {
            title, type, status: 'pending', endpoints,
            day_id, end_day_id,
            reservation_time, reservation_end_time,
          }
          if (Object.keys(metadata).length) payload.metadata = metadata
          // Auto-create the linked expense from the fare, in the right Costs bucket.
          if (trip.price?.value) {
            const total = Math.round(trip.price.value * people * 100) / 100
            const conv = await toTripCurrency(total, trip.price.currency)
            if (conv.amount) payload.create_budget_entry = { total_price: conv.amount, category: type === 'flight' ? 'flights' : 'transport' }
            payload.notes = conv.note ? `${buildNotes(trip)}\n${conv.note}` : buildNotes(trip)
          } else {
            payload.notes = buildNotes(trip)
          }

          ctx.log.info('endpoints: ' + JSON.stringify(endpoints))
          const reservation = await ctx.reservations.create(tripId, payload)
          return { ok: true, reservationId: reservation?.id ?? reservation?.data?.id }
        })
        return safeJson(200, result)
      },
    },

    {
      method: 'POST',
      path: '/recheck',
      auth: true,
      async handler(req, ctx) {
        const urls = (req.body?.urls || []).slice(0, 40)
        const token = req.body?.token || ''
        if (!urls.length) return safeJson(200, { trips: [] })

        // The recheck URLs answer 400 when called directly. traveling.com's own
        // endpoint runs them, given the URL and the search's token as headers, and
        // each call waits for its operator — so once per URL is enough.
        const allTrips = []
        await Promise.all(urls.map(async (url, i) => {
          try {
            const res = await fetch(`https://traveling.com/api/nuxt/en/tripsV2/recheck?index=${i}`, {
              headers: { ...HEADERS, recheckURL: url, token },
              signal: AbortSignal.timeout(20000), // the host ends the whole route at 30 s
            })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            allTrips.push(...((await res.json()).trips || []))
          } catch (e) { ctx.log.info(`recheck ${i} failed: ${e.message}`) } // non-fatal
        }))
        const tripCurrency = await getTripCurrency(ctx, req.body?.tripId)
        return safeJson(200, await prepareTrips(allTrips, tripCurrency, ctx))
      },
    },

    // ── Rail passes ──────────────────────────────────────────────────────────────
    {
      method: 'GET',
      path: '/passes',
      auth: true,
      async handler(req, ctx) {
        const { fromId, toId, tripId } = req.query
        if (!fromId || !toId) return safeJson(200, { passes: [] })
        try {
          const url = `https://traveling.com/api/nuxt/en/railpasses/hybridSearch?fromPlaceId=${encodeURIComponent(fromId)}&toPlaceId=${encodeURIComponent(toId)}`
          const data = await fetchJson(url, ctx)
          const passes = data.passes || []
          const normalized = passes.map(normalizePass)
          const tripCurrency = await getTripCurrency(ctx, tripId)
          if (tripCurrency) await convertPassesToCurrency(normalized, tripCurrency, ctx)
          return safeJson(200, { passes: normalized })
        } catch (e) {
          return safeJson(200, { passes: [], error: e.message })
        }
      },
    },

    // ── Trip detail (baggage, cancellation policy, check-in requirements) ──────
    // Fetched on demand when a user expands a card's "Details" panel — not
    // included in the bulk /search results to keep that call cheap.
    {
      method: 'GET',
      path: '/trip-info',
      auth: true,
      async handler(req, ctx) {
        const { tripKey, depTime, seats, tripId } = req.query
        if (!tripKey || !depTime) return safeJson(200, { error: 'tripKey and depTime required' })
        try {
          // The tripinfo endpoint keys its slug on trip_id + dep date/time, e.g.
          // "DK0f6D0vOM9UDa00l03IGILV/2026-09-26-05-55-00" — same value as
          // depTime ("2026-09-26 05:55:00") with space/colons turned to dashes.
          const datePart = String(depTime).trim().replace(' ', '-').replace(/:/g, '-')
          const slug = `${tripKey}/${datePart}`
          const url = `https://traveling.com/api/nuxt/en/tripinfo?slug=${encodeURIComponent(slug)}` +
            `&hash=&seats=${encodeURIComponent(seats || '1')}&autopack_id=&bringOutsideImageFirst=1&cartHash=&outboundTripKey=&outboundGodate=`
          const data = await fetchJson(url, ctx)
          const info = normalizeTripInfo(data)
          const tripCurrency = await getTripCurrency(ctx, tripId)
          if (tripCurrency && info.price) {
            const r = await convertToTripCurrency(ctx, info.price.value, info.price.currency, tripCurrency)
            if (r.converted) info.price = { value: r.amount, currency: r.currency }
          }
          return safeJson(200, info)
        } catch (e) {
          return safeJson(200, { error: e.message })
        }
      },
    },

    // ── Build booking URL ─────────────────────────────────────────────────────
    {
      method: 'GET',
      path: '/book-url',
      auth: true,
      async handler(req, ctx) {
        const { tripKey, godate, godate2, fromSlug, toSlug, people } = req.query
        if (!tripKey) return safeJson(200, { error: 'tripKey required' })
        // Construct the booking URL for traveling.com
        const base = `https://traveling.com/en/travel/${fromSlug||''}/${toSlug||''}`
        const params = new URLSearchParams({ trip_key: tripKey, godate: godate || '' })
        if (godate2) params.set('godate2', godate2)
        // The route page ignores godate; without these it opens on its own default date and traveller count.
        if (godate) params.set('date', godate.slice(0, 10))
        if (people) { params.set('people', people); params.set('adults', people) }
        return safeJson(200, { url: `${base}?${params.toString()}` })
      },
    },
  ],
})

// ── Normalizers ───────────────────────────────────────────────────────────────

function normalizeTrip(t) {
  if (!t) return null
  const opt = (t.travel_options || [])[0] || {}
  const price = opt.min_price || opt.price || t.min_price || {}
  const vehclasses = t.vehclasses && t.vehclasses.length ? t.vehclasses : ['unknown']
  const segments = (t.segments || []).filter(s => s.type === 'route')
  const waits = (t.segments || []).filter(s => s.type === 'wait')

  return {
    id: t.id,
    tripKey: opt.trip_key || t.trip_key,
    isBookable: t.is_bookable,
    vehclass: vehclasses,              // avia | bus | train | charter | ferry | taxi | van (one or more)
    mode: vehclassesToMode(vehclasses), // Flight | Bus | Train | Transfer | Ferry | Taxi | Van, or e.g. "Bus+Van" when mixed
    depTime: t.dep_time,
    arrTime: t.arr_time,
    durationMin: t.duration,
    from: normPlace(t.from),
    to: normPlace(t.to),
    operators: (t.operators || []).map(o => ({
      id: o.id,
      name: o.name,
      logo: o.logo?.path || null, // key into the response's `logos`
      rating: o.rating,
    })),
    price: {
      value: price.value,
      currency: price.fxcode || 'EUR',
      display: price.value ? `${price.fxcode || 'EUR'} ${Number(price.value).toFixed(0)}` : null,
    },
    class: opt.class?.name || null,
    seats: opt.available_seats || null,
    perVehicle: !!opt.is_multi_pax, // private car/van: one price for the whole vehicle
    isRefundable: opt.is_generally_refundable || false,
    features: Object.values(opt.features || {}).map(f => ({
      key: f.key, text: f.text, type: f.type, variant: f.variant,
    })),
    segments: segments.map(s => ({
      depTime: s.dep_time,
      arrTime: s.arr_time,
      durationMin: s.duration,
      from: normPlace(s.from),
      to: normPlace(s.to),
      operator: s.operator?.name || null,
      flightNo: s.official_id || null,
      class: s.class?.name || null,
    })),
    layovers: waits.map(w => ({ durationMin: w.duration, description: w.description })),
    isMultiSegment: segments.length > 1,
    addToCartParams: opt.add_to_cart_params || null,
  }
}

function normPlace(p) {
  if (!p) return null
  return { id: p.id, name: p.name, nameFull: p.name_full || p.name, code: p.code || null, countryCode: p.country_code, lat: p.lat, lng: p.lng }
}

const VEHCLASS_MODE_MAP = { avia: 'Flight', bus: 'Bus', train: 'Train', charter: 'Transfer', ferry: 'Ferry', taxi: 'Taxi', van: 'Van' }
function vehclassToMode(v) { return VEHCLASS_MODE_MAP[v] || v }
// A trip can combine more than one vehicle class across its segments (e.g.
// "bus+van", "taxi+bus", "train+van") — label those distinctly rather than
// silently collapsing to just the first class.
function vehclassesToMode(vehclasses) {
  const modes = [...new Set(vehclasses.map(vehclassToMode))]
  return modes.join('+')
}

function normalizePass(p) {
  return {
    id: p.mainPassId,
    name: p.name,
    description: p.description,
    validity: p.validity || [],
    operators: p.operators || [],
    classes: (p.classOptions || []).map(c => ({
      id: c.id,
      name: c.name,
      minPrice: c.minPrice,
      available: c.available,
      photo: c.photos?.[0]?.[0] ? `https://traveling.com/${c.photos[0][0]}` : null,
    })),
    regions: (p.regions || []).map(r => r.name),
    available: p.available,
    slug: p.slug,
  }
}

// The tripinfo API returns policy/check-in text as raw HTML (<ul><li>…</li></ul>).
// That's third-party content — never inject it as innerHTML client-side (XSS
// risk). Extract it into plain-text lines here so the client only ever
// textContent's it.
function htmlToLines(html) {
  if (!html) return []
  const items = [...String(html).matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map(m => m[1])
  const source = items.length ? items : [String(html)]
  return source
    .map(h => h.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

function normalizeTripInfo(data) {
  const opt = (data.travel_options || [])[0] || {}
  const segments = (data.segments || []).filter(s => s.type === 'route')
  const price = opt.price || data.min_price || {}
  return {
    price: price.value ? { value: price.value, currency: price.fxcode || null } : null,
    amenities: opt.amenities || [],
    baggage: opt.baggage && opt.baggage.value !== -1 ? opt.baggage : null,
    isRefundable: !!opt.is_generally_refundable,
    cancellationMessage: opt.cancellation_message || null,
    confirmationMessage: opt.confirmation_message || null,
    fullRefundUntil: opt.full_refund_until || null,
    rating: opt.rating ?? null,
    ratingCount: opt.rating_count ?? null,
    segments: segments.map(s => ({
      flightNo: s.official_id || null,
      operator: s.operator?.name || null,
      checkIn: htmlToLines(s.info),
    })),
  }
}

// TEMP DEBUG — remove after checking
