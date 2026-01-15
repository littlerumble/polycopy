/**
 * TradeLogger Service
 * 
 * Async, fire-and-forget logging for trade decisions.
 * Logs AFTER actions complete so trading isn't blocked.
 * 
 * Philosophy: Log decisions, not noise.
 */

import { PrismaClient } from '@prisma/client';
import { COPY_CONFIG } from '../config/copyConfig';

interface TradeLogEntry {
    marketId?: string;
    title?: string;
    outcome?: string;
    marketType?: 'sports' | 'esports';
    whale?: string;
    whalePrice?: number;
    whaleSize?: number;
    currentPrice?: number;
    bestBid?: number;
    bestAsk?: number;
    spreadPct?: number;
    slippagePct?: number;
    decision: 'ENTER' | 'REJECT' | 'EXIT';
    reason: string;
    sizeUsd?: number;
    positionId?: string;
    ruleResults?: Record<string, 'PASS' | 'FAIL'>;
    pnlUsd?: number;
    pnlPct?: number;
}

interface OrderLogEntry {
    positionId: string;
    orderType: 'BUY' | 'SELL';
    requestedPrice: number;
    filledPrice?: number;
    filledSize?: number;
    fillPct?: number;
    txHash?: string;
    latencyMs?: number;
    status: 'FILLED' | 'PARTIAL' | 'FAILED' | 'PENDING';
}

export class TradeLogger {
    private prisma: PrismaClient;
    private static instance: TradeLogger | null = null;

    constructor(prisma: PrismaClient) {
        this.prisma = prisma;
    }

    static init(prisma: PrismaClient): TradeLogger {
        if (!TradeLogger.instance) {
            TradeLogger.instance = new TradeLogger(prisma);
        }
        return TradeLogger.instance;
    }

    static get(): TradeLogger | null {
        return TradeLogger.instance;
    }

    /**
     * Log a trade decision (ENTER, REJECT, or EXIT)
     * Fire-and-forget - doesn't block execution
     */
    logTrade(entry: TradeLogEntry): void {
        // Fire and forget - don't await
        this.prisma.tradeLog.create({
            data: {
                marketId: entry.marketId,
                title: entry.title?.slice(0, 100),
                outcome: entry.outcome,
                marketType: entry.marketType,
                whale: entry.whale,
                whalePrice: entry.whalePrice,
                whaleSize: entry.whaleSize,
                currentPrice: entry.currentPrice,
                bestBid: entry.bestBid,
                bestAsk: entry.bestAsk,
                spreadPct: entry.spreadPct,
                slippagePct: entry.slippagePct,
                decision: entry.decision,
                reason: entry.reason,
                sizeUsd: entry.sizeUsd,
                positionId: entry.positionId,
                ruleResults: entry.ruleResults ? JSON.stringify(entry.ruleResults) : null,
                pnlUsd: entry.pnlUsd,
                pnlPct: entry.pnlPct,
            },
        }).catch(err => console.error('[TradeLogger] Failed to log trade:', err));
    }

    /**
     * Log an order execution
     */
    logOrder(entry: OrderLogEntry): void {
        this.prisma.orderLog.create({
            data: {
                positionId: entry.positionId,
                orderType: entry.orderType,
                requestedPrice: entry.requestedPrice,
                filledPrice: entry.filledPrice,
                filledSize: entry.filledSize,
                fillPct: entry.fillPct,
                txHash: entry.txHash,
                latencyMs: entry.latencyMs,
                status: entry.status,
            },
        }).catch(err => console.error('[TradeLogger] Failed to log order:', err));
    }

    /**
     * Helper: Log an entry decision
     */
    logEntry(
        market: { id: string; title: string; outcome: string; slug: string; whalePrice: number; whaleSize: number; copierName?: string | null; currentPrice?: number | null },
        price: number,
        sizeUsd: number,
        positionId: string
    ): void {
        const isEsports = COPY_CONFIG.ESPORTS.SLUG_PATTERNS.some(p =>
            market.slug.toLowerCase().includes(p)
        );

        this.logTrade({
            marketId: market.id,
            title: market.title,
            outcome: market.outcome,
            marketType: isEsports ? 'esports' : 'sports',
            whale: market.copierName || 'Unknown',
            whalePrice: market.whalePrice,
            whaleSize: market.whaleSize,
            currentPrice: price,
            decision: 'ENTER',
            reason: 'ENTER_OK',
            sizeUsd,
            positionId,
        });

        console.log(`[TradeLogger] 📝 ENTER logged: ${market.title.slice(0, 40)}... @ ${(price * 100).toFixed(1)}%`);
    }

