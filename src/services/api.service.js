import { API, PATHS, CHART, REVENUE_SERIES_IDS } from '../config/constants.js'
import { Logger } from './logger.service.js'

const CSRF_TOKEN_PATTERN = /"secretkey"\s*:\s*"([^"]+)"/
const FETCH_TIMEOUT = 30000

function validDay(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

export function normalizeAnalyticsData(data, slug) {
    if (data?.id === slug && Array.isArray(data.series)) {
        const series = data.series.filter(item => item?.role !== 'leader').map(item => {
            if (item?.role !== 'metric' || !Array.isArray(item.points)) throw new Error('Неизвестный формат ряда кабинета')
            return {
                name: item.label === 'Все игроки' ? CHART.PLAYERS_SERIES_ID : item.label,
                data: item.points.map(point => {
                    if (typeof point?.x !== 'string' || !validDay(point.x.slice(0, 10))) {
                        throw new Error(`Неизвестный формат точек метрики ${slug}`)
                    }
                    return { x: Date.parse(point.x), y: point.y, partial: point.partial }
                }),
            }
        })
        data = { options: { series } }
    }
    if (!Array.isArray(data?.options?.series)) {
        throw new Error('Неизвестный формат ответа метрик кабинета')
    }
    const expectedIds = slug === CHART.PLAYERS_SLUG
        ? [CHART.PLAYERS_SERIES_ID]
        : [...REVENUE_SERIES_IDS.ADVERTISING, ...REVENUE_SERIES_IDS.IN_APP]
    const ownSeries = data.options.series.filter(series => series.graphType !== 'category')
    const series = ownSeries.filter(series => expectedIds.includes(series.name) || expectedIds.includes(series.id))
    if (ownSeries.length && !series.length) {
        throw new Error(`Неизвестные ряды метрики ${slug}: ${ownSeries.map(series => series.name || series.id).join(', ')}`)
    }
    if (slug === CHART.SLUG && series.length !== ownSeries.length) {
        throw new Error('В ответе появились неизвестные источники дохода')
    }
    const normalized = series.map(series => {
        if (!Array.isArray(series.data)) throw new Error(`Неизвестный формат данных метрики ${slug}`)
        return {
            id: expectedIds.includes(series.name) ? series.name : series.id,
            data: series.data.map(point => {
                const { x, y } = Array.isArray(point) ? { x: point[0], y: point[1] } : point || {}
                if (!Number.isFinite(x) || (y !== null && !Number.isFinite(y))) {
                    throw new Error(`Неизвестный формат точек метрики ${slug}`)
                }
                return point.partial ? { x, y, partial: true } : { x, y }
            }),
        }
    })
    // Match the console's tooltip total; never silently omit a new revenue source.
    if (slug === CHART.SLUG && data.tooltip_total?.values) {
        for (const [timestamp, total] of Object.entries(data.tooltip_total.values)) {
            if (!Number.isFinite(total)) continue
            const sum = normalized.reduce((sum, series) => sum + (series.data.find(point => point.x === Number(timestamp))?.y || 0), 0)
            if (Math.abs(sum - total) > 0.02) throw new Error('Источники дохода не совпадают с итогом кабинета')
        }
    }
    return { options: { series: normalized } }
}

export function normalizeRevenueTotals(data) {
    if (!Array.isArray(data?.items) || (data.currency && data.currency !== 'RUB')) {
        throw new Error('Неизвестный формат итогов дохода кабинета')
    }
    const number = value => {
        if (value === null || value === undefined || value === '') return null
        const result = Number(value)
        if (!Number.isFinite(result)) throw new Error('Некорректная сумма дохода кабинета')
        return result
    }
    return Object.fromEntries(data.items.map(item => {
        if (!Number.isSafeInteger(Number(item.game_id))) throw new Error('Некорректный ID игры в итогах дохода')
        return [item.game_id, {
            totalRevenue: number(item.earn),
            advertising: number(item.adv),
            inApp: number(item.inapp),
        }]
    }))
}

const ERROR_MESSAGES = {
    HTTP_ERROR: 'HTTP error:',
    TIMEOUT: 'Request timeout exceeded',
    GAMES_LIST_TIMEOUT: 'Request timeout (games list)',
    GAME_TIMEOUT: 'Request timeout (game',
    CSRF_TIMEOUT: 'Request timeout (CSRF token)',
    FETCH_FAILED: 'Failed to fetch games list:',
    CSRF_FAILED: 'Failed to get CSRF token:',
}

function readJson(response) {
    if (!response.ok) throw new Error(`${ERROR_MESSAGES.HTTP_ERROR} ${response.status}`)
    return response.json()
}

async function fetchWithTimeout(url, options, readResponse = readJson) {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT)

    try {
        const response = await fetch(url, {
            ...options,
            signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal,
        })
        return await readResponse(response)
    } finally {
        clearTimeout(timeoutId)
    }
}

