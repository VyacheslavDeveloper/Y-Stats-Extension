// Run: node --experimental-default-type=module tests/metrics-check.mjs
import './daily-metrics-check.mjs'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { ApiService, GamesConsole, normalizeAnalyticsData, normalizeRevenueTotals } from '../src/services/api.service.js'
import { App } from '../src/app.js'
import { CHART } from '../src/config/constants.js'
import { Logger } from '../src/services/logger.service.js'
import { aggregateRevenueData, prepareGamesTableData, prepareChartData } from '../src/utils/helpers.js'
import { formatDate, formatMoney } from '../src/utils/formatters.js'

// Synthetic values preserve the observed console cases without exposing account income.
const day = Date.UTC(2026, 8, 29)
const rawRevenue = amount => ({
    options: { series: [
        { id: 'adv', name: 'Реклама', data: [[day, amount]] },
        { name: 'Инап-покупки', data: [{ x: day, y: 0 }] },
        { name: 'Лидеры категории', graphType: 'category', data: [[day, 99999]] },
    ] },
    tooltip_total: { values: { [day]: amount } },
})
const revenue = amount => normalizeAnalyticsData(rawRevenue(amount), CHART.SLUG)
const players = count => normalizeAnalyticsData({ options: { series: [
    { name: 'Всего', data: [[day, count]] },
] } }, CHART.PLAYERS_SLUG)
const games = [{ id: 101, name: 'Игра A' }, { id: 202, name: 'Игра B' }]
const data = [revenue(10.25), revenue(7.50)]
const rows = prepareGamesTableData(data, games, day, day, 'day', [null, players(8)])
assert.equal(rows[0].totalRevenue, 10.25)
assert.equal(rows[0].players, null)
assert.equal(rows[0].revenuePerPlayer, null)
assert.equal(rows[1].totalRevenue, 7.50)
assert.equal(aggregateRevenueData(data, day).total, 17.75)
assert.equal(aggregateRevenueData([null, null], day).total, null)
assert.equal(prepareChartData(data, day, day).points[0].total, 17.75)
const sparse = { options: { series: [{ id: 'Реклама', data: [{ x: day - 86400000, y: 1 }] }] } }
assert.equal(prepareChartData([...data, sparse], day, day).points[0].total, 17.75)
assert.equal(prepareGamesTableData([...data, sparse], [...games, { id: 3 }], day, day, 'day')[2].totalRevenue, null)
assert.equal(prepareGamesTableData(data, games, day + 86400000, day + 86400000, 'day')[0].totalRevenue, null)
assert.equal(prepareGamesTableData([null], games, day, day, 'day', [players(100)])[0].players, 100)
assert.equal(formatMoney(null), '—')
assert.equal(formatDate(new Date(Date.UTC(2026, 8, 30, 23, 59))), '30 сентября 2026 г.')
assert.deepEqual(ApiService.getAnalyticsDateRange(new Date('2026-03-31T12:00:00Z')), ['2025-02-28', '2026-03-31'])
assert.throws(() => normalizeAnalyticsData({}, CHART.SLUG))
assert.throws(() => normalizeAnalyticsData({ options: { series: [{ name: 'Новый источник', data: [[day, 1]] }] } }, CHART.SLUG))
assert.throws(() => normalizeAnalyticsData({ ...rawRevenue(10), tooltip_total: { values: { [day]: 20 } } }, CHART.SLUG))
const nullPoint = normalizeAnalyticsData({ options: { series: [{ name: 'Реклама', data: [[day, null]] }] } }, CHART.SLUG)
assert.equal(aggregateRevenueData([nullPoint], day).total, null)
// Rounded daily values total 4.24; the authoritative period total is 4.23.
const roundedDays = { options: { series: [{ id: 'Реклама', data: [{ x: day - 86400000, y: 2.12 }, { x: day, y: 2.12 }] }] } }
const precise = normalizeRevenueTotals({ currency: 'RUB', items: [
    { game_id: 101, earn: '4.23', adv: '4.23', inapp: '0' },
] })
assert.equal(prepareGamesTableData([roundedDays], games, day - 86400000, day, 'week')[0].totalRevenue, 4.24)
assert.equal(prepareGamesTableData([roundedDays], games, day - 86400000, day, 'week', null, precise)[0].totalRevenue, 4.23)
assert.equal(normalizeRevenueTotals({ items: [{ game_id: 1, earn: null }] })[1].totalRevenue, null)
assert.throws(() => normalizeRevenueTotals({ currency: 'USD', items: [] }))

