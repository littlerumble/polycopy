/**
 * RealEntryManager Service
 * 
 * Monitors eligible whale trades and executes real entries.
 * Polls TrackedMarkets for copyEligible signals and places trades.
 */

import { PrismaClient, TrackedMarket } from '@prisma/client';
import { COPY_CONFIG, GLOBAL_CONFIG, getTraderConfig } from '../config/copyConfig';
import { TradingExecutor } from './TradingExecutor';
import { TradeLogger } from './TradeLogger';

// Track markets waiting for momentum confirmation
interface MomentumWait {
    marketId: string;
    whalePrice: number;
    whaleTimestamp: Date;
    threshold: number;
}

// Track last evaluated whale entry for each market
interface EvaluatedEntry {
    whalePrice: number;
    whaleTimestamp: Date;
    rejected: boolean;
    reason?: string;
}

// Track whale's first side on each condition (game)
interface WhaleConviction {
    conditionId: string;
    firstOutcome: string;  // "Yes" or "No" - the side whale first bought
    timestamp: Date;
}

export class RealEntryManager {
    private prisma: PrismaClient;
    private tradingExecutor: TradingExecutor;
    private isRunning = false;
    private tradedMarkets: Set<string> = new Set();  // Markets we've ACTUALLY traded (permanent)
    private evaluatedEntries: Map<string, EvaluatedEntry> = new Map();  // Last whale entry we evaluated
    private momentumWaiting: Map<string, MomentumWait> = new Map();  // Markets waiting for momentum confirmation
    private whaleConvictions: Map<string, WhaleConviction> = new Map();  // Track whale's first side per condition
    private inProgressEntries: Set<string> = new Set(); // Prevent double-buys in high-speed cycles

    constructor(prisma: PrismaClient, tradingExecutor: TradingExecutor) {
        this.prisma = prisma;
        this.tradingExecutor = tradingExecutor;
    }

    /**
     * Load markets we've already traded to avoid duplicates on restart
     */
    async loadProcessedMarkets(): Promise<void> {
        // Only load FILLED trades - allow retry of FAILED/PENDING
        const existingTrades = await this.prisma.realTrade.findMany({
            where: {
                side: 'BUY',
                status: 'FILLED',
                entryPrice: { gt: 0 },  // Exclude ghost trades
            },
            select: { marketId: true },
        });

        for (const trade of existingTrades) {
            this.tradedMarkets.add(trade.marketId);
        }

        console.log(`[RealEntryManager] Loaded ${this.tradedMarkets.size} already traded markets`);
    }