export class ApiService {
    static async fetchPublicationDates(gameIds) {
        return new Promise((resolve, reject) => {
            const runtime = globalThis.chrome?.runtime
            if (!runtime?.sendMessage) {
                reject(new Error('Перезагрузите расширение для получения дат публикации'))
                return
            }
            runtime.sendMessage({ type: 'getPublicationDates', gameIds: gameIds.map(Number) }, response => {
                if (runtime.lastError) reject(new Error(runtime.lastError.message))
                else if (response?.error) reject(new Error(response.error))
                else if (!response?.dates || typeof response.dates !== 'object') reject(new Error('Не удалось получить даты публикации'))
                else resolve(response.dates)
            })
        })
    }

    static getRelationContext() {
        if (window.location.pathname?.replace(/\/$/, '') === PATHS.GAMES) return GamesConsole.route()
        const context = Number(new URLSearchParams(window.location.hash.slice(1)).get('relation_context'))
        // -1 also identifies the selected personal profile.
        return Number.isSafeInteger(context) && (context > 0 || context === -1) ? String(context) : null
    }

    static async fetchRevenueTotals(dateRange) {
        const params = new URLSearchParams({ lang: CHART.LANG, slug: 'total_earn' })
        dateRange.forEach(date => params.append('date_range', date))
        const context = this.getRelationContext()
        if (context) params.set('relation_context', context)
        const data = await fetchWithTimeout(`${API.BASE_URL}${API.ENDPOINTS.REVENUE_TOTALS}?${params}`, {
            credentials: 'include',
            headers: { accept: API.HEADERS.ACCEPT },
        })
        return normalizeRevenueTotals(data)
    }

    static async fetchGamesList() {
        try {
            let params = `page-size=${API.PARAMS.PAGE_SIZE}&page-number=${API.PARAMS.PAGE_NUMBER}&filter-field=${API.PARAMS.FILTER_FIELD_STATUS}&filter-field=${API.PARAMS.FILTER_FIELD_HIDE_DRAFTS}&filter-mode=${API.PARAMS.FILTER_MODE}&order-by=${API.PARAMS.ORDER_BY}`
            const context = this.getRelationContext()
            if (context) params += `&relation_context=${encodeURIComponent(context)}`

            const url = `${API.BASE_URL}${API.ENDPOINTS.APPLICATIONS}?${params}`
            const data = await fetchWithTimeout(url, {
                headers: {
                    accept: API.HEADERS.ACCEPT,
                    'accept-language': API.HEADERS.ACCEPT_LANGUAGE,
                    'cache-control': API.HEADERS.CACHE_CONTROL,
                    pragma: API.HEADERS.PRAGMA,
                },
                method: 'GET',
                mode: 'cors',
                credentials: 'include',
            })


            let games = []
            if (Array.isArray(data)) {
                games = data
            } else if (data && data.data && Array.isArray(data.data)) {
                games = data.data
            } else if (data && data.applications && Array.isArray(data.applications)) {
                games = data.applications
            } else {
                throw new Error('Неизвестный формат списка игр')
            }

            const gamesInfo = games
                .map((game) => {
                    let name = `Игра ${game.rtx_id}`
                    if (game['published-version']?.title) {
                        name = game['published-version'].title.ru || game['published-version'].title.en || name
                    }

                    const gameUrl = `https://games.yandex.ru/console/application/${game.rtx_id}#metrics`

                    return {
                        id: game.rtx_id,
                        name: name,
                        url: gameUrl,
                    }
                })
                .filter((game) => game.id)

            return gamesInfo
        } catch (error) {
            if (error.name === 'AbortError') {
                Logger.error(ERROR_MESSAGES.GAMES_LIST_TIMEOUT)
                throw new Error(ERROR_MESSAGES.TIMEOUT)
            }
            Logger.error(ERROR_MESSAGES.FETCH_FAILED, error)
            throw error
        }
    }

