/**
 * Dashboard API Server
 * 
 * Express server providing REST endpoints for the dashboard.
 * In production, also serves static dashboard files.
 */

import express from 'express';
import cors from 'cors';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import { COPY_CONFIG } from '../config/copyConfig';

export function startDashboardServer(prisma: PrismaClient, port: number): void {
    const app = express();

    app.use(cors());
    app.use(express.json());
    
    // Disable caching for API endpoints (ensures fresh data)
    app.use('/api', function (_req, res, next) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        next();
    });

    // Serve static dashboard files in production
    const dashboardPath = path.join(__dirname, '../../dashboard/dist');
    app.use(express.static(dashboardPath));

    // Health check
    app.get('/api/health', function (_req, res) {
        res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    // Get current trading mode
    app.get('/api/mode', function (_req, res) {
        res.json({
            isLive: COPY_CONFIG.TRADING.ENABLED,
            mode: COPY_CONFIG.TRADING.ENABLED ? 'LIVE' : 'PAPER'
        });
    });

    // Get all tracked markets
    app.get('/api/markets', async function (_req, res) {
        try {
            const markets = await prisma.trackedMarket.findMany({
                orderBy: { createdAt: 'desc' },
            });
            res.json(markets);
        } catch (error: unknown) {
            const err = error as Error;
            console.error('[API] /markets error:', err.message);
            res.status(500).json({ error: 'Failed to fetch markets', details: err.message });
        }
    });

    // Get paper trades
    app.get('/api/trades', async function (req, res) {
        try {
            const status = req.query.status as string | undefined;

            const trades = await prisma.paperTrade.findMany({
                where: status ? { status } : undefined,
                orderBy: { createdAt: 'desc' },
                include: { market: true },
            });
            res.json(trades);
        } catch (error: unknown) {
            const err = error as Error;
            console.error('[API] /trades error:', err.message);
            res.status(500).json({ error: 'Failed to fetch trades', details: err.message });
        }
    });

    // Get REAL trades (for live trading) - with live P&L calculation
    app.get('/api/real-trades', async function (req, res) {
        try {
            const status = req.query.status as string | undefined;

            const trades = await prisma.realTrade.findMany({
                where: status ? { status } : undefined,
                orderBy: { createdAt: 'desc' },
                include: { market: true },
            });

            // Calculate unrealized P&L for open BUY trades
            const tradesWithPnl = trades.map(trade => {
                // Only calculate for open BUY trades (positions)
                if (trade.side === 'BUY' && !trade.exitPrice && trade.market?.currentPrice) {
                    const entryPrice = trade.executedPrice || trade.requestedPrice;
                    const currentPrice = trade.market.currentPrice;
                    const shares = trade.shares || 0;

                    const unrealizedPnl = (currentPrice - entryPrice) * shares;
                    const unrealizedPct = entryPrice > 0 ? ((currentPrice - entryPrice) / entryPrice) * 100 : 0;

                    return {
                        ...trade,
                        currentPrice,
                        unrealizedPnl,
                        unrealizedPct,
                    };
                }
                return trade;
            });

            res.json(tradesWithPnl);
        } catch (error: unknown) {
            const err = error as Error;
            console.error('[API] /real-trades error:', err.message);
            res.status(500).json({ error: 'Failed to fetch real trades', details: err.message });
        }
    });

    // Unified trades endpoint - returns real or paper trades based on mode
    app.get('/api/trades-unified', async function (req, res) {
        try {
            const status = req.query.status as string | undefined;
            const isLive = COPY_CONFIG.TRADING.ENABLED;

            if (isLive) {
                const trades = await prisma.realTrade.findMany({
                    where: status ? { status } : undefined,
                    orderBy: { createdAt: 'desc' },
                    include: { market: true },
                });
                res.json({ isLive: true, trades });
            } else {
                const trades = await prisma.paperTrade.findMany({
                    where: status ? { status } : undefined,
                    orderBy: { createdAt: 'desc' },
                    include: { market: true },
                });
                res.json({ isLive: false, trades });
            }
        } catch (error: unknown) {
            const err = error as Error;
            console.error('[API] /trades-unified error:', err.message);
            res.status(500).json({ error: 'Failed to fetch trades', details: err.message });
        }
    });

    // Get stats summary (mode-aware: returns real or paper stats based on TRADING.ENABLED)
    app.get('/api/stats', async function (_req, res) {
        try {
            const isLive = COPY_CONFIG.TRADING.ENABLED;

            if (isLive) {
                // Real trades - only count BUY trades (positions), not SELL trades
                // This prevents double-counting since both BUY and SELL have realizedPnl
                const openRealTrades = await prisma.realTrade.findMany({
                    where: { side: 'BUY', status: 'FILLED', exitTradeId: null },
                    include: { market: true },
                });
                const closedRealTrades = await prisma.realTrade.findMany({
                    where: {
                        side: 'BUY',  // Only BUY trades (positions)
                        OR: [
                            { status: 'CLOSED' },
                            { exitTradeId: { not: null } }
                        ]
                    },
                });

                // Also get partial TP sells (SELL trades with RECOVER_INVESTMENT exit reason)
                const partialTPSells = await prisma.realTrade.findMany({
                    where: {
                        side: 'SELL',
                        exitReason: { startsWith: 'RECOVER_INVESTMENT' },
                        status: 'FILLED',
                    },
                });

                const realOpenExposure = openRealTrades.reduce((sum: number, t) => sum + (t.executedAmount || 0), 0);
                const realRealizedPnl = closedRealTrades.reduce((sum: number, t) => sum + (t.realizedPnl || 0), 0);
                const partialTPPnl = partialTPSells.reduce((sum: number, t) => sum + (t.realizedPnl || 0), 0);

                // Calculate unrealized P&L for open positions
                let realUnrealizedPnl = 0;
                for (const trade of openRealTrades) {
                    if (trade.market?.currentPrice) {
                        const entryPrice = trade.executedPrice || trade.requestedPrice;
                        const currentPrice = trade.market.currentPrice;
                        const shares = trade.shares || 0;
                        realUnrealizedPnl += (currentPrice - entryPrice) * shares;
                    }
                }

                const realWins = closedRealTrades.filter(t => (t.realizedPnl || 0) > 0).length;
                const realLosses = closedRealTrades.filter(t => (t.realizedPnl || 0) <= 0).length;
                const partialWins = partialTPSells.filter(t => (t.realizedPnl || 0) > 0).length;

                res.json({
                    isLive: true,
                    openTrades: openRealTrades.length,
                    closedTrades: closedRealTrades.length,
                    partialExits: partialTPSells.length,
                    totalOpenExposure: realOpenExposure,
                    unrealizedPnl: realUnrealizedPnl,
                    realizedPnl: realRealizedPnl + partialTPPnl,  // Include partial TP PnL
                    partialTPPnl: partialTPPnl,  // Separate partial TP PnL
                    totalPnl: realUnrealizedPnl + realRealizedPnl + partialTPPnl,
                    wins: realWins + partialWins,
                    losses: realLosses,
                    winRate: closedRealTrades.length > 0 ? (realWins / closedRealTrades.length) * 100 : 0,
                });
            } else {
                // Paper trades
                const openPaperTrades = await prisma.paperTrade.findMany({
                    where: { status: 'OPEN' },
                });
                const closedPaperTrades = await prisma.paperTrade.findMany({
                    where: { status: 'CLOSED' },
                });

                const paperOpenExposure = openPaperTrades.reduce((sum, t) => sum + t.costBasis, 0);
                const paperUnrealizedPnl = openPaperTrades.reduce((sum, t) => sum + t.unrealizedPnl, 0);
                const paperRealizedPnl = closedPaperTrades.reduce((sum, t) => sum + (t.realizedPnl || 0), 0);

                const paperWins = closedPaperTrades.filter(t => (t.realizedPnl || 0) > 0).length;
                const paperLosses = closedPaperTrades.filter(t => (t.realizedPnl || 0) <= 0).length;

                res.json({
                    isLive: false,
                    openTrades: openPaperTrades.length,
                    closedTrades: closedPaperTrades.length,
                    totalOpenExposure: paperOpenExposure,
                    unrealizedPnl: paperUnrealizedPnl,
                    realizedPnl: paperRealizedPnl,
                    totalPnl: paperUnrealizedPnl + paperRealizedPnl,
                    wins: paperWins,
                    losses: paperLosses,
                    winRate: closedPaperTrades.length > 0 ? (paperWins / closedPaperTrades.length) * 100 : 0,
                });
            }
        } catch (error: unknown) {
            const err = error as Error;
            console.error('[API] /stats error:', err.message);
            res.status(500).json({ error: 'Failed to fetch stats', details: err.message });
        }
    });

    // Get activity logs (trade decisions: ENTER, REJECT, EXIT)
    app.get('/api/logs', async function (req, res) {
        try {
            const limit = parseInt(req.query.limit as string) || 50;
            const decision = req.query.decision as string | undefined;

            const logs = await prisma.tradeLog.findMany({
                where: decision ? { decision } : undefined,
                orderBy: { timestamp: 'desc' },
                take: limit,
            });
            res.json(logs);
        } catch (error: unknown) {
            const err = error as Error;
            console.error('[API] /logs error:', err.message);
            res.status(500).json({ error: 'Failed to fetch logs', details: err.message });
        }
    });

    // Get daily summaries
    app.get('/api/logs/summary', async function (req, res) {
        try {
            const days = parseInt(req.query.days as string) || 7;
            const since = new Date();
            since.setDate(since.getDate() - days);

            const summaries = await prisma.dailySummary.findMany({
                where: { date: { gte: since } },
                orderBy: { date: 'desc' },
            });
            res.json(summaries);
        } catch (error: unknown) {
            const err = error as Error;
            console.error('[API] /logs/summary error:', err.message);
            res.status(500).json({ error: 'Failed to fetch summaries', details: err.message });
        }
    });

    // Get whale trade log
    app.get('/api/whale-trades', async function (req, res) {
        try {
            const limit = parseInt(req.query.limit as string) || 50;

            const trades = await prisma.whaleTradeLog.findMany({
                orderBy: { timestamp: 'desc' },
                take: limit,
            });
            res.json(trades);
        } catch (error: unknown) {
            const err = error as Error;
            console.error('[API] /whale-trades error:', err.message);
            res.status(500).json({ error: 'Failed to fetch whale trades', details: err.message });
        }
    });

    // Fallback: serve dashboard for all other routes (SPA routing)
    app.get('*', function (_req, res) {
        res.sendFile(path.join(dashboardPath, 'index.html'));
    });

    app.listen(port, function () {
        console.log(`✅ Dashboard API running at http://localhost:${port}`);
    });
}