    /**
     * Check for new entry opportunities
     */
    async checkEntries(): Promise<void> {
        // Find eligible markets we haven't traded yet
        const eligibleMarkets = await this.prisma.trackedMarket.findMany({
            where: {
                copyEligible: true,
                isActive: true,
                isClosed: false,
            },
        });

        for (const market of eligibleMarkets) {
            // Get trader-specific config based on who made this trade
            const traderAddress = market.copierAddress || '';
            const traderConfig = getTraderConfig(traderAddress);

            // Momentum entry config (per-trader)
            const momentumThreshold = traderConfig.ENTRY.WAIT_FOR_CROSS_PRICE;
            const momentumMaxWaitMs = (traderConfig.ENTRY.WAIT_FOR_CROSS_MAX_MINUTES || 60) * 60 * 1000;
            // Skip if we've already TRADED this market (permanent)
            if (this.tradedMarkets.has(market.id)) {
                continue;
            }

            // Skip if entry currently in progress (thread-safe check)
            if (this.inProgressEntries.has(market.id)) {
                continue;
            }

            // IMMEDIATELY lock this market to prevent double-buys in high-speed cycles
            // Lock BEFORE any async operations to prevent race conditions
            this.inProgressEntries.add(market.id);

            const currentPrice = market.currentPrice ?? market.whalePrice;
            const whalePrice = market.whalePrice;
            const whaleTimestamp = market.whaleTimestamp;

            // Safety guard: Skip if whale price is invalid (prevent division by zero)
            if (!whalePrice || whalePrice <= 0) {
                console.log(`[RealEntryManager] Skip ${market.title?.slice(0, 40)}... - invalid whale price: ${whalePrice}`);
                this.inProgressEntries.delete(market.id);
                continue;
            }

            // ========== RE-EVALUATE ON NEW HIGHER WHALE ENTRY ==========
            // If whale buys again at a HIGHER price, reconsider the market
            const lastEval = this.evaluatedEntries.get(market.id);
            if (lastEval) {
                // Check if this is a NEW whale entry (newer timestamp AND higher price)
                const isNewerEntry = whaleTimestamp > lastEval.whaleTimestamp;
                const isHigherPrice = whalePrice > lastEval.whalePrice;

                if (isNewerEntry && isHigherPrice) {
                    // Whale bought again at higher price - reconsider!
                    console.log(`[RealEntryManager] 🔄 Whale re-entry: ${market.title.slice(0, 40)}... new price ${(whalePrice * 100).toFixed(1)}% > old ${(lastEval.whalePrice * 100).toFixed(1)}%`);
                    this.evaluatedEntries.delete(market.id);  // Clear to re-evaluate
                } else if (lastEval.rejected) {
                    // Same or lower entry, already rejected - skip
                    this.inProgressEntries.delete(market.id);  // Release lock
                    continue;
                }
            }

            // ========== CONVICTION CHANGE CHECK ==========
            // If whale bought the OTHER side of this condition, their conviction changed - skip
            const conditionId = (market as any).conditionId || market.id;
            const outcome = market.outcome;
            const convictionKey = `${conditionId}`;

            const existingConviction = this.whaleConvictions.get(convictionKey);
            if (existingConviction) {
                // Whale has bought on this condition before
                if (existingConviction.firstOutcome !== outcome) {
                    // Whale switched sides! Conviction changed - don't follow
                    console.log(`[RealEntryManager] ⚠️ Skip ${market.title.slice(0, 40)}... - whale switched sides (was ${existingConviction.firstOutcome}, now ${outcome})`);
                    TradeLogger.get()?.logReject(market, 'CONVICTION_CHANGED', { conviction: 'FAIL' }, { currentPrice });
                    this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'CONVICTION_CHANGED' });
                    this.inProgressEntries.delete(market.id);  // Release lock
                    continue;
                }
            } else {
                // First time seeing whale on this condition - record their side
                this.whaleConvictions.set(convictionKey, {
                    conditionId,
                    firstOutcome: outcome,
                    timestamp: whaleTimestamp,
                });
            }

