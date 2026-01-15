/**
 * ExitManager Service
 * 
 * Monitors open trades (paper and real) and triggers exits based on:
 * - Trailing take profit (+12% trigger, -3%/-2% trail)
 * - Stop loss (-20%)
 * - Whale dumps (if whale sells the market)
 * - Time stop (<10 min remaining)
 * - Stagnation (<2% move in 30 min)
 */

import { PrismaClient, PaperTrade, TrackedMarket, RealTrade } from '@prisma/client';
import axios from 'axios';
import { COPY_CONFIG, GLOBAL_CONFIG, getTraderConfig, StrategyConfig } from '../config/copyConfig';
import { ExitSignal } from '../types/api';
import { TradingExecutor } from './TradingExecutor';

type PaperTradeWithMarket = PaperTrade & { market: TrackedMarket };
type RealTradeWithMarket = RealTrade & { market: TrackedMarket };

export class ExitManager {
    private prisma: PrismaClient;
    private tradingExecutor: TradingExecutor | null;
    private isRunning = false;
    private priceHistory: Map<string, { price: number; timestamp: Date }[]> = new Map();
    private stopLossTriggerTime: Map<string, Date> = new Map(); // Track when price first went below threshold
    private timedProfitEntryTime: Map<string, { range: 1 | 2; enteredAt: Date }> = new Map(); // Track when profit entered a timed exit range
    private recoveryModeActive: Map<string, { activatedAt: Date; minDrawdown: number }> = new Map(); // Track positions in recovery mode
    private inProgressExits: Set<string> = new Set(); // Prevent double-exiting in high-speed loop
    private inProgressPartials: Set<string> = new Set(); // Prevent double partial exits
    private inProgressProcessing: Set<string> = new Set(); // Prevent double-processing during price fetch
    private settledMarketTrades: Set<string> = new Set(); // Skip trades on settled markets (price 100% or 0%)
    private failedExitAttempts: Map<string, number> = new Map(); // Track failed exit attempts per trade

    constructor(prisma: PrismaClient, tradingExecutor?: TradingExecutor) {
        this.prisma = prisma;
        this.tradingExecutor = tradingExecutor || null;
    }

    /**
     * Fetch fresh price from CLOB API for critical decisions (stop loss)
     * This ensures we're not using stale cached prices
     */
    private async fetchFreshPrice(tokenId: string): Promise<number | null> {
        try {
            const response = await axios.get(`${GLOBAL_CONFIG.API.CLOB}/midpoint`, {
                params: { token_id: tokenId },
                timeout: 2000,  // Fast timeout for stop loss
            });
            return response.data?.mid ? parseFloat(response.data.mid) : null;
        } catch {
            return null;
        }
    }

    /**
     * Record price for stagnation detection
     */
    recordPrice(marketId: string, price: number): void {
        if (!this.priceHistory.has(marketId)) {
            this.priceHistory.set(marketId, []);
        }

        const history = this.priceHistory.get(marketId)!;
        history.push({ price, timestamp: new Date() });

        // Keep only last 15 minutes of data
        const cutoff = new Date(Date.now() - 15 * 60 * 1000);
        this.priceHistory.set(
            marketId,
            history.filter(h => h.timestamp > cutoff)
        );
    }

    /**
     * Check for price stagnation
     * @param stagnationMinutes - Minutes to check for stagnation
     * @param stagnationThresholdPct - Percentage threshold for stagnation
     */
    isStagnant(marketId: string, stagnationMinutes: number, stagnationThresholdPct: number): boolean {
        const history = this.priceHistory.get(marketId);
        if (!history || history.length < 2) return false;

        const STAGNATION_MINUTES = stagnationMinutes;
        const STAGNATION_THRESHOLD_PCT = stagnationThresholdPct;
        const cutoff = new Date(Date.now() - STAGNATION_MINUTES * 60 * 1000);
        const relevantPrices = history.filter(h => h.timestamp > cutoff);

        if (relevantPrices.length < 2) return false;

        const minPrice = Math.min(...relevantPrices.map(h => h.price));
        const maxPrice = Math.max(...relevantPrices.map(h => h.price));

        const pctRange = ((maxPrice - minPrice) / minPrice) * 100;
        return pctRange < STAGNATION_THRESHOLD_PCT;
    }