// Verify the actual request contract, then the loading path with one failed players request.
const originalGlobals = { window: globalThis.window, document: globalThis.document, chrome: globalThis.chrome }
globalThis.chrome = { runtime: { sendMessage(message, callback) {
    assert.deepEqual(message, { type: 'getPublicationDates', gameIds: [101, 202] })
    queueMicrotask(() => callback({ dates: { 101: day - 86400000, 202: day } }))
} } }
globalThis.window = { location: { hash: '#relation_context=12345' } }
assert.equal(ApiService.getRelationContext(), '12345')
window.location.hash = '#relation_context=-1'
assert.equal(ApiService.getRelationContext(), '-1')
window.location.hash = '#relation_context=12345'
globalThis.document = { querySelector: () => null, querySelectorAll: () => [] }
const originalFetch = globalThis.fetch
const originalLogError = Logger.error
mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 8, 29, 12) })
try {
    globalThis.fetch = async (url, options) => {
        assert.ok(url.endsWith('/console/api/metrics-engine/analytics/data'))
        assert.equal(options.credentials, 'include')
        assert.equal(options.method, 'POST')
        assert.equal(options.headers['x-csrf-token'], 'test-token')
        assert.deepEqual(JSON.parse(options.body), {
            slug: 'purchase_amount', game_id: 101, lang: 'ru',
            mobile_slice: '__total__', country_slice: '__total__', date_range: ['2026-09-28', '2026-09-29'],
        })
        return { ok: true, json: async () => rawRevenue(10.25) }
    }
    assert.equal((await ApiService.fetchAnalyticsData('test-token', 101, CHART.SLUG, ['2026-09-28', '2026-09-29'])).options.series[0].data[0].y, 10.25)
    globalThis.fetch = async (url, options) => {
        const parsed = new URL(url)
        assert.equal(parsed.pathname, '/console/api/metrics-engine/total/data')
        assert.deepEqual(parsed.searchParams.getAll('date_range'), ['2026-09-01', '2026-09-30'])
        assert.equal(parsed.searchParams.get('relation_context'), '12345')
        assert.equal(parsed.searchParams.get('slug'), 'total_earn')
        assert.equal(options.credentials, 'include')
        return { ok: true, json: async () => ({ items: [{ game_id: 101, earn: 4.23, adv: 4.23, inapp: 0 }] }) }
    }
    assert.equal((await ApiService.fetchRevenueTotals(['2026-09-01', '2026-09-30']))[101].totalRevenue, 4.23)

    // Exercise fetch -> ApiService -> App -> rendered result; only external I/O is replaced.
    const requestedPeriods = []
    globalThis.fetch = async (url, options) => {
        const parsed = new URL(url)
        assert.equal(options.credentials, 'include')
        if (parsed.pathname === '/console/api/applications') {
            assert.equal(parsed.searchParams.get('relation_context'), new URLSearchParams(window.location.hash.slice(1)).get('relation_context'))
            return { ok: true, json: async () => games.map(game => ({
                rtx_id: game.id, 'published-version': { title: { ru: game.name } },
            })) }
        }
        if (parsed.pathname === '/console/api/metrics-engine/analytics/data') {
            const { game_id: id, slug } = JSON.parse(options.body)
            assert.ok(id === 101 || id === 202)
            if (slug === 'players') {
                if (id === 101) return { ok: false, status: 503 }
                return { ok: true, json: async () => ({ options: { series: [{ name: 'Всего', data: [[day, 8]] }] } }) }
            }
            assert.equal(slug, 'purchase_amount')
            return { ok: true, json: async () => rawRevenue(id === 101 ? 10.25 : 7.50) }
        }
        assert.equal(parsed.pathname, '/console/api/metrics-engine/total/data')
        assert.equal(parsed.searchParams.get('relation_context'), new URLSearchParams(window.location.hash.slice(1)).get('relation_context'))
        const range = parsed.searchParams.getAll('date_range')
        requestedPeriods.push(range)
        const includesRecordedDay = range[0] <= '2026-09-29' && range[1] >= '2026-09-29'
        return { ok: true, json: async () => ({ items: games.map((game, index) => ({
            game_id: game.id, earn: includesRecordedDay ? [10.25, 7.50][index] : 0,
            adv: includesRecordedDay ? [10.25, 7.50][index] : 0, inapp: 0,
        })) }) }
    }
    Logger.error = () => {}
    const dateElement = { textContent: '' }
    const app = Object.assign(Object.create(App.prototype), {
        csrfToken: 'test-token', isLoading: false, settings: { requestDelay: 0 },
        selectedPeriod: 'month_current', activeTab: 'overview', dateSelectionMode: 'period', selectedDate: null,
        _setupEventHandlers() {},
        view: {
            element: { querySelector: () => dateElement },
            showInitialLoading() {}, showLoadingProgress() {},
            showButton() { assert.fail('Loading unexpectedly failed') },
            setNotice(message) { this.notice = message },
            showResults(result) { this.result = result },
        },
    })
    await app.loadData()
    assert.equal(app.rawData.gamesInfo[0].publishedAt, day - 86400000)
    assert.equal(app.rawData.gamesInfo[1].publishedAt, day)
    assert.doesNotMatch(app.view.notice, /Дата публикации неизвестна/)
    assert.equal(app.rawData.allGamesData[0].options.series[0].data[0].y, 10.25)
    assert.equal(app.rawData.allPlayersData[0], null)
    assert.equal(app.view.result.amount, 17.75)
    assert.equal(app.view.result.players, null)
    assert.match(app.view.notice, /Игра A: игроки.*HTTP error: 503/)
    assert.ok(requestedPeriods.some(([start, end]) => start === '2026-09-01' && end === '2026-09-29'))
    assert.equal(app.aggregateDataForPeriod(app.rawData, 'month_prev').amount, 0)
    assert.equal(app.dateSelectionMode, 'period')
    assert.equal(app.selectedDate, null)
    assert.equal(app.selectedPeriod, 'month_current')
    app.updateDataForSpecificDate(day)
    assert.equal(app.view.result.amount, 17.75)
    assert.equal(app.view.result.players, null)
    const calendar = { ...app.rawData, loadedAt: Date.UTC(2026, 9, 2) }
    assert.equal(app.getPeriodRange(calendar, 'month_current').start, Date.UTC(2026, 9, 1))
    assert.equal(app.getPeriodRange(calendar, 'month_prev').end, Date.UTC(2026, 8, 30, 23, 59, 59, 999))
    app.rawData = { ...calendar, periodRevenues: {}, periodErrors: { month_prev: 'totals unavailable' } }
    assert.equal(app.aggregateDataForPeriod(app.rawData, 'month_prev').amount, 17.75)
    app.updateNotice(app.getPeriodRange(app.rawData, 'month_prev'), 'month_prev')
    assert.match(app.view.notice, /разница округления/)
    chrome.runtime.sendMessage = (_message, callback) => queueMicrotask(() => callback({ error: 'Catalogue unavailable' }))
    window.location.hash = '#relation_context=-1'
    await app.loadData(true)
    assert.equal(app.view.result.amount, 17.75, 'Publication lookup failure must not erase income')
    assert.match(app.view.notice, /Дата публикации неизвестна у 2 игр/)
    console.log('Metrics check passed: current API, exact period totals, daily income, partial failures, dates.')
} finally {
    globalThis.fetch = originalFetch
    Logger.error = originalLogError
    mock.timers.reset()
    for (const [key, value] of Object.entries(originalGlobals)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
    }
}

