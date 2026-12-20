import { StatsView } from './views/stats-view.js'
import { AccountError, ApiService, GamesConsole } from './services/api.service.js'
import { DomService } from './services/dom.service.js'
import { VersionService } from './services/version.service.js'
import { StatsCache } from './services/stats-cache.service.js'
import { Logger } from './services/logger.service.js'
import { API, DATA_ATTRIBUTES, CHART } from './config/constants.js'
import { formatDate } from './utils/formatters.js'
import { normalizeRequestDelay } from './utils/validators.js'
import {
    isApplicationsPage,
    findLatestTimestamp,
    findEarliestTimestamp,
    aggregateRevenueData,
    aggregatePlayersData,
    prepareGamesTableData,
    sortGamesTableData,
    extractUniqueTimestamps,
    prepareChartData,
    reportDay,
} from './utils/helpers.js'

export class App {
    constructor() {
        this.view = new StatsView()
        this.domService = new DomService(this.view)
        this.cache = new StatsCache()
        this.rawData = null
        this.selectedPeriod = 'month_current'
        this.csrfToken = null
        this.loadingWidget = null
        this.pendingLoad = false
        this.settings = {
            enabled: true,
            requestDelay: API.REQUEST_DELAY,
            selectedPeriod: 'month_current',
        }
        this.activeTab = 'overview'
        this.sortBy = 'totalRevenue'
        this.sortOrder = 'desc'
        this.selectedDate = null
        this.availableDates = []
        this.dateSelectionMode = 'period'
        this.versionChecked = false
    }

    async init() {
        await this.loadSettings()

        if (!this.settings.enabled) {
            Logger.info('Extension is disabled')
            return
        }

        this.domService.startUrlMonitoring((newUrl) => {
            this.handleUrlChange(newUrl)
        })

        this.domService.setInsertCallback(() => this.onBlockInserted())
        this.domService.startObserver()
        this.domService.startPeriodicCheck()
        this.domService.tryInsert()
    }

    async loadSettings() {
        const defaultSettings = {
            enabled: true,
            requestDelay: API.REQUEST_DELAY,
            selectedPeriod: 'month_current',
        }

        try {
            const storedSettings = await this.getStoredSettings(defaultSettings)
            const { enabled, requestDelay, selectedPeriod } = {
                ...defaultSettings,
                ...storedSettings,
            }

            this.settings = {
                enabled: Boolean(enabled),
                requestDelay: normalizeRequestDelay(requestDelay),
                selectedPeriod: this.normalizePeriod(selectedPeriod),
            }
            
            this.selectedPeriod = this.settings.selectedPeriod
        } catch (error) {
            Logger.error('Settings load failed:', error)
            this.settings = defaultSettings
            this.selectedPeriod = this.normalizePeriod(defaultSettings.selectedPeriod)
        }
    }

    getStoredSettings(defaultSettings) {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) {
            return Promise.resolve(defaultSettings)
        }

