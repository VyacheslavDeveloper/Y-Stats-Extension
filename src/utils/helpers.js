import { PATHS, REVENUE_SERIES_IDS, CHART } from '../config/constants.js'
import { formatShortDate, calculateRevenuePerPlayer } from './formatters.js'

// Compare report calendar days without changing the API's original timestamps.
export const reportDay = timestamp => Math.floor(timestamp / 86400000)

function isBeforePublication(timestamp, publishedAt) {
    return timestamp !== null && Number.isFinite(publishedAt) && reportDay(timestamp) < reportDay(publishedAt)
}

// ==================== Page helpers ====================

export function isApplicationsPage(path = window.location.pathname) {
    return path === PATHS.GAMES || path === PATHS.GAMES + '/' || path === PATHS.APPLICATIONS || path === PATHS.APPLICATIONS_WITH_SLASH
}

// ==================== Data iteration helpers ====================

/**
 * Iterates over all data points in analytics data array
 * @param {Array} analyticsDataArray - Array of analytics data objects
 * @param {Function} callback - Called for each point: (point, serie, analyticsData) => void
 * @param {Function} [filter] - Optional filter: (point) => boolean
 */
function forEachDataPoint(analyticsDataArray, callback, filter = null) {
    for (const analyticsData of analyticsDataArray) {
        const series = analyticsData?.options?.series
        if (!series) continue

        for (const serie of series) {
            if (!serie.data?.length) continue

            for (const point of serie.data) {
                if (!Number.isFinite(point?.x) || (point.y !== null && !Number.isFinite(point.y))) continue
                if (filter && !filter(point)) continue
                callback(point, serie, analyticsData)
            }
        }
    }
}

/**
 * Collects unique timestamps from analytics data
 * @param {Array} analyticsDataArray
 * @param {Function} [filter] - Optional filter for points
 * @returns {Set<number>}
 */
function collectTimestamps(analyticsDataArray, filter = null) {
    const timestamps = new Map()
    forEachDataPoint(analyticsDataArray, (point) => {
        if (!timestamps.has(reportDay(point.x))) timestamps.set(reportDay(point.x), point.x)
    }, filter)
    return new Set(timestamps.values())
}

// ==================== Timestamp functions ====================

export function findLatestTimestamp(analyticsDataArray) {
    let result = null
    forEachDataPoint(analyticsDataArray, (point) => {
        if (result === null || point.x > result) {
            result = point.x
        }
    })
    return result
}

export function findEarliestTimestamp(analyticsDataArray) {
    let result = null
    forEachDataPoint(analyticsDataArray, (point) => {
        if (result === null || point.x < result) {
            result = point.x
        }
    })
    return result
}

export function extractUniqueTimestamps(analyticsDataArray) {
    const timestamps = collectTimestamps(analyticsDataArray)
    return Array.from(timestamps).sort((a, b) => b - a)
}

// ==================== Players extraction ====================

export function extractPlayersFromSeries(series, timestamp = null) {
    if (!series || !Array.isArray(series)) {
        return null
    }

    for (const serie of series) {
        if (!serie.data?.length) continue

        const serieId = serie.id || ''
        if (serieId !== CHART.PLAYERS_SERIES_ID) continue

        const dataPoint = timestamp !== null
            ? serie.data.find((point) => reportDay(point.x) === reportDay(timestamp))
            : serie.data[serie.data.length - 1]

        if (dataPoint?.y === null) return null
        if (typeof dataPoint?.y === 'number') {
            return dataPoint.y
        }
    }

    return null
}

export function aggregatePlayersData(analyticsDataArray, timestamp = null, gamesInfo = []) {
    let total = 0
    let loaded = false

    for (const [index, analyticsData] of analyticsDataArray.entries()) {
        const series = analyticsData?.options?.series
        const players = extractPlayersFromSeries(series, timestamp)
        if (players === null) {
            if (isBeforePublication(timestamp, gamesInfo[index]?.publishedAt)) continue
            return null
        }
        loaded = true
        total += players
    }

    return loaded ? total : null
}

// ==================== Revenue extraction ====================

function revenueSum(advertising, inApp) {
    return advertising === null && inApp === null ? null : (advertising ?? 0) + (inApp ?? 0)
}