    // The console permits up to 13 calendar months, ending on today's UTC date.
    static getAnalyticsDateRange(today = new Date()) {
        const end = new Date(today.toISOString().slice(0, 10))
        const start = new Date(end)
        const day = start.getUTCDate()
        start.setUTCDate(1)
        start.setUTCMonth(start.getUTCMonth() - 13)
        const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate()
        start.setUTCDate(Math.min(day, lastDay))
        return [start, end].map(date => date.toISOString().slice(0, 10))
    }

    static async fetchAnalyticsData(secretkey, gameId, slug = CHART.SLUG, dateRange = this.getAnalyticsDateRange()) {
        try {
            const url = `${API.BASE_URL}${API.ENDPOINTS.ANALYTICS}`
            const data = await fetchWithTimeout(url, {
                headers: {
                    accept: API.HEADERS.ACCEPT,
                    'accept-language': API.HEADERS.ACCEPT_LANGUAGE,
                    'cache-control': API.HEADERS.CACHE_CONTROL,
                    'content-type': 'application/json',
                    pragma: API.HEADERS.PRAGMA,
                    'x-csrf-token': secretkey,
                },
                body: JSON.stringify({
                    slug: slug,
                    game_id: gameId,
                    lang: CHART.LANG,
                    mobile_slice: CHART.MOBILE_SLICE,
                    country_slice: CHART.COUNTRY_SLICE,
                    date_range: dateRange,
                }),
                method: 'POST',
                mode: 'cors',
                credentials: 'include',
            })

            return normalizeAnalyticsData(data, slug)
        } catch (error) {
            if (error.name === 'AbortError') {
                Logger.error(`${ERROR_MESSAGES.GAME_TIMEOUT} ${gameId})`)
                throw new Error(ERROR_MESSAGES.TIMEOUT)
            }
            throw error
        }
    }

    static async fetchAndParseCsrfToken() {
        const token = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content')
        if (token) return token
        try {
            const url = `${API.BASE_URL}${API.ENDPOINTS.CONSOLE}`
            const html = await fetchWithTimeout(url, {
                headers: {
                    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
                    'accept-language': API.HEADERS.ACCEPT_LANGUAGE,
                },
                method: 'GET',
                mode: 'cors',
                credentials: 'include',
            }, response => {
                if (!response.ok) throw new Error(`${ERROR_MESSAGES.HTTP_ERROR} ${response.status}`)
                return response.text()
            })
            const match = html.match(CSRF_TOKEN_PATTERN)

            if (match && match[1]) {
                return match[1]
            }

            return null
        } catch (error) {
            if (error.name === 'AbortError') {
                Logger.error(ERROR_MESSAGES.CSRF_TIMEOUT)
            } else {
                Logger.error(ERROR_MESSAGES.CSRF_FAILED, error)
            }
            return null
        }
    }
}

class TemporaryFailure extends Error {}
export class AccountError extends Error {}