            // ========== MOMENTUM ENTRY LOGIC ==========
            // If whale bought below threshold, wait for price to cross before entering
            if (momentumThreshold && whalePrice < momentumThreshold) {
                const waitKey = market.id;

                // Check if we're already waiting for this market
                if (!this.momentumWaiting.has(waitKey)) {
                    // Start waiting for momentum confirmation
                    this.momentumWaiting.set(waitKey, {
                        marketId: market.id,
                        whalePrice,
                        whaleTimestamp: market.whaleTimestamp,
                        threshold: momentumThreshold,
                    });
                    console.log(`[RealEntryManager] 📊 Momentum wait: ${market.title.slice(0, 40)}... whale @ ${(whalePrice * 100).toFixed(1)}%, waiting for ${(momentumThreshold * 100).toFixed(0)}%`);
                }

                const waitInfo = this.momentumWaiting.get(waitKey)!;
                const waitTimeMs = Date.now() - waitInfo.whaleTimestamp.getTime();

                // Check if max wait time exceeded
                if (waitTimeMs > momentumMaxWaitMs) {
                    console.log(`[RealEntryManager] ⏱️ Momentum timeout: ${market.title.slice(0, 40)}... waited ${Math.round(waitTimeMs / 60000)} min, never crossed ${(momentumThreshold * 100).toFixed(0)}%`);
                    TradeLogger.get()?.logReject(market, 'MOMENTUM_TIMEOUT', { momentum: 'FAIL' }, { currentPrice });
                    this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'MOMENTUM_TIMEOUT' });
                    this.momentumWaiting.delete(waitKey);
                    this.inProgressEntries.delete(market.id);  // Release lock
                    continue;
                }

                // Check if price has crossed threshold
                if (currentPrice < momentumThreshold) {
                    // Still waiting - don't enter yet
                    this.inProgressEntries.delete(market.id);  // Release lock
                    continue;
                }

                // Price crossed! Clear momentum wait and proceed to entry
                console.log(`[RealEntryManager] ✅ Momentum confirmed: ${market.title.slice(0, 40)}... crossed ${(momentumThreshold * 100).toFixed(0)}% @ ${(currentPrice * 100).toFixed(1)}% after ${Math.round(waitTimeMs / 60000)} min`);
                this.momentumWaiting.delete(waitKey);
            }
            // ========== END MOMENTUM ENTRY LOGIC ==========

            // ========== PRICE PROXIMITY CHECK ==========
            // Only buy if current price is within X% of whale's entry price
            // Set to null to disable (let whale's conviction play out)
            const maxDeviationPct = traderConfig.ENTRY.MAX_PRICE_DEVIATION_PCT;

            if (maxDeviationPct !== null && maxDeviationPct !== undefined) {
                const priceDeviationPct = Math.abs((currentPrice - whalePrice) / whalePrice) * 100;

                if (priceDeviationPct > maxDeviationPct) {
                    console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - price deviation ${priceDeviationPct.toFixed(2)}% > ${maxDeviationPct}% (whale: ${(whalePrice * 100).toFixed(1)}%, current: ${(currentPrice * 100).toFixed(1)}%)`);
                    // Don't mark as processed - price might come back
                    this.inProgressEntries.delete(market.id);  // Release lock
                    continue;
                }
            }

            // ========== HIGHER CONVICTION FOR LOW PRICES ==========
            // If buying below 50%, require whale to have bought at least $100
            const minSizeBelow50 = traderConfig.ENTRY.MIN_WHALE_SIZE_BELOW_50 || 100;
            if (whalePrice < 0.50 && market.whaleSize < minSizeBelow50) {
                console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - low price ${(whalePrice * 100).toFixed(1)}% requires $${minSizeBelow50}+ whale size (got $${market.whaleSize.toFixed(0)})`);
                TradeLogger.get()?.logReject(market, 'LOW_PRICE_LOW_CONVICTION', { whale_size: 'FAIL' }, { currentPrice });
                this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'LOW_CONVICTION' });
                this.inProgressEntries.delete(market.id);  // Release lock
                continue;
            }

            // ========== CHECK IF WHALE HAS SOLD ==========
            // Skip if whale has already exited (whaleSold flag on market)
            if ((market as any).whaleSold === true) {
                console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - whale has already sold`);
                TradeLogger.get()?.logReject(market, 'WHALE_SOLD', { whale_holding: 'FAIL' }, { currentPrice });
                this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'WHALE_SOLD' });
                this.inProgressEntries.delete(market.id);  // Release lock
                continue;
            }

            // ========== HIGH CONVICTION CHECK ==========
            // If whale buys $2500+, skip ALL price checks except current < 90%
            const highConvictionSize = traderConfig.ENTRY.HIGH_CONVICTION_SIZE || 2500;
            const isHighConviction = market.whaleSize >= highConvictionSize;

            if (isHighConviction) {
                // Only check: current price < 90%
                if (currentPrice >= 0.90) {
                    console.log(`[RealEntryManager] 🐋 HIGH CONVICTION but price ${(currentPrice * 100).toFixed(1)}% >= 90% - skip`);
                    this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'HIGH_CONV_PRICE_CAP' });
                    this.inProgressEntries.delete(market.id);  // Release lock
                    continue;
                }
                console.log(`[RealEntryManager] 🐋 HIGH CONVICTION: ${market.title.slice(0, 40)}... whale bought $${market.whaleSize.toFixed(0)} @ ${(currentPrice * 100).toFixed(1)}%`);
            }

            // Check if this is an esports market (use same detection as WhaleTracker)
            const isEsports = traderConfig.ESPORTS.SLUG_PATTERNS.some(pattern =>
                market.slug.toLowerCase().includes(pattern)
            );

            // Dynamic max price: For normal markets, allow up to MAX_PRICE_WITH_WHALE_75 if whale enters at >= 0.75
            let maxPrice: number;
            if (isEsports) {
                maxPrice = traderConfig.ESPORTS.MAX_PRICE;  // Esports max
            } else if (whalePrice >= 0.75) {
                // Whale entered at 75%+, allow higher max
                maxPrice = traderConfig.ENTRY.MAX_PRICE_WITH_WHALE_75;
            } else {
                maxPrice = traderConfig.ENTRY.MAX_PRICE;  // Normal cap
            }

            // GLOBAL HARD CAP: Final safety check before execution
            const { IGNORE } = GLOBAL_CONFIG;
            if (currentPrice > IGNORE.MAX_PRICE || currentPrice < IGNORE.MIN_PRICE) {
                console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - price ${(currentPrice * 100).toFixed(1)}% outside HARD CAP [${IGNORE.MIN_PRICE * 100}% - ${IGNORE.MAX_PRICE * 100}%]`);
                TradeLogger.get()?.logReject(market, 'HARD_CAP', { price: 'FAIL' }, { currentPrice });
                this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'HARD_CAP' });
                this.inProgressEntries.delete(market.id);  // Release lock
                continue;
            }

            // Execution-time price checks - skip if HIGH CONVICTION
            if (!isHighConviction && currentPrice > maxPrice) {
                console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - price ${(currentPrice * 100).toFixed(1)}% > ${(maxPrice * 100).toFixed(0)}% max${isEsports ? ' [esports]' : ''}`);
                TradeLogger.get()?.logReject(market, 'PRICE_CAP', { max_price: 'FAIL' }, { currentPrice });
                this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'PRICE_CAP' });
                this.inProgressEntries.delete(market.id);  // Release lock
                continue;
            }

            // MIN_PRICE check at execution time - don't buy if price crashed below minimum
            const minPrice = isEsports ? traderConfig.ESPORTS.MIN_PRICE : traderConfig.ENTRY.MIN_PRICE;
            if (!isHighConviction && currentPrice < minPrice) {
                console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - price ${(currentPrice * 100).toFixed(1)}% < ${(minPrice * 100).toFixed(0)}% min (crashed since whale entry)`);
                TradeLogger.get()?.logReject(market, 'PRICE_FLOOR', { min_price: 'FAIL' }, { currentPrice });
                // Don't permanently reject - price might recover
                this.inProgressEntries.delete(market.id);  // Release lock
                continue;
            }

            // ========== TIGHT PRICE BAND CHECK ==========
            // Only enter if price is within a tight band around whale's entry:
            //   - Max 8% ABOVE whale (chase limit)
            //   - Max 5% BELOW whale (falling knife protection)
            // This ensures we don't buy falling knives or chase too high
            const slippageFromWhale = ((currentPrice - whalePrice) / whalePrice) * 100;
            const maxSlippageAbove = traderConfig.ENTRY.MAX_SLIPPAGE_FROM_WHALE_PCT ?? 8;  // Max 8% above whale
            const maxSlippageBelow = 5;  // Max 5% below whale (falling knife protection)

            if (!isHighConviction) {
                // Check if price is too HIGH (chasing)
                if (slippageFromWhale > maxSlippageAbove) {
                    console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - CHASE LIMIT: ${slippageFromWhale.toFixed(1)}% above whale > ${maxSlippageAbove}% max (whale: ${(whalePrice * 100).toFixed(1)}%, current: ${(currentPrice * 100).toFixed(1)}%)`);
                    TradeLogger.get()?.logReject(market, 'SLIPPAGE_HIGH', { slippage: 'FAIL' }, { currentPrice, slippagePct: slippageFromWhale });
                    this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'SLIPPAGE_HIGH' });
                    this.inProgressEntries.delete(market.id);
                    continue;
                }
                
                // Check if price is too LOW (falling knife)
                if (slippageFromWhale < -maxSlippageBelow) {
                    console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - FALLING KNIFE: price ${(-slippageFromWhale).toFixed(1)}% below whale > ${maxSlippageBelow}% max (whale: ${(whalePrice * 100).toFixed(1)}%, current: ${(currentPrice * 100).toFixed(1)}%)`);
                    TradeLogger.get()?.logReject(market, 'FALLING_KNIFE', { slippage: 'FAIL' }, { currentPrice, slippagePct: slippageFromWhale });
                    this.evaluatedEntries.set(market.id, { whalePrice, whaleTimestamp, rejected: true, reason: 'FALLING_KNIFE' });
                    this.inProgressEntries.delete(market.id);
                    continue;
                }
            }

            // Check if we can trade
            const { allowed, reason } = await this.tradingExecutor.canTrade(market.id);
            if (!allowed) {
                console.log(`[RealEntryManager] Skip ${market.title.slice(0, 40)}... - ${reason}`);
                this.inProgressEntries.delete(market.id);  // Release lock
                continue;  // Don't mark as processed, might be able to trade later
            }

            // Execute the trade - pass whale price for safety calculation
            console.log(`[RealEntryManager] 🚀 Executing entry for ${market.title.slice(0, 40)}...`);
            console.log(`[RealEntryManager] ${market.outcome} - whale @ ${(whalePrice * 100).toFixed(1)}%, current @ ${(currentPrice * 100).toFixed(1)}%`);

            // Lock was already acquired at start of loop iteration

            try {
                // Add to tradedMarkets BEFORE executing to prevent race conditions
                this.tradedMarkets.add(market.id);

                // Prepare constraints for execution safety (Last Mile Check)
                const executionConstraints: { minPrice?: number; maxPrice?: number } = {};

                if (isHighConviction) {
                    executionConstraints.maxPrice = 0.76; // High conviction only capped at 90 cents
                } else {
                    executionConstraints.minPrice = isEsports ? traderConfig.ESPORTS.MIN_PRICE : traderConfig.ENTRY.MIN_PRICE;
                    executionConstraints.maxPrice = maxPrice;
                }

                const trade = await this.tradingExecutor.executeBuy(market, whalePrice, executionConstraints);

                if (trade) {
                    console.log(`[RealEntryManager] ✅ Trade placed successfully`);
                    // Log entry AFTER trade completes (async, non-blocking)
                    TradeLogger.get()?.logEntry(market, currentPrice, GLOBAL_CONFIG.TRADING.SIZE_PER_TRADE, trade.id);
                } else {
                    console.log(`[RealEntryManager] ❌ Trade failed - removing from tradedMarkets for retry`);
                    this.tradedMarkets.delete(market.id);  // Allow retry on failure
                }
            } catch (error) {
                console.error('[RealEntryManager] Execution error:', error);
                this.tradedMarkets.delete(market.id);  // Allow retry on error
            } finally {
                // ALWAYS unlock after attempt
                this.inProgressEntries.delete(market.id);
            }
        }
    }

    /**
     * Run one entry check cycle
     */
    async poll(): Promise<void> {
        try {
            await this.checkEntries();
        } catch (error) {
            console.error('[RealEntryManager] Error:', error);
        }
    }

    /**
     * Start entry monitoring loop
     */
    async start(): Promise<void> {
        if (this.isRunning) return;

        this.isRunning = true;
        console.log('[RealEntryManager] Started...');

        // Load existing trades
        await this.loadProcessedMarkets();

        // Check entries at configured interval (500ms for fast detection)
        setInterval(() => {
            if (this.isRunning) {
                this.poll();
            }
        }, GLOBAL_CONFIG.POLLING.ENTRY_CHECK_MS);
    }

    stop(): void {
        this.isRunning = false;
        console.log('[RealEntryManager] Stopped.');
    }
}