function extractDayRevenue(series, timestamp, publishedAt) {
    let advertising = null
    let inApp = null
    let partial = false
    for (const item of series || []) {
        const point = timestamp === null ? item.data.at(-1) : item.data.find(p => reportDay(p.x) === reportDay(timestamp))
        if (point?.partial) partial = true
        if (!Number.isFinite(point?.y)) continue
        if (REVENUE_SERIES_IDS.ADVERTISING.includes(item.id)) advertising = (advertising ?? 0) + point.y
        if (REVENUE_SERIES_IDS.IN_APP.includes(item.id)) inApp = (inApp ?? 0) + point.y
    }
    const incomplete = partial || advertising === null || inApp === null
    return { advertising, inApp, partial: incomplete && !isBeforePublication(timestamp, publishedAt) }
}

export function aggregateRevenueData(analyticsDataArray, timestamp = null, gamesInfo = []) {
    let advertising = null
    let inApp = null
    const missingGameIndexes = []
    let incompleteSources = 0
    const unpublishedGameIndexes = []

    for (const [index, analyticsData] of analyticsDataArray.entries()) {
        const series = analyticsData?.options?.series
        const amounts = extractDayRevenue(series, timestamp, gamesInfo[index]?.publishedAt)
        if (amounts.advertising === null && amounts.inApp === null) {
            if (amounts.partial) missingGameIndexes.push(index)
            else unpublishedGameIndexes.push(index)
        } else if (amounts.partial) incompleteSources++
        if (amounts.advertising !== null) advertising = (advertising ?? 0) + amounts.advertising
        if (amounts.inApp !== null) inApp = (inApp ?? 0) + amounts.inApp
    }

    return {
        advertising,
        inApp,
        total: revenueSum(advertising, inApp),
        partial: missingGameIndexes.length > 0 || incompleteSources > 0,
        incompleteSources,
        missingGameIndexes,
        unpublishedGameIndexes,
        gamesCount: analyticsDataArray.length - unpublishedGameIndexes.length,
    }
}

// ==================== Data preparation ====================

export function prepareGamesTableData(allGamesData, gamesInfo, periodStart, periodEnd, period = null, allPlayersData = null, revenueTotals = null) {
    const lastTimestamp = findLatestTimestamp(allGamesData)
    const lastPlayersTimestamp = findLatestTimestamp(allPlayersData || [])
    return allGamesData.map((gameData, index) => {
        const gameInfo = gamesInfo[index] || {
            id: 'unknown',
            name: 'Неизвестная игра',
            url: '#',
        }

        const series = gameData?.options?.series
        const noData = !series?.length || lastTimestamp === null || reportDay(periodStart) > reportDay(lastTimestamp)
        const revenue = revenueTotals ? revenueTotals[gameInfo.id] || emptyRevenue() : noData ? emptyRevenue() : period === 'day'
            ? extractDayRevenue(series, periodEnd, gameInfo.publishedAt)
            : extractPeriodRevenue(series, periodStart, periodEnd, gameInfo.publishedAt)
        const totalRevenue = revenueTotals ? revenue.totalRevenue : revenueSum(revenue.advertising, revenue.inApp)

        const playersSeries = allPlayersData?.[index]?.options?.series
        const players = period === 'day'
            ? extractPlayersFromSeries(playersSeries, periodEnd)
            : extractPeriodPlayers(playersSeries, periodStart, Math.min(periodEnd, lastPlayersTimestamp ?? periodEnd), gameInfo.publishedAt)

        const beforePublication = isBeforePublication(periodEnd, gameInfo.publishedAt)
        const partial = revenue.partial === true || (totalRevenue === null && !beforePublication)
        const useMatchedDays = period !== 'day' && (partial || players === null || reportDay(lastPlayersTimestamp) < reportDay(periodEnd))
        const revenuePerPlayer = useMatchedDays
            ? matchedRevenuePerPlayer(series, playersSeries, periodStart, periodEnd)
            : totalRevenue === null ? null : calculateRevenuePerPlayer(totalRevenue, players)

        return {
            id: gameInfo.id,
            name: gameInfo.name,
            url: gameInfo.url,
            totalRevenue,
            players,
            revenuePerPlayer,
            partialRatio: useMatchedDays && revenuePerPlayer !== null,
            beforePublication,
            ...revenue,
            partial,
        }
    })
}

function emptyRevenue() {
    return {
        totalRevenue: null,
        advertising: null,
        inApp: null,
    }
}