    /**
     * Get the net price change over the last N minutes
     * Returns percentage change (e.g., -2 means price dropped 2%)
     */
    getNetPriceChange(marketId: string, minutes: number): number | null {
        const history = this.priceHistory.get(marketId);
        if (!history || history.length < 2) return null;

        const cutoff = new Date(Date.now() - minutes * 60 * 1000);
        const relevantPrices = history.filter(h => h.timestamp > cutoff);

        if (relevantPrices.length < 2) return null;

        // Get oldest and newest price in the window
        const oldestPrice = relevantPrices[0].price;
        const newestPrice = relevantPrices[relevantPrices.length - 1].price;

        return ((newestPrice - oldestPrice) / oldestPrice) * 100;
    }

    /**
     * Check if a market is an esports market
     */
    isEsports(slug: string, traderConfig: StrategyConfig): boolean {
        const lowerSlug = slug.toLowerCase();
        return traderConfig.ESPORTS.SLUG_PATTERNS.some(pattern =>
            lowerSlug.includes(pattern.toLowerCase())
        );
    }

    /**
     * Check for timed profit exit - sell if profit stays in range for X minutes
     */
    checkTimedProfitExit(
        tradeId: string,
        profitPct: number,
        currentPrice: number,
        entryPrice: number,
        highWaterMark: number | null,
        minutesRemaining: number | null,
        marketId: string,
        marketTitle: string,
        traderConfig: StrategyConfig
    ): ExitSignal | null {
        const config = traderConfig.TIMED_PROFIT_EXIT;
        if (!config?.ENABLED) return null;

        const {
            MIN_PROFIT_PCT,
            MAX_PROFIT_PCT,
            WAIT_MINUTES,
            MAX_DRAWDOWN_FROM_PEAK_PCT,
            MIN_NET_5MIN_CHANGE_PCT,
            DISABLE_WHEN_TIME_REMAINING_MINUTES,
            DISABLE_WHEN_PROFIT_PCT,
        } = config;

        // DISABLE CHECK: If game ending soon and we're in profit, let it ride
        if (
            minutesRemaining !== null &&
            minutesRemaining < DISABLE_WHEN_TIME_REMAINING_MINUTES &&
            profitPct >= DISABLE_WHEN_PROFIT_PCT
        ) {
            if (this.timedProfitEntryTime.has(tradeId)) {
                this.timedProfitEntryTime.delete(tradeId);
            }
            return null;
        }

        const inProfitBand = profitPct >= MIN_PROFIT_PCT && profitPct <= MAX_PROFIT_PCT;
        const existing = this.timedProfitEntryTime.get(tradeId);

        if (!inProfitBand) {
            if (existing) this.timedProfitEntryTime.delete(tradeId);
            return null;
        }

        const hwm = highWaterMark ?? currentPrice;
        const drawdownFromPeak = ((hwm - currentPrice) / hwm) * 100;

        if (drawdownFromPeak > MAX_DRAWDOWN_FROM_PEAK_PCT) return null;

        const net5MinChange = this.getNetPriceChange(marketId, 5);
        if (net5MinChange !== null && net5MinChange < MIN_NET_5MIN_CHANGE_PCT) return null;

        if (existing) {
            const elapsedMinutes = (Date.now() - existing.enteredAt.getTime()) / (1000 * 60);
            if (elapsedMinutes >= WAIT_MINUTES) {
                this.timedProfitEntryTime.delete(tradeId);
                return {
                    type: 'TIMED_PROFIT_EXIT',
                    reason: `Timed exit: ${profitPct.toFixed(1)}% profit for ${elapsedMinutes.toFixed(1)} min`,
                    paperTradeId: tradeId,
                    exitPrice: currentPrice,
                };
            }
            return null;
        }

        this.timedProfitEntryTime.set(tradeId, { range: 1, enteredAt: new Date() });
        return null;
    }