        return new Promise((resolve, reject) => {
            try {
                chrome.storage.sync.get(defaultSettings, (items) => {
                    if (chrome.runtime && chrome.runtime.lastError) {
                        reject(chrome.runtime.lastError)
                        return
                    }

                    resolve(items)
                })
            } catch (error) {
                reject(error)
            }
        })
    }



    handleUrlChange(newUrl) {
        const onList = isApplicationsPage(newUrl)
        const context = onList ? ApiService.getRelationContext() : null
        if (!onList || this.widgetContext !== context) {
            this.consoleController?.abort()
            if (this.widgetContext?.startsWith('games:')) this.pendingLoad = false
        }
        if (onList) {
            if (this.view.isInDOM() && this.widgetContext !== context) this.domService.removeBlock()
            if (!this.view.isInDOM()) this.domService.tryInsert()
            else if (this.pendingLoad && context) this.loadData()
        } else {
            clearTimeout(this.cacheTimer)
            clearTimeout(this.profileTimer)
            this.pendingLoad = false
            this.loadingWidget = null
            this.domService.removeBlock()
        }
    }

    onBlockInserted() {
        clearTimeout(this.cacheTimer)
        clearTimeout(this.profileTimer)
        this.profileTimer = null
        this.loadingWidget = null
        this.rawData = null
        this.updatedAt = null
        this.availableDates = []
        this.selectedDate = null
        this.dateSelectionMode = 'period'
        this.consoleController?.abort()
        this.consoleController = new AbortController()
        this.widgetContext = ApiService.getRelationContext()
        if (!this.versionChecked) {
            this.versionChecked = true
            this.renderVersionInfo()
        } else if (this.versionInfo) this.view.showVersionInfo(this.versionInfo)

        this.setupLoadButton()

        const widget = this.view.element
        const context = this.widgetContext
        this.cacheLookup = context && context !== '-1' ? widget : null
        if (this.cacheLookup) this.restoreCache(widget, context)
        else if (this.pendingLoad) this.loadData()
    }

    async restoreCache(widget, context) {
        const current = () => this.view.element === widget && this.view.isInDOM() && ApiService.getRelationContext() === context
        let key = context
        let client
        if (context.startsWith('games:')) {
            try {
                client = await GamesConsole.connect(this.consoleController?.signal)
                key = client.cacheKey
            } catch (error) {
                if (!current()) return
                if (this.pendingLoad) {
                    this.cacheLookup = null
                    this.pendingLoad = false
                    this.view.setNotice(`Не удалось проверить аккаунт: ${error.message}`)
                    return
                }
                key = null
            }
        }
        const cached = key ? await this.cache.read(key) : null
        if (!current()) return
        this.cacheLookup = null
        if (!cached) {
            if (this.pendingLoad) return this.loadData(false, client)
            return
        }

        this.pendingLoad = false
        const expire = () => {
            if (!current()) return
            this.view.setNotice('')
            this.view.showButton()
            this.setupLoadButton()
        }
        this.view.setNotice(`Сохранено в ${new Date(cached.updatedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`)
        this.view.showCachedActions(() => {
            if (!current()) return
            clearTimeout(this.cacheTimer)
            if (Date.now() >= cached.expiresAt || Date.now() < cached.updatedAt) return expire()
            this.displaySnapshot(cached.data, cached.updatedAt)
        }, () => { if (current()) this.loadData() })
        this.cacheTimer = setTimeout(expire, Math.max(0, cached.expiresAt - Date.now()))
    }

    displaySnapshot(snapshot, updatedAt) {
        this.rawData = snapshot
        this.updatedAt = updatedAt
        this.availableDates = extractUniqueTimestamps([...snapshot.allGamesData, ...snapshot.allPlayersData]).map(timestamp => ({
            timestamp, label: formatDate(new Date(timestamp)),
        }))
        const refresh = this.view.element.querySelector('[data-stats="refresh"]')
        if (refresh) {
            refresh.hidden = false
            refresh.onclick = () => this.loadData()
        }
        if (this.dateSelectionMode === 'specific-date' && this.selectedDate) this.updateDataForSpecificDate(this.selectedDate)
        else this.updateDataForPeriod(this.selectedPeriod)
    }

    setupLoadButton() {
        const button = document.querySelector(`[data-stats="${DATA_ATTRIBUTES.LOAD_BUTTON}"]`)
        if (button) {
            button.onclick = () => this.loadData()
        }
    }

    _setupEventHandlers(options = {}) {
        this.setupPeriodButtons()
        this.setupTabSwitcher()
        if (options.withDateSelector !== false) {
            this.setupDateSelector()
        }
        if (options.withTableSorting) {
            this.setupTableSorting()
        }
    }

    _setupDelegatedHandler(selector, handlerKey, handler) {
        const container = document.querySelector(selector)
        if (!container) return

        if (this[handlerKey]) {
            container.removeEventListener('click', this[handlerKey])
        }

        this[handlerKey] = handler
        container.addEventListener('click', handler)
    }

    setupPeriodButtons() {
        this._setupDelegatedHandler('.stats-period-selector', '_periodClickHandler', (e) => {
            const button = e.target.closest('[data-period]')
            if (button) {
                this.selectedPeriod = button.dataset.period
                this.updateDataForPeriod(this.selectedPeriod)
            }
        })
    }

    resetDateSelectorValue() {
        const selector = document.querySelector('[data-date-selector]')
        if (selector) {
            selector.value = ''
            selector.selectedIndex = 0
        }
    }

    setupDateSelector() {
        const selector = document.querySelector('[data-date-selector]')
        if (!selector) return

        if (this._dateChangeHandler) {
            selector.removeEventListener('change', this._dateChangeHandler)
        }

        this._dateChangeHandler = (e) => {
            const selectedValue = e.target.value

            if (selectedValue === '') {
                this.dateSelectionMode = 'period'
                this.selectedDate = null
                this.updateDataForPeriod(this.selectedPeriod)
            } else {
                this.dateSelectionMode = 'specific-date'
                this.selectedDate = parseInt(selectedValue, 10)
                this.updateDataForSpecificDate(this.selectedDate)
            }
        }

        selector.addEventListener('change', this._dateChangeHandler)
    }

    updateDataForPeriod(period) {
        if (!this.rawData) return

        this.selectedPeriod = period
        this.dateSelectionMode = 'period'
        this.selectedDate = null

        if (this.activeTab === 'games-table') {
            this.updateGamesTableForPeriod(period)
        } else if (this.activeTab === 'chart') {
            this.updateChartForPeriod(period)
        } else {
            const aggregatedData = this.aggregateDataForPeriod(this.rawData, period)
            this.view.showResults(aggregatedData, period, this.availableDates, this.selectedDate)
            this._setupEventHandlers()
        }

        this.updateDateDisplay(period)
        this.resetDateSelectorValue()
    }

    updateDataForSpecificDate(timestamp) {
        if (!this.rawData) return

        if (this.activeTab === 'games-table') {
            const tableData = prepareGamesTableData(
                this.rawData.allGamesData,
                this.rawData.gamesInfo,
                timestamp,
                timestamp,
                'day',
                this.rawData.allPlayersData,
            )

            const sortedData = sortGamesTableData(tableData, this.sortBy, this.sortOrder)
            this.view.showGamesTable(
                sortedData,
                'day',
                this.activeTab,
                this.availableDates,
                this.selectedDate,
            )

            this._setupEventHandlers({ withTableSorting: true })
        } else if (this.activeTab === 'chart') {
            this.updateChartForPeriod('day', { start: timestamp, end: timestamp })
        } else {
            const aggregated = aggregateRevenueData(this.rawData.allGamesData, timestamp, this.rawData.gamesInfo)
            const players = aggregatePlayersData(this.rawData.allPlayersData, timestamp, this.rawData.gamesInfo)

            const dateData = {
                date: new Date(timestamp),
                amount: aggregated.total,
                partial: aggregated.partial,
                advertising: aggregated.advertising,
                inApp: aggregated.inApp,
                gamesCount: aggregated.gamesCount,
                players: players,
            }

            this.view.showResults(dateData, 'day', this.availableDates, this.selectedDate)
            this._setupEventHandlers()
        }

        const dateElement = this.view.element.querySelector(`[data-stats="${DATA_ATTRIBUTES.DATE}"]`)
        if (dateElement) {
            dateElement.textContent = formatDate(new Date(timestamp))
        }
        this.updateNotice({ start: timestamp, end: timestamp })
    }

    updateDateDisplay(period) {
        if (!this.rawData) return

        const dateElement = this.view.element.querySelector(`[data-stats="${DATA_ATTRIBUTES.DATE}"]`)
        if (!dateElement) return

        const range = this.getPeriodRange(this.rawData, period)
        if (!range) return

        const startDate = new Date(range.start)
        const endDate = new Date(range.end)
        dateElement.textContent = `${formatDate(startDate)} — ${formatDate(endDate)}`
        this.updateNotice(range, period)
    }

    updateNotice(range, period = 'day') {
        const messages = []
        if (this.rawData.truncated) messages.push('Показаны первые 100 опубликованных игр. Остальные игры не входят в итог.')
        const errors = this.rawData.errors || []
        if (errors.length) messages.push(`Данные неполные. Не загружено метрик: ${errors.length}. Итог учитывает только загруженные доходы.`, ...errors)
        const unknownPublicationDates = this.rawData.gamesInfo.filter(game => !Number.isFinite(game.publishedAt)).length
        if (unknownPublicationDates) messages.push(`Дата публикации неизвестна у ${unknownPublicationDates} игр: для них дни до выхода пока не исключены из проверки пропусков.`)
        if (this.rawData.periodErrors?.[period]) messages.push(`Не удалось получить итог периода: ${this.rawData.periodErrors[period]}. Показана сумма дневных значений графика; возможна разница округления.`)
        const rows = prepareGamesTableData(this.rawData.allGamesData, this.rawData.gamesInfo, range.start, range.end,
            period, this.rawData.allPlayersData, period === 'day' ? null : this.rawData.periodRevenues?.[period])
        const missingReport = this.activeTab !== 'chart' && this.rawData.periodRevenues?.[period]
            && rows.some(row => row.totalRevenue === null && !row.beforePublication)
        if (missingReport) {
            messages.push('В финансовом отчёте нет суммы для части игр. Итог месяца включает только указанные в отчёте суммы. График строится по дневным значениям.')
        }
        const partialRevenue = this.activeTab === 'chart'
            ? prepareChartData(this.rawData.allGamesData, range.start, range.end, this.rawData.gamesInfo).points.some(point => point.partial)
            : rows.some(row => row.partial)
        if (partialRevenue && !missingReport) messages.push('У части игр нет значения дохода за отдельные дни или по одному из источников. Это не обязательно сбой: показана сумма доступных значений.')
        const partialPlayers = this.activeTab !== 'chart' && rows.some(row => row.players === null && !row.beforePublication)
        if (partialPlayers) messages.push('Данные игроков доступны не за все выбранные дни или игры. Неизвестные значения показаны прочерком.')
        const lastTimestamp = this.rawData.lastTimestamp
        if (this.rawData.rollingEnd && (period === 'week' || period === 'month')) {
            messages.push('Свежий интервал не загрузился. Период сохранён, отсутствующие значения показаны прочерком.')
        } else if (!lastTimestamp || reportDay(range.start) > reportDay(lastTimestamp)) messages.push('Данные графиков за выбранный период ещё не доступны. Отсутствующие значения показаны прочерком.')
        else if (reportDay(range.end) > reportDay(lastTimestamp)) messages.push('Выбранный период включает дни, за которые графики пока не содержат данных.')
        let summary = 'Даты публикации'
        if (errors.length || this.rawData.periodErrors?.[period]) summary = 'Ошибка загрузки'
        else if (this.rawData.truncated) summary = 'Первые 100 игр'
        else if (!lastTimestamp || reportDay(range.start) > reportDay(lastTimestamp)) summary = 'Графики пока недоступны'
        else if (reportDay(range.end) > reportDay(lastTimestamp)) summary = 'Есть дни без данных'
        else if (partialRevenue || partialPlayers) summary = 'Есть пропуски'
        this.view.setNotice(messages.join('\n'), { updatedAt: this.updatedAt, lastTimestamp, summary })
    }

    getPeriodRange(rawData, period) {
        if (!rawData) return null

        const lastTimestamp = rawData.lastTimestamp || rawData.loadedAt || Date.now()
        const dayMs = 24 * 60 * 60 * 1000
        const endDate = new Date(rawData.loadedAt || Date.now())

        if (period === 'all-time') {
            const start = rawData.dateRange ? Date.parse(rawData.dateRange[0]) : findEarliestTimestamp(rawData.allGamesData) || lastTimestamp
            return { start, end: lastTimestamp }
        }

        if (period === 'month_current') {
            const start = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), 1)
            const calendarEnd = Date.UTC(
                endDate.getUTCFullYear(),
                endDate.getUTCMonth() + 1,
                0,
                23,
                59,
                59,
                999,
            )
            const end = Math.min(calendarEnd, rawData.loadedAt || Date.now())
            return { start, end }
        }

        if (period === 'month_prev') {
            const start = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth() - 1, 1)
            const end = Date.UTC(
                endDate.getUTCFullYear(),
                endDate.getUTCMonth(),
                0,
                23,
                59,
                59,
                999,
            )
            return { start, end }
        }

        const daysMap = {
            week: 7,
            month: 30,
        }
        const days = daysMap[period] || 7
        const end = rawData.rollingEnd ?? lastTimestamp
        return { start: end - (days - 1) * dayMs, end }
    }

    normalizePeriod(period) {
        const map = {
            month_3: 'month_current',
        }
        const allowed = new Set([
            'week',
            'month',
            'month_current',
            'month_prev',
            'all-time',
        ])
        const normalized = map[period] || period
        return allowed.has(normalized) ? normalized : 'month_current'
    }

    aggregateDataForPeriod(rawData, period) {
        if (period === 'day') {
            return rawData.lastDay
        }

        const range = this.getPeriodRange(rawData, period)
        if (!range) return rawData.lastDay

        const { start: periodStart, end: periodEnd } = range

        const rows = prepareGamesTableData(
            rawData.allGamesData, rawData.gamesInfo, periodStart, periodEnd, period, rawData.allPlayersData,
            rawData.periodRevenues?.[period],
        )
        const sum = key => rows.every(row => row[key] === null) ? null : rows.reduce((total, row) => total + (row[key] || 0), 0)
        return {
            date: new Date(periodEnd),
            amount: sum('totalRevenue'),
            partial: rows.some(row => row.partial),
            advertising: sum('advertising'),
            inApp: sum('inApp'),
            gamesCount: rows.filter(row => !row.beforePublication || row.totalRevenue !== null).length,
            players: rows.some(row => row.players === null && !row.beforePublication) ? null : sum('players'),
        }
    }

    async renderVersionInfo() {
        try {
            const info = await VersionService.checkVersion()
            this.versionInfo = info
            this.view.showVersionInfo(info)
        } catch (error) {
            Logger.warn('Version info render skipped:', error.message)
        }
    }

    async loadData(profileSettled = false, client) {
        const widget = this.view.element
        if (this.loadingWidget === widget) return
        const context = ApiService.getRelationContext()
        if (this.cacheLookup === widget) {
            if (context?.startsWith('games:')) this.view.setNotice('Проверяем аккаунт и сохранённые данные…')
            this.pendingLoad = true
            return
        }
        if (context === '-1' && !profileSettled) {
            this.pendingLoad = true
            this.view.setNotice('Кабинет определяет аккаунт…')
            // Give navigation a moment to resolve a numbered profile after a reload.
            this.profileTimer ??= setTimeout(() => {
                this.profileTimer = null
                if (this.view.element === widget && this.view.isInDOM() && ApiService.getRelationContext() === '-1') this.loadData(true)
            }, 500)
            return
        }

        clearTimeout(this.cacheTimer)
        this.pendingLoad = false
        this.widgetContext = context
        this.loadingWidget = widget
        const current = () => this.loadingWidget === widget && this.view.element === widget && ApiService.getRelationContext() === context
        try {
            this.view.setNotice('')
            this.view.showInitialLoading()

            const consoleApi = context?.startsWith('games:') ? client ?? await GamesConsole.connect(this.consoleController?.signal) : null
            if (consoleApi) consoleApi.requestDelay = this.settings.requestDelay
            if (!current()) return
            const cacheKey = consoleApi ? consoleApi.cacheKey : context
            if (!consoleApi && !this.csrfToken) {
                const token = await ApiService.fetchAndParseCsrfToken()
                if (!current()) return
                if (token) {
                    this.csrfToken = token
                } else {
                    throw new Error('Не удалось получить токен авторизации. Попробуйте перезагрузить страницу.')
                }
            }

            const today = new Date()

            const gamesInfo = await (consoleApi || ApiService).fetchGamesList()
            if (!current()) return

            if (!gamesInfo || gamesInfo.length === 0) {
                await this.cache?.clear(cacheKey)
                if (!current()) return
                this.rawData = null
                this.updatedAt = null
                const refresh = widget.querySelector('[data-stats="refresh"]')
                if (refresh) refresh.hidden = true
                this.view.showButton()
                this.view.setNotice('Нет опубликованных игр в выбранном аккаунте.')
                this.setupLoadButton()
                return
            }

            const allGamesData = []
            const publicationDates = ApiService.fetchPublicationDates(gamesInfo.map(game => game.id))
                .then(dates => {
                    for (const game of gamesInfo) game.publishedAt = dates[game.id] ?? null
                })
                .catch(error => Logger.warn('Publication dates unavailable:', error.message))
            const allPlayersData = []
            const errors = []
            let dateRange = consoleApi ? null : ApiService.getAnalyticsDateRange(today)

            for (let i = 0; i < gamesInfo.length; i++) {
                if (!current()) return
                if (i && this.settings.requestDelay) await new Promise(resolve => setTimeout(resolve, this.settings.requestDelay))
                if (!current()) return
                const gameId = gamesInfo[i].id
                let range = dateRange
                if (consoleApi) {
                    try {
                        range = await consoleApi.fetchDateRange(gameId)
                        if (!current()) return
                        if (!dateRange) dateRange = [...range]
                        if (range[0] < dateRange[0]) dateRange[0] = range[0]
                        if (range[1] > dateRange[1]) dateRange[1] = range[1]
                    } catch (error) {
                        if (!current()) return
                        if (error instanceof AccountError) throw error
                        errors.push(`${gamesInfo[i].name}: период графиков — ${error.message}`)
                        allGamesData.push(null)
                        allPlayersData.push(null)
                        this.view.showLoadingProgress(i + 1, gamesInfo.length)
                        continue
                    }
                }

                const results = await Promise.allSettled([CHART.SLUG, CHART.PLAYERS_SLUG].map(slug => consoleApi
                    ? consoleApi.fetchChart(gameId, slug, range)
                    : ApiService.fetchAnalyticsData(this.csrfToken, gameId, slug, range)))
                if (!current()) return
                for (const [index, result] of results.entries()) {
                    const target = index === 0 ? allGamesData : allPlayersData
                    target.push(result.status === 'fulfilled' ? result.value : null)
                    if (result.status === 'fulfilled' && result.value.failures?.length) {
                        errors.push(`${gamesInfo[i].name}: доход — ${result.value.failures.join(', ')}`)
                    }
                    if (result.status === 'rejected') {
                        if (result.reason instanceof AccountError) throw result.reason
                        errors.push(`${gamesInfo[i].name}: ${index === 0 ? 'доход' : 'игроки'} — ${result.reason.message}`)
                        Logger.error(`Failed to load ${index === 0 ? 'revenue' : 'players'} for game ${gameId}:`, result.reason)
                    }
                }

                this.view.showLoadingProgress(i + 1, gamesInfo.length)
            }

            await publicationDates
            if (!current()) return
            const lastTimestamp = findLatestTimestamp([...allGamesData, ...allPlayersData])
            // A failed newest chunk must not move the rolling windows into the preceding chunk.
            const missingLatest = allGamesData.some(data => data?.missingLatestFrom != null
                && (lastTimestamp === null || lastTimestamp < data.missingLatestFrom))
            const rollingEnd = missingLatest
                ? Math.min(Date.parse(dateRange[1]), reportDay(today.getTime()) * 86400000)
                : undefined

            const aggregated = aggregateRevenueData(allGamesData, lastTimestamp, gamesInfo)
            const totalPlayers = aggregatePlayersData(allPlayersData, lastTimestamp, gamesInfo)

            const lastDate = lastTimestamp ? new Date(lastTimestamp) : today

            const lastDayData = {
                date: lastDate,
                amount: aggregated.total,
                partial: aggregated.partial,
                advertising: aggregated.advertising,
                inApp: aggregated.inApp,
                gamesCount: aggregated.gamesCount,
                players: totalPlayers,
            }

            const snapshot = {
                allGamesData: allGamesData,
                allPlayersData: allPlayersData,
                gamesInfo: gamesInfo,
                lastDay: lastDayData,
                lastTimestamp,
                rollingEnd,
                dateRange,
                loadedAt: today.getTime(),
                errors,
                truncated: Boolean(consoleApi?.truncated),
                periodRevenues: {},
                periodErrors: {},
            }

            // Period totals in the console retain precision that rounded daily chart values lose.
            const periods = consoleApi ? ['month_current', 'month_prev'] : ['week', 'month', 'month_current', 'month_prev', 'all-time']
            const totals = await Promise.allSettled(periods.map(period => {
                const range = this.getPeriodRange(snapshot, period)
                if (consoleApi) return consoleApi.fetchMonth(new Date(range.start).toISOString().slice(0, 7), gamesInfo)
                return ApiService.fetchRevenueTotals([range.start, range.end].map(value => new Date(value).toISOString().slice(0, 10)))
            }))
            if (!current()) return
            let missingIncome = false
            totals.forEach((result, index) => {
                if (result.reason instanceof AccountError) throw result.reason
                if (consoleApi && result.status === 'fulfilled') {
                    const { start, end } = this.getPeriodRange(snapshot, periods[index])
                    const inPeriod = point => point.y !== null && reportDay(point.x) >= reportDay(start) && reportDay(point.x) <= reportDay(end)
                    missingIncome ||= gamesInfo.some((game, i) => result.value[game.id]?.totalRevenue == null
                        && allGamesData[i]?.options.series.some(series => series.data.some(inPeriod)))
                }
                if (result.status === 'fulfilled') snapshot.periodRevenues[periods[index]] = result.value
                else snapshot.periodErrors[periods[index]] = result.reason.message
            })

            const updatedAt = Date.now()
            if (!errors.length && !missingIncome && !Object.keys(snapshot.periodErrors).length) {
                await this.cache?.write(cacheKey, snapshot, updatedAt)
                if (!current()) return
            }
            this.displaySnapshot(snapshot, updatedAt)

        } catch (error) {
            if (!current()) return
            Logger.error('Data load failed:', error)
            if (error instanceof AccountError) {
                this.rawData = null
                this.updatedAt = null
            }
            if (this.rawData) this.displaySnapshot(this.rawData, this.updatedAt)
            else this.view.showButton()
            this.view.setNotice(`Не удалось загрузить статистику: ${error.message}`)
            this.setupLoadButton()
        } finally {
            if (this.loadingWidget === widget) this.loadingWidget = null
        }
    }

    setupTabSwitcher() {
        this._setupDelegatedHandler('.stats-tab-switcher', '_tabClickHandler', (e) => {
            const tab = e.target.closest('[data-tab]')
            if (tab) {
                this.switchTab(tab.dataset.tab)
            }
        })
    }

    switchTab(tabKey) {
        if (!this.rawData) return

        this.activeTab = tabKey

        const tabs = document.querySelectorAll('[data-tab]')
        tabs.forEach((tab) => {
            if (tab.dataset.tab === tabKey) {
                tab.classList.add('active')
            } else {
                tab.classList.remove('active')
            }
        })

        if (this.dateSelectionMode === 'specific-date' && this.selectedDate) {
            this.updateDataForSpecificDate(this.selectedDate)
        } else {
            if (tabKey === 'games-table') {
                this.updateGamesTableForPeriod(this.selectedPeriod)
            } else if (tabKey === 'chart') {
                this.updateChartForPeriod(this.selectedPeriod)
            } else {
                const aggregatedData = this.aggregateDataForPeriod(
                    this.rawData,
                    this.selectedPeriod,
                )
                this.view.showResults(
                    aggregatedData,
                    this.selectedPeriod,
                    this.availableDates,
                    this.selectedDate,
                )
                this._setupEventHandlers()
            }

            this.updateDateDisplay(this.selectedPeriod)
        }
    }

    updateGamesTableForPeriod(period) {
        if (!this.rawData) return

        const range = this.getPeriodRange(this.rawData, period)
        if (!range) return

        const { start: periodStart, end: periodEnd } = range

        const tableData = prepareGamesTableData(
            this.rawData.allGamesData,
            this.rawData.gamesInfo,
            periodStart,
            periodEnd,
            period,
            this.rawData.allPlayersData,
            this.rawData.periodRevenues?.[period],
        )

        const sortedData = sortGamesTableData(tableData, this.sortBy, this.sortOrder)

        this.view.showGamesTable(
            sortedData,
            period,
            this.activeTab,
            this.availableDates,
            this.selectedDate,
        )

        this._setupEventHandlers({ withTableSorting: true })
    }

    updateChartForPeriod(period, range = this.getPeriodRange(this.rawData, period)) {
        if (!this.rawData) return

        if (!range) return

        const { start: periodStart, end: periodEnd } = range

        const chartData = prepareChartData(
            this.rawData.allGamesData,
            periodStart,
            periodEnd,
            this.rawData.gamesInfo,
        )

        this.view.showChart(chartData, period)

        this._setupEventHandlers({ withDateSelector: false })
    }

    setupTableSorting() {
        const headers = document.querySelectorAll('.stats-table th.sortable')
        headers.forEach((header) => {
            header.addEventListener('click', (e) => {
                const sortBy = e.currentTarget.dataset.sort

                if (this.sortBy === sortBy) {
                    this.sortOrder = this.sortOrder === 'asc' ? 'desc' : 'asc'
                } else {
                    this.sortBy = sortBy
                    this.sortOrder = 'desc'
                }

                if (this.dateSelectionMode === 'specific-date' && this.selectedDate) {
                    this.updateDataForSpecificDate(this.selectedDate)
                } else {
                    this.updateGamesTableForPeriod(this.selectedPeriod)
                }
            })
        })

        this.updateSortIndicators()
    }

    updateSortIndicators() {
        const headers = document.querySelectorAll('.stats-table th.sortable')
        headers.forEach((header) => {
            const sortBy = header.dataset.sort
            const arrow = header.querySelector('.sort-arrow')

            if (sortBy === this.sortBy) {
                header.classList.add('sorted')
                arrow.textContent = this.sortOrder === 'asc' ? '↑' : '↓'
            } else {
                header.classList.remove('sorted')
                arrow.textContent = '↕'
            }
        })
    }

    destroy() {
        clearTimeout(this.cacheTimer)
        this.domService.stopObserver()
        this.domService.stopPeriodicCheck()
        this.domService.stopUrlMonitoring()
    }
}