function matchedRevenuePerPlayer(series, playersSeries, start, end) {
    const counts = playersSeries?.find(item => item.id === CHART.PLAYERS_SERIES_ID)?.data
    if (!series?.length || !counts?.length) return null
    let amount = 0
    let players = 0
    for (const { x, y } of counts) {
        if (!Number.isFinite(y) || reportDay(x) < reportDay(start) || reportDay(x) > reportDay(end)) continue
        const { advertising, inApp } = extractDayRevenue(series, x)
        if (advertising === null && inApp === null) continue
        amount += (advertising ?? 0) + (inApp ?? 0)
        players += y
    }
    return calculateRevenuePerPlayer(amount, players)
}

function extractPeriodRevenue(series, periodStart, periodEnd, publishedAt) {
    let advertising = null
    let inApp = null
    let partial = false
    for (let day = reportDay(periodStart); day <= reportDay(periodEnd); day++) {
        const timestamp = day * 86400000
        const amounts = extractDayRevenue(series, timestamp, publishedAt)
        if (amounts.partial) partial = true
        if (amounts.advertising !== null) advertising = (advertising ?? 0) + amounts.advertising
        if (amounts.inApp !== null) inApp = (inApp ?? 0) + amounts.inApp
    }
    return { advertising, inApp, partial }
}

function sumPointsInPeriod(data, periodStart, periodEnd, publishedAt) {
    const points = data.filter(point => reportDay(point.x) >= reportDay(periodStart) && reportDay(point.x) <= reportDay(periodEnd))
    return !points.some(point => Number.isFinite(point.y)) || points.some(point => point.y === null && !isBeforePublication(point.x, publishedAt))
        ? null : points.reduce((sum, point) => sum + (point.y ?? 0), 0)
}

function extractPeriodPlayers(series, periodStart, periodEnd, publishedAt) {
    if (!series || !Array.isArray(series)) {
        return null
    }

    for (const serie of series) {
        if (!serie.data?.length) continue

        const serieId = serie.id || ''
        if (serieId !== CHART.PLAYERS_SERIES_ID) continue

        const firstRequiredDay = Math.max(reportDay(periodStart), Number.isFinite(publishedAt) ? reportDay(publishedAt) : reportDay(periodStart))
        const days = new Set(serie.data.filter(point => Number.isFinite(point.y)
            && reportDay(point.x) >= firstRequiredDay && reportDay(point.x) <= reportDay(periodEnd))
            .map(point => reportDay(point.x)))
        if (days.size !== Math.max(0, reportDay(periodEnd) - firstRequiredDay + 1)) return null
        return sumPointsInPeriod(serie.data, periodStart, periodEnd, publishedAt)
    }

    return null
}

export function sortGamesTableData(tableData, sortBy, sortOrder = 'desc') {
    return [...tableData].sort((a, b) => {
        const aValue = a[sortBy]
        const bValue = b[sortBy]
        if (aValue === null) return bValue === null ? 0 : 1
        if (bValue === null) return -1

        if (typeof aValue === 'string') {
            return sortOrder === 'asc'
                ? aValue.localeCompare(bValue, 'ru')
                : bValue.localeCompare(aValue, 'ru')
        }

        return sortOrder === 'asc' ? aValue - bValue : bValue - aValue
    })
}

// ==================== Chart data ====================

export function prepareChartData(allGamesData, periodStart, periodEnd, gamesInfo = []) {
    const filter = (point) => reportDay(point.x) >= reportDay(periodStart) && reportDay(point.x) <= reportDay(periodEnd)
    const timestampsSet = collectTimestamps(allGamesData, filter)
    const timestamps = Array.from(timestampsSet).sort((a, b) => a - b)

    const byDay = new Map(timestamps.map(timestamp => [reportDay(timestamp), timestamp]))
    const points = []
    for (let day = reportDay(timestamps[0]); day <= reportDay(timestamps.at(-1)); day++) {
        const timestamp = byDay.get(day) ?? day * 86400000
        const aggregated = aggregateRevenueData(allGamesData, timestamp, gamesInfo)
        points.push({
            timestamp,
            dateLabel: formatShortDate(new Date(timestamp)),
            advertising: aggregated.advertising,
            inApp: aggregated.inApp,
            total: aggregated.total,
            partial: aggregated.partial,
            gamesCount: aggregated.gamesCount,
            incompleteSources: aggregated.incompleteSources,
            missingGames: aggregated.missingGameIndexes.map(index => gamesInfo[index]?.name || 'Неизвестная игра'),
            unpublishedGames: aggregated.unpublishedGameIndexes.map(index => gamesInfo[index]?.name || 'Неизвестная игра'),
        })
    }

    return { points }
}