async function readConsoleResponse(response) {
    if (response.ok) return response.json()
    const message = `HTTP error: ${response.status}`
    if (response.status === 403) {
        const denial = await response.json?.().catch(() => null)
        if (denial?.scope === 'module' && denial.code === 'ACCESS_DENIED') throw new Error(message)
    }
    if ([401, 403, 409].includes(response.status)) throw new AccountError(message)
    if (response.status >= 500 || [408, 429].includes(response.status)) throw new TemporaryFailure(message)
    throw new Error(message)
}

export class GamesConsole {
    requestDelay = API.REQUEST_DELAY
    controller = new AbortController()
    signal = this.controller.signal

    static route() {
        const params = new URLSearchParams(window.location.search)
        return 'games:' + JSON.stringify([params.getAll('organization'), params.getAll('iam')])
    }

    static async connect(signal) {
        const client = new GamesConsole()
        if (signal) client.signal = AbortSignal.any([signal, client.signal])
        const query = new URLSearchParams(window.location.search)
        const organization = query.get('organization')
        if (query.has('iam') || query.getAll('organization').length > 1 || (organization !== null && !/^[1-9]\d*$/.test(organization))) {
            throw new AccountError('Выберите один аккаунт в консоли.')
        }
        const session = await client.request('session')
        if (session.state !== 'authenticated' || !session.epoch) throw new AccountError('Войдите в консоль.')
        client.epoch = session.epoch
        const profile = await client.request('bootstrap', organization ? { organization } : {})
        const id = profile.catalogScope?.organization?.id
        if (profile.impersonation || profile.catalogScope?.kind !== 'organization' || !/^[1-9]\d*$/.test(id)
            || (organization && organization !== String(id)) || !profile.contextKey) {
            throw new AccountError('Выберите организацию в консоли.')
        }
        client.scope = { organization: String(id), context: profile.contextKey }
        client.cacheKey = session.identityKey ? 'games-v2:' + JSON.stringify([session.identityKey, String(id), profile.contextKey]) : null
        return client
    }

    async request(resource, params = {}) {
        const query = new URLSearchParams({ lang: CHART.LANG, ...this.scope, ...params })
        this.signal.throwIfAborted()
        let result
        try {
            result = await fetchWithTimeout(`${API.BASE_URL}/console/api/${resource}?${query}`, {
                credentials: 'include', cache: 'no-store', redirect: 'error', signal: this.signal,
                headers: this.epoch ? { 'X-Console-Session': this.epoch } : {},
            }, readConsoleResponse)
        } catch (error) {
            if (error instanceof AccountError) this.controller.abort(error)
            this.signal.throwIfAborted()
            if (error.name === 'AbortError') throw new TemporaryFailure(ERROR_MESSAGES.TIMEOUT)
            if (error instanceof TypeError) throw new TemporaryFailure('Ошибка сети')
            throw error
        }
        if (this.scope && result?.contextKey !== this.scope.context) {
            this.controller.abort(new AccountError('Аккаунт изменился. Обновите страницу.'))
        }
        this.signal.throwIfAborted()
        return result
    }