    /**
     * Helper: Log a rejected trade with rule results
     */
    logReject(
        market: { id: string; title: string; outcome: string; slug: string; whalePrice: number; whaleSize: number; copierName?: string | null; currentPrice?: number | null },
        reason: string,
        ruleResults?: Record<string, 'PASS' | 'FAIL'>,
        extra?: { currentPrice?: number; slippagePct?: number; spreadPct?: number }
    ): void {
        const isEsports = COPY_CONFIG.ESPORTS.SLUG_PATTERNS.some(p =>
            market.slug.toLowerCase().includes(p)
        );

        this.logTrade({
            marketId: market.id,
            title: market.title,
            outcome: market.outcome,
            marketType: isEsports ? 'esports' : 'sports',
            whale: market.copierName || 'Unknown',
            whalePrice: market.whalePrice,
            whaleSize: market.whaleSize,
            currentPrice: extra?.currentPrice ?? market.currentPrice ?? undefined,
            slippagePct: extra?.slippagePct,
            spreadPct: extra?.spreadPct,
            decision: 'REJECT',
            reason,
            ruleResults,
        });

        console.log(`[TradeLogger] 📝 REJECT logged: ${market.title.slice(0, 40)}... - ${reason}`);
    }

    /**
     * Helper: Log an exit
     */
    logExit(
        market: { id: string; title: string; outcome: string; slug: string },
        positionId: string,
        exitReason: string,
        exitPrice: number,
        pnlUsd: number,
        pnlPct: number
    ): void {
        const isEsports = COPY_CONFIG.ESPORTS.SLUG_PATTERNS.some(p =>
            market.slug.toLowerCase().includes(p)
        );

        this.logTrade({
            marketId: market.id,
            title: market.title,
            outcome: market.outcome,
            marketType: isEsports ? 'esports' : 'sports',
            currentPrice: exitPrice,
            decision: 'EXIT',
            reason: exitReason,
            positionId,
            pnlUsd,
            pnlPct,
        });

        const pnlSign = pnlUsd >= 0 ? '+' : '';
        console.log(`[TradeLogger] 📝 EXIT logged: ${market.title.slice(0, 40)}... ${exitReason} ${pnlSign}$${pnlUsd.toFixed(2)}`);
    }

    /**
     * Generate daily summary (call at end of day or on demand)
     */
    async generateDailySummary(date?: Date): Promise<void> {
        const targetDate = date || new Date();
        const startOfDay = new Date(targetDate);
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date(targetDate);
        endOfDay.setHours(23, 59, 59, 999);

        try {
            // Get all trade logs for the day
            const logs = await this.prisma.tradeLog.findMany({
                where: {
                    timestamp: { gte: startOfDay, lte: endOfDay },
                },
            });

            const entries = logs.filter(l => l.decision === 'ENTER');
            const exits = logs.filter(l => l.decision === 'EXIT');
            const rejects = logs.filter(l => l.decision === 'REJECT');

            const wins = exits.filter(l => (l.pnlUsd ?? 0) > 0).length;
            const losses = exits.filter(l => (l.pnlUsd ?? 0) < 0).length;
            const totalPnl = exits.reduce((sum, l) => sum + (l.pnlUsd ?? 0), 0);
            const avgSlippage = entries.length > 0
                ? entries.reduce((sum, l) => sum + (l.slippagePct ?? 0), 0) / entries.length
                : 0;

            // Count reject reasons
            const rulesTriggered: Record<string, number> = {};
            for (const r of rejects) {
                rulesTriggered[r.reason] = (rulesTriggered[r.reason] || 0) + 1;
            }

            await this.prisma.dailySummary.upsert({
                where: { date: startOfDay },
                update: {
                    tradesTaken: entries.length,
                    wins,
                    losses,
                    winRate: exits.length > 0 ? (wins / exits.length) * 100 : 0,
                    avgSlippagePct: avgSlippage,
                    totalPnlUsd: totalPnl,
                    rulesTriggered: JSON.stringify(rulesTriggered),
                },
                create: {
                    date: startOfDay,
                    tradesTaken: entries.length,
                    wins,
                    losses,
                    winRate: exits.length > 0 ? (wins / exits.length) * 100 : 0,
                    avgSlippagePct: avgSlippage,
                    totalPnlUsd: totalPnl,
                    rulesTriggered: JSON.stringify(rulesTriggered),
                },
            });

            console.log(`[TradeLogger] 📊 Daily summary generated for ${startOfDay.toISOString().split('T')[0]}`);
        } catch (err) {
            console.error('[TradeLogger] Failed to generate daily summary:', err);
        }
    }
}