    /**
     * Check recovery mode exit condition
     */
    checkRecoveryMode(
        tradeId: string,
        profitPct: number,
        currentPrice: number,
        marketTitle: string,
        traderConfig: StrategyConfig
    ): ExitSignal | null {
        const config = traderConfig.RECOVERY;
        if (!config?.ENABLED) return null;

        const { EXIT_ABOVE_BREAKEVEN_PCT, MIN_DRAWDOWN_TO_ACTIVATE } = config;
        const existing = this.recoveryModeActive.get(tradeId);

        if (!existing && profitPct <= MIN_DRAWDOWN_TO_ACTIVATE) {
            this.recoveryModeActive.set(tradeId, {
                activatedAt: new Date(),
                minDrawdown: profitPct
            });
            return null;
        }

        if (existing) {
            if (profitPct < existing.minDrawdown) existing.minDrawdown = profitPct;
            if (profitPct >= EXIT_ABOVE_BREAKEVEN_PCT) {
                this.recoveryModeActive.delete(tradeId);
                return {
                    type: 'RECOVERY_EXIT',
                    reason: `Recovery exit: ${profitPct.toFixed(1)}% (from ${existing.minDrawdown.toFixed(1)}%)`,
                    paperTradeId: tradeId,
                    exitPrice: currentPrice,
                };
            }
        }

        return null;
    }

    /**
     * Check if a REAL trade should execute partial take profit
     */
    async checkPartialTakeProfit(
        trade: RealTradeWithMarket,
        profitPct: number,
        currentPrice: number,
        traderConfig: StrategyConfig
    ): Promise<boolean> {
        const config = traderConfig.PARTIAL_TAKE_PROFIT;
        if (!config?.ENABLED || trade.partialExitDone) return false;

        const { TRIGGER_PCT, SELL_FRACTION, MIN_SHARES_TO_SPLIT } = config;
        const shares = trade.shares || 0;
        if (shares < MIN_SHARES_TO_SPLIT || profitPct < TRIGGER_PCT) return false;

        // Thread-safe: check if already in progress before acquiring lock
        if (this.inProgressPartials.has(trade.id)) return false;

        // LOCK before any async operations
        this.inProgressPartials.add(trade.id);

        try {
            if (!this.tradingExecutor) {
                return false;  // finally block will release lock
            }

            let finalSellFraction = SELL_FRACTION;
            if (SELL_FRACTION === 0) {
                const investmentAmount = trade.executedAmount || 0;
                const sharesToSell = investmentAmount / currentPrice;
                if (sharesToSell >= shares) {
                    return false;  // finally block will release lock
                }
                finalSellFraction = sharesToSell / shares;
            }

            const result = await this.tradingExecutor.executePartialSell(
                trade,
                finalSellFraction,
                `RECOVER_INVESTMENT_${TRIGGER_PCT}`
            );

            return result !== null;
        } catch (error) {
            console.error('[ExitManager] Partial sell trigger failed:', error);
            return false;
        } finally {
            // ALWAYS release lock
            this.inProgressPartials.delete(trade.id);
        }
    }

