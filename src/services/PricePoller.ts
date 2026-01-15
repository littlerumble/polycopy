/**
 * PricePoller Service
 * 
 * Polls CLOB midpoint API to update live prices for tracked markets.
 * Updates currentPrice on TrackedMarket and PaperTrade records.
 */

import axios from 'axios';
import { PrismaClient } from '@prisma/client';
import { GLOBAL_CONFIG } from '../config/copyConfig';
import { ClobMidpoint } from '../types/api';

export class PricePoller {
    private prisma: PrismaClient;
    private isRunning = false;

    constructor(prisma: PrismaClient) {
        this.prisma = prisma;
    }

    /**
     * Fetch midpoint price for a token from CLOB
     */
    async fetchPrice(tokenId: string): Promise<number | null> {
        try {
            const url = `${GLOBAL_CONFIG.API.CLOB}/midpoint`;
            const response = await axios.get<ClobMidpoint>(url, {
                params: { token_id: tokenId },
                timeout: 5000,
            });

            const mid = response.data?.mid;
            return mid ? parseFloat(mid) : null;
        } catch (error) {
            // Market may be closed or orderbook empty
            return null;
        }
    }

    /**
     * Update prices for all active tracked markets (PARALLEL with batching)
     */
    async updateMarketPrices(): Promise<void> {
        // Get all active markets
        const markets = await this.prisma.trackedMarket.findMany({
            where: {
                isActive: true,
                isClosed: false,
            },
        });

        if (markets.length === 0) return;

        const startTime = Date.now();
        let updated = 0;
        let failed = 0;

        // Process in parallel batches of 20 (tested - fastest with no rate limits)
        const BATCH_SIZE = 20;
        
        for (let i = 0; i < markets.length; i += BATCH_SIZE) {
            const batch = markets.slice(i, i + BATCH_SIZE);
            
            // Fetch all prices in this batch concurrently
            const results = await Promise.allSettled(
                batch.map(async (market) => {
                    const price = await this.fetchPrice(market.tokenId);
                    return { market, price };
                })
            );

            // Process results and update database
            for (const result of results) {
                if (result.status === 'fulfilled' && result.value.price !== null) {
                    const { market, price } = result.value;
                    try {
                        await this.prisma.trackedMarket.update({
                            where: { id: market.id },
                            data: {
                                currentPrice: price,
                                lastPriceUpdate: new Date(),
                            },
                        });
                        updated++;
                    } catch (e) {
                        failed++;
                    }
                } else {
                    failed++;
                }
            }
            
            // Small delay between batches to respect rate limits
            if (i + BATCH_SIZE < markets.length) {
                await new Promise(r => setTimeout(r, 50));
            }
        }

        const elapsed = Date.now() - startTime;
        console.log(`[PricePoller] Updated ${updated}/${markets.length} prices (${failed} failed) in ${elapsed}ms`);
    }

    /**
     * Update prices for all open paper trades and calculate P&L (sequential)
     */
    async updateTradePrices(): Promise<void> {
        // Get all open trades with their market data
        const trades = await this.prisma.paperTrade.findMany({
            where: { status: 'OPEN' },
            include: { market: true },
        });

        // Process trades sequentially
        for (const trade of trades) {
            if (!trade.market?.currentPrice) continue;

            const currentPrice = trade.market.currentPrice;

            // Calculate P&L
            const unrealizedPnl = (currentPrice - trade.entryPrice) * trade.shares;
            const unrealizedPct = (unrealizedPnl / trade.costBasis) * 100;

            // Update high water mark (for reference, no longer used for trailing)
            const newHighWaterMark = Math.max(
                trade.highWaterMark || trade.entryPrice,
                currentPrice
            );

            await this.prisma.paperTrade.update({
                where: { id: trade.id },
                data: {
                    currentPrice,
                    unrealizedPnl,
                    unrealizedPct,
                    highWaterMark: newHighWaterMark,
                },
            });
        }
    }

    /**
     * Run one poll cycle
     */
    async poll(): Promise<void> {
        try {
            await this.updateMarketPrices();
            await this.updateTradePrices();
        } catch (error) {
            console.error('[PricePoller] Error:', error);
        }
    }

    /**
     * Start polling loop
     */
    start(): void {
        if (this.isRunning) return;

        this.isRunning = true;
        console.log('[PricePoller] Started...');

        // Initial poll
        this.poll();

        // Set up interval
        setInterval(() => {
            if (this.isRunning) {
                this.poll();
            }
        }, GLOBAL_CONFIG.POLLING.PRICE_UPDATE_MS);
    }

    stop(): void {
        this.isRunning = false;
        console.log('[PricePoller] Stopped.');
    }
}
