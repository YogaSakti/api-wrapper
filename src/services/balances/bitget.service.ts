/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-ignore
import { RestClientV2, type EarnSavingsRecordV2 } from 'bitget-api'
import { NumericBalanceMap } from '../../types/api.types'
import { toAmount } from '../../utils/number'

if (!process.env.KEY_BITGET || !process.env.SECRET_BITGET || !process.env.PASS_BITGET) {
    throw new Error('API key, secret, and passphrase must be set in the environment variables.')
}

// note the single quotes, preventing special characters such as $ from being incorrectly passed
const client = new RestClientV2({
    apiKey: process.env.KEY_BITGET,
    apiSecret: process.env.SECRET_BITGET,
    apiPass: process.env.PASS_BITGET
})

export interface BitgetEarnPositionTier {
    minApy: string
    maxApy: string
    currentApy: string
}

export interface BitgetEarnPosition {
    productCoin: string
    productLevel: string
    period: string
    holdAmount: string
    apy: BitgetEarnPositionTier[]
}

export interface BitgetEarnPositions {
    flexible: BitgetEarnPosition[]
    fixed: BitgetEarnPosition[]
}

export const getBitgetEarnPositions = async (): Promise<BitgetEarnPositions> => {
    const [flexibleResponse, fixedResponse] = await Promise.all([
        client.getEarnSavingsAssets({ periodType: 'flexible' }),
        client.getEarnSavingsAssets({ periodType: 'fixed' })
    ])

    return {
        flexible: flexibleResponse.data?.resultList ?? [],
        fixed: fixedResponse.data?.resultList ?? []
    }
}

export const aggregateBitgetBalances = ({ flexible: flexibleSavingsAssets, fixed: fixedSavingsAssets }: BitgetEarnPositions): NumericBalanceMap => {
    const savingsByCoin: NumericBalanceMap = {}
    const totalsByCoin: NumericBalanceMap = {}

    // Process flexible savings - sum by coin (vip + non-vip combined)
    if (Array.isArray(flexibleSavingsAssets)) {
        flexibleSavingsAssets.forEach((asset: any) => {
            const { productCoin, holdAmount } = asset
            if (!productCoin) return
            const coin = productCoin.toUpperCase()
            const amount = toAmount(holdAmount)
            savingsByCoin[coin] = (savingsByCoin[coin] ?? 0) + amount
            totalsByCoin[coin] = (totalsByCoin[coin] ?? 0) + amount
        })
    }

    // Process fixed savings - use productCoin-productLevel-period as key, sum duplicates
    if (Array.isArray(fixedSavingsAssets)) {
        fixedSavingsAssets.forEach((asset: any) => {
            const { productCoin, productLevel, period, holdAmount } = asset
            if (!productCoin || !productLevel) return
            const coin = productCoin.toUpperCase()
            const amount = toAmount(holdAmount)
            const key = `${coin}-${productLevel.toUpperCase()}-${period}`
            savingsByCoin[key] = (savingsByCoin[key] ?? 0) + amount
            totalsByCoin[coin] = (totalsByCoin[coin] ?? 0) + amount
        })
    }

    Object.entries(totalsByCoin).forEach(([coin, amount]) => {
        savingsByCoin[`${coin}-ALL`] = amount
    })

    return savingsByCoin
}

export const getBitgetBalances = async (): Promise<NumericBalanceMap> => {
    return aggregateBitgetBalances(await getBitgetEarnPositions())
}

const getBitgetInterestRecords = async (periodType: 'flexible' | 'fixed', startTime: number, endTime: number) => {
    const records: EarnSavingsRecordV2[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined

    for (;;) {
        const response = await client.getEarnSavingsRecords({
            periodType,
            orderType: 'pay_interest',
            startTime: String(startTime),
            endTime: String(endTime),
            limit: '100',
            ...(cursor ? { idLessThan: cursor } : {})
        })
        const rows = response.data?.resultList
        if (response.code !== '00000' || (rows !== null && !Array.isArray(rows))) {
            throw new Error('Invalid Bitget interest records response')
        }
        if (!rows?.length) return records
        records.push(...rows)

        const next = response.data.endId
        if (!next || next === '0') return records
        if (cursors.has(next)) throw new Error('Repeated Bitget interest records cursor')
        cursors.add(next)
        cursor = next
    }
}

export const getBitgetDailyInterest = async (startTime: number, endTime: number) => {
    const [flexible, fixed] = await Promise.all([
        getBitgetInterestRecords('flexible', startTime, endTime),
        getBitgetInterestRecords('fixed', startTime, endTime)
    ])
    const amounts = { USDT: 0, USDC: 0, USDGO: 0 }
    const seen = new Set<string>()
    for (const record of [...flexible, ...fixed]) {
        const { coinName, settleCoinName, orderType, orderId, ts } = record
        if (orderType !== 'pay_interest' || !Object.prototype.hasOwnProperty.call(amounts, coinName)) continue
        if (settleCoinName !== coinName) continue

        const timestamp = Number(ts)
        const amount = Number(record.amount)
        if (!orderId || !/^\d+(?:\.\d+)?$/.test(record.amount) || !Number.isFinite(amount) || !Number.isFinite(timestamp)) {
            throw new Error('Invalid Bitget interest record')
        }
        if (seen.has(orderId) || timestamp < startTime || timestamp > endTime) continue
        seen.add(orderId)
        amounts[coinName as keyof typeof amounts] += amount
    }
    return amounts
}