    /**
     * Check all exit conditions for a paper trade
     */
    async checkPaperExitConditions(trade: PaperTradeWithMarket): Promise<ExitSignal | null> {
        const { currentPrice, entryPrice, highWaterMark, trailingActive } = trade;
        const market = trade.market;
        if (!currentPrice) return null;

        const traderAddress = market.copierAddress || '';
        const traderConfig = getTraderConfig(traderAddress);
        this.recordPrice(market.id, currentPrice);
        const profitPct = ((currentPrice - entryPrice) / entryPrice) * 100;
        const isEsports = this.isEsports(market.slug, traderConfig);

        if (isEsports) {
            if (profitPct >= traderConfig.ESPORTS.TP_PCT) return { type: 'TP_FIXED', reason: `Esports TP: ${profitPct.toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
            if (currentPrice >= traderConfig.ESPORTS.TP_HARD_CAP_PRICE) return { type: 'HARD_CAP', reason: `Esports hard cap: ${(currentPrice * 100).toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
            if (profitPct <= traderConfig.ESPORTS.STOP_LOSS_PCT) return { type: 'STOP_LOSS', reason: `Esports stop loss: ${profitPct.toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
        }

        const hardCapPrice = entryPrice >= (traderConfig.TAKE_PROFIT.HIGH_ENTRY_THRESHOLD || 0.80)
            ? (traderConfig.TAKE_PROFIT.HIGH_ENTRY_HARD_CAP_PRICE || 0.95)
            : traderConfig.TAKE_PROFIT.HARD_CAP_PRICE;

        if (currentPrice >= hardCapPrice) return { type: 'HARD_CAP', reason: `Hard cap: ${(hardCapPrice * 100).toFixed(0)}%`, paperTradeId: trade.id, exitPrice: currentPrice };

        if (!isEsports && trailingActive && highWaterMark) {
            const peakProfitPct = ((highWaterMark - entryPrice) / entryPrice) * 100;
            if (peakProfitPct >= traderConfig.TAKE_PROFIT.ACTIVATION_PCT) {
                let effectiveTrailPct = traderConfig.TAKE_PROFIT.TRAIL_PCT;
                if (traderConfig.TAKE_PROFIT.DYNAMIC_TRAILING && highWaterMark >= traderConfig.TAKE_PROFIT.HIGH_PRICE_THRESHOLD) {
                    effectiveTrailPct = traderConfig.TAKE_PROFIT.HIGH_PRICE_TRAIL_PCT;
                }
                const exitThreshold = Math.max(peakProfitPct - effectiveTrailPct, traderConfig.TAKE_PROFIT.FLOOR_PCT);
                if (profitPct <= exitThreshold) return { type: 'TP_TRAIL', reason: `Trailing TP: ${profitPct.toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
            }
        }

        if (!isEsports) {
            const minutesRemaining = market.endDate ? (market.endDate.getTime() - Date.now()) / (1000 * 60) : null;
            const timedExitSignal = this.checkTimedProfitExit(trade.id, profitPct, currentPrice, entryPrice, highWaterMark, minutesRemaining, market.id, market.title, traderConfig);
            if (timedExitSignal) return timedExitSignal;

            if (traderConfig.RECOVERY?.ENABLED) {
                const recoverySignal = this.checkRecoveryMode(trade.id, profitPct, currentPrice, market.title, traderConfig);
                if (recoverySignal) return recoverySignal;
            }

            const { TRIGGER_PCT, PRICE_THRESHOLD_OFFSET, PRICE_THRESHOLD_MIN, HOLD_SECONDS } = traderConfig.STOP_LOSS;
            if (TRIGGER_PCT !== null && profitPct <= TRIGGER_PCT) return { type: 'STOP_LOSS', reason: `Stop loss: ${profitPct.toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };

            const dynamicThreshold = Math.max(PRICE_THRESHOLD_MIN || 0.10, entryPrice - (PRICE_THRESHOLD_OFFSET || 0.25));
            if (currentPrice < dynamicThreshold) {
                if (!this.stopLossTriggerTime.has(trade.id)) {
                    this.stopLossTriggerTime.set(trade.id, new Date());
                } else {
                    const elapsedSeconds = (Date.now() - this.stopLossTriggerTime.get(trade.id)!.getTime()) / 1000;
                    if (elapsedSeconds >= HOLD_SECONDS) {
                        this.stopLossTriggerTime.delete(trade.id);
                        return { type: 'STOP_LOSS', reason: `Time stop: ${elapsedSeconds.toFixed(0)}s`, paperTradeId: trade.id, exitPrice: currentPrice };
                    }
                }
            } else if (this.stopLossTriggerTime.has(trade.id)) {
                this.stopLossTriggerTime.delete(trade.id);
            }
        }

        if (market.endDate) {
            const minRem = (market.endDate.getTime() - Date.now()) / (1000 * 60);
            if (minRem <= traderConfig.EXIT.TIME_REMAINING_MINUTES) return { type: 'TIME_STOP', reason: `${Math.floor(minRem)} min left`, paperTradeId: trade.id, exitPrice: currentPrice };
        }

        if (((Date.now() - trade.entryTime.getTime()) / 60000) >= traderConfig.EXIT.STAGNATION_MINUTES &&
            this.isStagnant(market.id, traderConfig.EXIT.STAGNATION_MINUTES, traderConfig.EXIT.STAGNATION_THRESHOLD_PCT)) {
            return { type: 'STAGNATION', reason: `Stagnant ${traderConfig.EXIT.STAGNATION_MINUTES}m`, paperTradeId: trade.id, exitPrice: currentPrice };
        }

        return null;
    }

    /**
     * Check exit conditions for a real trade
     */
    async checkRealExitConditions(trade: RealTradeWithMarket): Promise<ExitSignal | null> {
        const market = trade.market;
        const currentPrice = market.currentPrice;
        const entryPrice = trade.entryPrice || trade.executedPrice;
        if (!currentPrice || !entryPrice) return null;

        const traderAddress = market.copierAddress || '';
        const traderConfig = getTraderConfig(traderAddress);
        this.recordPrice(market.id, currentPrice);
        const profitPct = ((currentPrice - entryPrice) / entryPrice) * 100;
        const isEsports = this.isEsports(market.slug, traderConfig);

        const conditionId = (market as any).conditionId;
        const ourOutcome = market.outcome;
        if (conditionId && ourOutcome) {
            const oppositeMarket = await this.prisma.trackedMarket.findFirst({
                where: { conditionId, outcome: { not: ourOutcome }, copyEligible: true, whaleTimestamp: { gt: trade.createdAt } },
                orderBy: { whaleTimestamp: 'desc' },
            });
            if (oppositeMarket) return { type: 'WHALE_SWITCHED', reason: `Whale switched to ${oppositeMarket.outcome}`, paperTradeId: trade.id, exitPrice: currentPrice };
        }

        if (isEsports) {
            if (profitPct >= traderConfig.ESPORTS.TP_PCT) return { type: 'TP_FIXED', reason: `Esports TP: ${profitPct.toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
            if (currentPrice >= traderConfig.ESPORTS.TP_HARD_CAP_PRICE) return { type: 'HARD_CAP', reason: `Esports hard cap: ${(currentPrice * 100).toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
            if (profitPct <= traderConfig.ESPORTS.STOP_LOSS_PCT) return { type: 'STOP_LOSS', reason: `Esports stop loss: ${profitPct.toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
        }

        if (!isEsports) {
            if (await this.checkPartialTakeProfit(trade, profitPct, currentPrice, traderConfig) || trade.partialExitDone) {
                const { RIDE_TP_PRICE, RIDE_SL_PRICE } = traderConfig.PARTIAL_TAKE_PROFIT;
                if (currentPrice >= (RIDE_TP_PRICE || 0.95)) return { type: 'TP_FIXED', reason: `Ride TP: ${(currentPrice * 100).toFixed(1)}¢`, paperTradeId: trade.id, exitPrice: currentPrice };
                if (currentPrice <= (RIDE_SL_PRICE || 0.25)) return { type: 'STOP_LOSS', reason: `Ride SL: ${(currentPrice * 100).toFixed(1)}¢`, paperTradeId: trade.id, exitPrice: currentPrice };
                return null;
            }

            const hardCapPrice = entryPrice >= (traderConfig.TAKE_PROFIT.HIGH_ENTRY_THRESHOLD || 0.80)
                ? (traderConfig.TAKE_PROFIT.HIGH_ENTRY_HARD_CAP_PRICE || 0.95)
                : traderConfig.TAKE_PROFIT.HARD_CAP_PRICE;
            if (currentPrice >= hardCapPrice) return { type: 'HARD_CAP', reason: `Hard cap: ${(hardCapPrice * 100).toFixed(0)}%`, paperTradeId: trade.id, exitPrice: currentPrice };

            let highWaterMark = trade.highWaterMark ?? entryPrice;
            let trailingActive = trade.trailingActive ?? false;
            if (currentPrice > highWaterMark) {
                highWaterMark = currentPrice;
                this.prisma.realTrade.update({ where: { id: trade.id }, data: { highWaterMark: currentPrice } }).catch(e => console.error(e));
            }
            const peakProfitPct = ((highWaterMark - entryPrice) / entryPrice) * 100;
            if (!trailingActive && peakProfitPct >= traderConfig.TAKE_PROFIT.ACTIVATION_PCT) {
                trailingActive = true;
                this.prisma.realTrade.update({ where: { id: trade.id }, data: { trailingActive: true, highWaterMark } }).catch(e => console.error(e));
            }
            if (trailingActive && highWaterMark > entryPrice) {
                let effectiveTrailPct = traderConfig.TAKE_PROFIT.TRAIL_PCT;
                if (traderConfig.TAKE_PROFIT.DYNAMIC_TRAILING && highWaterMark >= traderConfig.TAKE_PROFIT.HIGH_PRICE_THRESHOLD) effectiveTrailPct = traderConfig.TAKE_PROFIT.HIGH_PRICE_TRAIL_PCT;
                const exitThreshold = Math.max(peakProfitPct - effectiveTrailPct, traderConfig.TAKE_PROFIT.FLOOR_PCT);
                if (profitPct <= exitThreshold) return { type: 'TP_TRAIL', reason: `Trailing TP: ${profitPct.toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
            }

            const minRem = market.endDate ? (market.endDate.getTime() - Date.now()) / 60000 : null;
            const timedExit = this.checkTimedProfitExit(trade.id, profitPct, currentPrice, entryPrice, highWaterMark, minRem, market.id, market.title, traderConfig);
            if (timedExit) return timedExit;

            if (traderConfig.RECOVERY?.ENABLED) {
                const recExit = this.checkRecoveryMode(trade.id, profitPct, currentPrice, market.title, traderConfig);
                if (recExit) return recExit;
            }
        }

        if (!isEsports) {
            const { TRIGGER_PCT, HOLD_SECONDS } = traderConfig.STOP_LOSS;
            
            // DEBUG: Log stop loss check for every trade at a loss
            if (profitPct < 0) {
                console.log(`[ExitManager] 🔍 SL Check: ${trade.market.title.slice(0, 30)}... | P&L: ${profitPct.toFixed(1)}% | Trigger: ${TRIGGER_PCT}% | Price: ${(currentPrice * 100).toFixed(1)}¢`);
            }
            
            if (TRIGGER_PCT !== null && profitPct <= TRIGGER_PCT) {
                console.log(`[ExitManager] 🚨 STOP LOSS TRIGGERED: ${trade.market.title.slice(0, 30)}... | P&L: ${profitPct.toFixed(1)}% <= ${TRIGGER_PCT}%`);
                return { type: 'STOP_LOSS', reason: `Stop loss: ${profitPct.toFixed(1)}%`, paperTradeId: trade.id, exitPrice: currentPrice };
            }
        }

        return null;
    }

    /**
     * Execute a paper trade exit
     */
    async executePaperExit(trade: PaperTradeWithMarket, signal: ExitSignal): Promise<void> {
        const realizedPnl = (signal.exitPrice - trade.entryPrice) * trade.shares;
        const realizedPct = ((signal.exitPrice - trade.entryPrice) / trade.entryPrice) * 100;
        await this.prisma.paperTrade.update({
            where: { id: trade.id },
            data: { status: 'CLOSED', exitPrice: signal.exitPrice, exitReason: signal.reason || signal.type, realizedPnl, realizedPct, exitTime: new Date() },
        });
        console.log(`[ExitManager] 🚪 CLOSED ${trade.market.title.slice(0, 30)}... P&L: ${realizedPnl.toFixed(2)} (${realizedPct.toFixed(1)}%)`);
    }

    /**
     * Execute a real trade exit
     * Returns true if exit was successful, false otherwise
     */
    async executeRealExit(trade: RealTradeWithMarket, signal: ExitSignal): Promise<boolean> {
        if (!this.tradingExecutor) return false;

        // Thread-safe check: if already in progress, skip
        if (this.inProgressExits.has(trade.id)) return false;

        // LOCK IMMEDIATELY after check passes, BEFORE any async operations
        // This prevents race conditions in high-speed cycles
        this.inProgressExits.add(trade.id);

        try {
            // Fetch fresh trade data to ensure shares are current
            const freshTrade = await this.prisma.realTrade.findUnique({ where: { id: trade.id } });
            if (!freshTrade || !freshTrade.shares || freshTrade.shares <= 0) {
                console.log(`[ExitManager] ⚠️ Cannot exit: trade ${trade.id.slice(0, 8)}... has no shares (shares=${freshTrade?.shares})`);
                return false;  // finally block will release lock
            }

            // Check if trade was already exited (race condition guard)
            if (freshTrade.exitTradeId) {
                console.log(`[ExitManager] ⚠️ Trade ${trade.id.slice(0, 8)}... already exited`);
                return true;  // Already done, not a failure
            }

            const isEmergency = signal.type === 'STOP_LOSS';
            console.log(`[ExitManager] 📤 Calling executeSell for ${trade.id.slice(0, 8)}... | Emergency: ${isEmergency}`);
            const result = await this.tradingExecutor.executeSell(freshTrade as RealTrade, signal.reason || signal.type, signal.exitPrice, isEmergency);
            console.log(`[ExitManager] 📥 executeSell returned: ${result ? 'SUCCESS' : 'FAILED'}`);
            return result !== null;  // Success if we got a trade back
        } catch (error) {
            console.error('[ExitManager] Real exit failed:', error);
            return false;
        } finally {
            // ALWAYS release lock after execution (success or failure)
            this.inProgressExits.delete(trade.id);
        }
    }

    /**
     * Check for whale dumps
     */
    async checkWhaleDumps(): Promise<void> {
        const recentSells = await this.prisma.whaleTradeLog.findMany({
            where: { side: 'SELL', timestamp: { gte: new Date(Date.now() - 60000) } },
        });

        for (const sell of recentSells) {
            const paperTrades = await this.prisma.paperTrade.findMany({
                where: { market: { conditionId: sell.conditionId }, status: 'OPEN' },
                include: { market: true },
            });
            for (const trade of paperTrades) {
                await this.executePaperExit(trade as PaperTradeWithMarket, { type: 'WHALE_DUMP', reason: `Whale sold`, paperTradeId: trade.id, exitPrice: trade.market.currentPrice || 0 });
            }

            if (GLOBAL_CONFIG.TRADING.ENABLED && this.tradingExecutor) {
                const realTrades = await this.prisma.realTrade.findMany({
                    where: { market: { conditionId: sell.conditionId }, status: 'FILLED', side: 'BUY', exitTradeId: null },
                    include: { market: true },
                });
                for (const trade of realTrades) {
                    await this.executeRealExit(trade as RealTradeWithMarket, { type: 'WHALE_DUMP', reason: `Whale sold`, paperTradeId: trade.id, exitPrice: trade.market.currentPrice || 0 });
                }
            }
        }
    }

    /**
     * ULTRA-FAST: Check ONLY real trades every 200ms
     * 
     * Thread-safety: Uses early lock acquisition to prevent race conditions
     * in high-speed polling cycles.
     */
    async pollHighSpeedRealTrades(): Promise<void> {
        if (!GLOBAL_CONFIG.TRADING.ENABLED || !this.tradingExecutor) return;
        try {
            const realTrades = await this.prisma.realTrade.findMany({
                where: { status: 'FILLED', side: 'BUY', exitTradeId: null },
                include: { market: true },
            });
            if (realTrades.length === 0) return;

            await Promise.allSettled(realTrades.map(async (trade) => {
                // Thread-safe: skip if already being processed by any mechanism
                if (this.inProgressExits.has(trade.id) ||
                    this.inProgressPartials.has(trade.id) ||
                    this.inProgressProcessing.has(trade.id)) {
                    return;
                }

                // Acquire processing lock BEFORE any async work
                // This prevents another cycle from processing the same trade
                this.inProgressProcessing.add(trade.id);

                try {
                    // Skip if market is settled (price at 100% or 0%)
                    if (this.settledMarketTrades.has(trade.id)) {
                        return;
                    }

                    // Skip if too many failed attempts (likely settled or no liquidity)
                    const failedAttempts = this.failedExitAttempts.get(trade.id) || 0;
                    if (failedAttempts >= 5) {
                        // Mark as settled to stop all future attempts
                        this.settledMarketTrades.add(trade.id);
                        console.log(`[ExitManager] ⏹️ Stopping exit attempts for ${trade.id} after ${failedAttempts} failures`);
                        return;
                    }

                    const freshPrice = await this.fetchFreshPrice(trade.tokenId);
                    if (!freshPrice) return;

                    // Detect settled markets: price >= 99% or <= 1%
                    // IMPORTANT: Still execute exit for settled markets (don't just return)
                    const isSettled = freshPrice >= 0.99 || freshPrice <= 0.01;
                    if (isSettled && !this.settledMarketTrades.has(trade.id)) {
                        console.log(`[ExitManager] 🏁 Market settled for ${trade.market.title.slice(0, 30)}... (price: ${(freshPrice * 100).toFixed(1)}%) - executing emergency exit`);
                    }

                    const tradeWithPrice = { ...trade, market: { ...trade.market, currentPrice: freshPrice } } as RealTradeWithMarket;
                    
                    // For settled markets, force exit signal
                    let signal = await this.checkRealExitConditions(tradeWithPrice);
                    if (!signal && isSettled) {
                        // Force exit on settled markets - market is resolved
                        const pnlPct = ((freshPrice - trade.entryPrice!) / trade.entryPrice!) * 100;
                        signal = {
                            type: freshPrice >= 0.99 ? 'TP_FIXED' : 'STOP_LOSS',
                            reason: `Market settled @ ${(freshPrice * 100).toFixed(1)}% (${pnlPct.toFixed(1)}%)`,
                            paperTradeId: trade.id,
                            exitPrice: freshPrice,
                        };
                    }
                    
                    if (signal) {
                        console.log(`[ExitManager] [FAST-TRACK] 🏎️ Exit ${trade.id.slice(0, 8)}... triggered: ${signal.type} - ${signal.reason}`);
                        const result = await this.executeRealExit(tradeWithPrice, signal);
                        console.log(`[ExitManager] [FAST-TRACK] Exit result: ${result ? 'SUCCESS' : 'FAILED'}`);
                        // Track failed attempts
                        if (!result) {
                            this.failedExitAttempts.set(trade.id, failedAttempts + 1);
                        } else if (isSettled) {
                            // Successfully exited a settled market - mark to prevent future spam
                            this.settledMarketTrades.add(trade.id);
                        }
                    }
                } finally {
                    // Always release processing lock
                    this.inProgressProcessing.delete(trade.id);
                }
            }));
        } catch (error) {
            console.error('[ExitManager] High-speed loop error:', error);
        }
    }

    /**
     * Standard polling for paper trades
     */
    async poll(): Promise<void> {
        try {
            const paperTrades = await this.prisma.paperTrade.findMany({ where: { status: 'OPEN' }, include: { market: true } });
            if (paperTrades.length > 0) {
                const paperResults = await Promise.allSettled(paperTrades.map(t => this.checkPaperExitConditions(t as PaperTradeWithMarket)));
                for (let i = 0; i < paperResults.length; i++) {
                    const res = paperResults[i];
                    if (res.status === 'fulfilled' && res.value) await this.executePaperExit(paperTrades[i] as PaperTradeWithMarket, res.value);
                }
            }
        } catch (error) {
            console.error('[ExitManager] Error:', error);
        }
    }

    start(): void {
        if (this.isRunning) return;
        this.isRunning = true;
        console.log('[ExitManager] Started...');
        setInterval(() => { if (this.isRunning) this.poll().catch(e => console.error(e)); }, GLOBAL_CONFIG.POLLING.EXIT_CHECK_MS);
        setInterval(() => { if (this.isRunning) this.pollHighSpeedRealTrades().catch(e => console.error(e)); }, 200);
    }

    stop(): void {
        this.isRunning = false;
        console.log('[ExitManager] Stopped.');
    }
}