    async fetchGamesList() {
        const games = []
        const ids = new Set()
        const pageSize = 50
        for (let pageNumber = 0; pageNumber < 2; pageNumber++) {
            const data = await this.request('games', { pageNumber, pageSize, filter: 'published' })
            if (data.pageNumber !== pageNumber || data.pageSize !== pageSize || !Number.isSafeInteger(data.totalItems)
                || !Array.isArray(data.rows) || data.rows.length !== Math.min(pageSize, data.totalItems - games.length)) {
                throw new Error('Неполный список игр')
            }
            for (const row of data.rows) {
                const id = Number(row.id)
                if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id) || typeof row.title !== 'string') throw new Error('Некорректная игра')
                ids.add(id)
                games.push({ id, name: row.title, url: `${API.BASE_URL}/console/games/${id}?organization=${this.scope.organization}#metrics` })
            }
            if (games.length === data.totalItems) return games
        }
        this.truncated = true
        return games
    }

    async fetchMonth(period, games) {
        const ids = new Set(games.map(game => game.id))
        const totals = {}
        const pageSize = 50
        for (let page = 1; ; page++) {
            const { income } = await this.request('finance/income', { period, page, pageSize })
            const pagination = income?.pagination
            if (income?.period !== period || income.currency !== 'RUB' || income.game !== null
                || pagination?.page !== page || pagination.pageSize !== pageSize
                || !Number.isSafeInteger(pagination.totalItems) || !Array.isArray(income.rows)
                || income.rows.length !== Math.min(pageSize, pagination.totalItems - (page - 1) * pageSize)) {
                throw new Error('Не совпали параметры финансового отчёта')
            }
            for (const row of income.rows) {
                const id = Number(row.id)
                if (!ids.has(id)) continue
                if (totals[id] || ![row.estimatedIncome, row.advertising, row.iap].every(value => value === null || Number.isFinite(value))) {
                    throw new Error('Некорректная строка финансового отчёта')
                }
                totals[id] = row.estimatedIncome === null
                    ? { totalRevenue: null, advertising: null, inApp: null }
                    : { totalRevenue: row.estimatedIncome, advertising: row.advertising, inApp: row.iap }
            }
            if (page * pageSize >= pagination.totalItems || Object.keys(totals).length === ids.size) return totals
        }
    }

    async fetchDateRange(game) {
        const data = await this.request('game-metrics', { game, tab: 'game', mode: 'layout' })
        const { min, max } = data.dateRange || {}
        if (String(data.gameId) !== String(game) || data.activeTab !== 'game' || !validDay(min) || !validDay(max) || min > max) {
            throw new Error('Не удалось определить доступный период метрик')
        }
        return [min, max]
    }

    async fetchChart(game, slug, [start, end]) {
        if (slug !== CHART.SLUG) return this.fetchChartRange(game, slug, start, end)

        // Long income queries can return a disabled chart even for published games.
        const series = new Map()
        const day = 86400000
        const failures = []
        let missingLatestFrom = null
        const first = Date.parse(start)
        const last = Date.parse(end)
        for (let to = last; to >= first; to -= 90 * day) {
            if (to !== last && this.requestDelay) await new Promise(resolve => setTimeout(resolve, this.requestDelay))
            const range = [Math.max(first, to - 89 * day), to].map(value => new Date(value).toISOString().slice(0, 10))
            try {
                const chart = await this.fetchChartRange(game, slug, ...range)
                for (const item of chart.options.series) {
                    if (!series.has(item.id)) series.set(item.id, { id: item.id, data: [] })
                    series.get(item.id).data.unshift(...item.data)
                }
            } catch (error) {
                if (!(error instanceof TemporaryFailure)) throw error
                if (to === last) missingLatestFrom = Date.parse(range[0])
                failures.push(`${range.join(' — ')}: ${error.message}`)
            }
        }
        return { options: { series: [...series.values()] }, failures, missingLatestFrom }
    }

    async fetchChartRange(game, slug, dateFrom, dateTo, retries = 3) {
        const tab = slug === CHART.SLUG ? 'adv' : 'game'
        const data = await this.request('game-metrics/charts', { game, tab, dateFrom, dateTo, chartIds: slug })
        if (String(data.gameId) !== String(game) || data.activeTab !== tab || data.dateRange?.start !== dateFrom
            || data.dateRange.end !== dateTo || data.charts?.length !== 1 || data.charts[0]?.id !== slug) {
            throw new Error('Не совпали игра, период или метрика')
        }
        if (data.charts[0].availability?.enabled === false) {
            if (retries > 0) {
                await new Promise(resolve => setTimeout(resolve, this.requestDelay))
                return this.fetchChartRange(game, slug, dateFrom, dateTo, retries - 1)
            }
            throw new TemporaryFailure(data.charts[0].availability.reason || 'Метрика недоступна')
        }
        return normalizeAnalyticsData(data.charts[0], slug)
    }
}