// A temporarily disabled chart must not erase revenue at a 90-day boundary.
try {
    let unavailable = true
    globalThis.fetch = async url => {
        const params = new URL(url).searchParams
        const start = params.get('dateFrom')
        const end = params.get('dateTo')
        const disabled = unavailable
        unavailable = false
        const first = start === '2026-01-01'
        assert.deepEqual([start, end], first ? ['2026-01-01', '2026-01-01'] : ['2026-01-02', '2026-04-01'])
        return { ok: true, json: async () => ({
            gameId: '101', activeTab: 'adv', dateRange: { start, end },
            charts: [{ id: CHART.SLUG, availability: { enabled: !disabled }, series: disabled ? [] : [
                { label: 'Реклама', role: 'metric', points: [{ x: start, y: first ? 2 : 5 }] },
                { label: 'Покупки', role: 'metric', points: [{ x: start, y: null }] },
            ] }],
        }) }
    }
    const result = await new GamesConsole().fetchChart(101, CHART.SLUG, ['2026-01-01', '2026-04-01'])
    assert.deepEqual(prepareChartData([result], Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 2)).points.map(p => p.total), [2, 5])
    assert.deepEqual(result.failures, [])
} finally {
    globalThis.fetch = originalFetch
}

// Exercise the whole portfolio with independent failures in history, layout and finance.
try {
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 3, 1, 12) })
    globalThis.window = { location: { pathname: '/console/games', search: '?organization=123' } }
    globalThis.document = { querySelector: () => null }
    globalThis.chrome = { runtime: { sendMessage: (_, done) => done({ dates: {} }) } }
    const client = new GamesConsole()
    let fault = '', count = 2, attempts = 0, stopped = false
    globalThis.fetch = async (url, { signal }) => {
        const { pathname, searchParams: p } = new URL(url)
        const ok = data => ({ ok: true, json: async () => ({ contextKey: 'ctx', ...data }) })
        const failed = { ok: false, status: 503 }
        const game = p.get('game')
        const page = Number(p.get('page'))
        const pageNumber = Number(p.get('pageNumber'))
        const rows = Array.from({ length: count }, (_, index) => ({
            id: String(index + 1), title: 'Game', estimatedIncome: index + 1, advertising: index + 1, iap: null,
        }))
        if (pathname.endsWith('/session')) return ok({ state: 'authenticated', epoch: 'fixture', identityKey: 'tester' })
        if (pathname.endsWith('/bootstrap')) return ok({ catalogScope: { kind: 'organization', organization: { id: '123' } } })
        if (pathname.endsWith('/games')) return ok({
            totalItems: count, pageSize: 50, pageNumber, rows: rows.slice(pageNumber * 50, pageNumber * 50 + 50),
        })
        if (pathname.endsWith('/income')) {
            if (fault === 'missing') rows.shift()
            if (fault === 'duplicate') rows[1] = rows[0]
            if (fault === 'null') rows[0].estimatedIncome = null
            return ok({ income: {
                period: p.get('period'), currency: 'RUB', game: null,
                pagination: { page, pageSize: 50, totalItems: rows.length }, rows: rows.slice((page - 1) * 50, page * 50),
            } })
        }
        if (pathname.endsWith('/game-metrics')) {
            if (fault === 'invalid') return ok({ gameId: game, activeTab: 'game', dateRange: { min: '2026-02-31', max: '2026-04-01' } })
            if (fault === 'unauthorized') return { ok: false, status: 401 }
            if (fault === 'denied' && game === '1') return { ok: false, status: 403, json: async () => ({ scope: 'module', code: 'ACCESS_DENIED' }) }
            if (fault === 'all' || (fault === 'first' && game === '1')) return failed
            return ok({ gameId: game, activeTab: 'game', dateRange: { min: '2026-01-01', max: '2026-04-01' } })
        }
        assert.ok(pathname.endsWith('/charts'))
        const start = p.get('dateFrom'), end = p.get('dateTo'), id = p.get('chartIds')
        if (fault === 'latest' && id === CHART.SLUG && end === '2026-04-01') return failed
        if (fault === 'noRecentData' && end === '2026-04-01') return failed
        if (fault === 'parallel') {
            if (id === CHART.PLAYERS_SLUG) return { ok: false, status: 401 }
            return new Promise(resolve => {
                const timer = setTimeout(() => resolve(failed), 200)
                signal.addEventListener('abort', () => {
                    stopped = true
                    clearTimeout(timer)
                    resolve(failed)
                }, { once: true })
            })
        }
        const old = game === '1' && end === '2026-01-01'
        if (old) {
            attempts++
            if (fault === 'history') return failed
            if (fault === 'stream') return new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"charts":'))
                    setImmediate(() => controller.error(new TypeError('terminated')))
                },
            }))
            if (fault === 'bodyTimeout') return {
                ok: true,
                json: () => new Promise((_, reject) => {
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
                    setImmediate(() => mock.timers.tick(30000))
                }),
            }
            if (fault === 'timeout') throw new DOMException('', 'AbortError')
            if (fault === 'offline') throw new TypeError('Failed to fetch')
        }
        const disabled = old && fault === 'disabled'
        return ok({
            gameId: game, activeTab: p.get('tab'), dateRange: { start, end },
            contextKey: fault === 'changed' ? 'other' : 'ctx',
            charts: [{ id, availability: { enabled: !disabled }, series: disabled ? [] : [{
                role: 'metric', label: id === 'players' ? 'Все игроки' : 'Реклама', points: [{ x: end, y: Number(game) }],
            }] }],
        })
    }
    async function load(scenario) {
        fault = scenario
        attempts = 0
        const app = new App()
        app.settings.requestDelay = 0
        app.cache = { write() { app.saved = true } }
        app.view = {
            element: { querySelector: () => ({}) }, showInitialLoading() {}, showLoadingProgress() {}, showButton() {},
            showResults(result) { this.result = result }, setNotice(text, options) { this.notice = text; this.summary = options?.summary },
        }
        app._setupEventHandlers = () => {}
        await app.loadData()
        return app
    }
    for (const scenario of ['history', 'timeout', 'offline', 'disabled', 'stream']) {
        const app = await load(scenario)
        assert.equal(app.rawData.lastDay.amount, 3, scenario)
        assert.match(app.view.notice, /2026-01-01/)
        if (scenario === 'timeout') assert.match(app.view.notice, /Request timeout exceeded/)
        if (scenario === 'disabled') assert.equal(attempts, 4)
        assert.ok(!app.saved)
        app.updateDataForSpecificDate(Date.UTC(2026, 0, 1))
        assert.equal(app.view.result.amount, 2)
        assert.equal(app.view.result.partial, true)
    }
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 3, 1, 12) })
    const timedOut = await load('bodyTimeout')
    assert.equal(timedOut.rawData.lastDay.amount, 3)
    assert.match(timedOut.view.notice, /Request timeout exceeded/)
    assert.ok(!timedOut.saved)
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 3, 1, 12) })
    const latest = await load('latest')
    const april = Date.UTC(2026, 3, 1)
    assert.equal(latest.availableDates[0].timestamp, april)
    latest.updateDataForSpecificDate(april)
    assert.equal(latest.view.result.amount, null)
    assert.equal(latest.view.result.players, 3)
    assert.match(latest.view.notice, /доход/i)
    const noRecent = await load('noRecentData')
    for (const app of [latest, noRecent]) {
        for (const [period, start] of [['week', Date.UTC(2026, 2, 26)], ['month', Date.UTC(2026, 2, 3)]]) {
            assert.deepEqual(app.getPeriodRange(app.rawData, period), { start, end: april })
            assert.equal(app.aggregateDataForPeriod(app.rawData, period).amount, null)
        }
        assert.ok(!app.saved)
    }
    const parallel = await load('parallel')
    assert.equal(stopped, true, 'Session failure must cancel the in-flight income request')
    assert.equal(attempts, 0, 'No older requests after a session failure')
    assert.equal(parallel.rawData, null)
    assert.match(parallel.view.notice, /401/)
    const first = await load('first')
    assert.equal(first.rawData.lastDay.amount, 2)
    assert.equal(first.view.result.amount, 3)
    const all = await load('all')
    assert.equal(all.view.result.amount, 3)
    assert.equal(all.rawData.lastTimestamp, null)
    assert.ok(!all.saved)
    const missing = await load('missing')
    assert.equal(missing.view.result.amount, 2)
    assert.match(missing.view.notice, /финансовом отчёте/i)
    assert.ok(!missing.saved)
    fault = 'invalid'
    await assert.rejects(client.fetchDateRange(1), /период/)
    assert.equal((await load('denied')).rawData.lastDay.amount, 2)
    const unauthorized = await load('unauthorized')
    assert.equal(unauthorized.rawData, null)
    assert.match(unauthorized.view.notice, /401/)
    const changed = await load('changed')
    assert.equal(changed.rawData, null)
    assert.match(changed.view.notice, /Аккаунт изменился/)
    const selected = [{ id: 1 }, { id: 2 }]
    fault = 'duplicate'
    await assert.rejects(client.fetchMonth('2026-04', selected), /строка/)
    fault = 'null'
    const report = await client.fetchMonth('2026-04', selected)
    assert.equal(report[1].totalRevenue, null)
    assert.equal(report[2].totalRevenue, 2)
    fault = ''
    count = 0
    assert.deepEqual(await client.fetchMonth('2026-04', []), {})
    for (count of [50, 100, 101]) {
        const app = await load('')
        assert.equal(app.rawData.gamesInfo.length, Math.min(count, 100))
        assert.equal(app.view.result.amount, count === 50 ? 1275 : 5050)
        assert.equal(app.saved, true)
        if (count === 101) assert.match(app.view.notice, /первые 100/i)
        else assert.doesNotMatch(app.view.notice, /первые 100/i)
        assert.notEqual(app.view.summary, 'Ошибка загрузки')
    }
} finally {
    mock.timers.reset()
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(originalGlobals)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
    }
}
