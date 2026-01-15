/**
 * TradingExecutor Service
 * 
 * Handles real trade execution on Polymarket using the CLOB API.
 * Uses @polymarket/clob-client for order signing and submission.
 */

import { PrismaClient, TrackedMarket, RealTrade } from '@prisma/client';
import { ClobClient, Side } from '@polymarket/clob-client';
import { SignatureType } from '@polymarket/order-utils';
import { Wallet } from '@ethersproject/wallet';
import { COPY_CONFIG, GLOBAL_CONFIG, getTraderConfig } from '../config/copyConfig';

interface TradeResult {
    success: boolean;
    orderId?: string;
    txHash?: string;
    executedPrice?: number;
    executedAmount?: number;
    shares?: number;
    error?: string;
}

export class TradingExecutor {
    private prisma: PrismaClient;
    private clobClient: ClobClient | null = null;
    private wallet: Wallet | null = null;
    private isInitialized = false;

    constructor(prisma: PrismaClient) {
        this.prisma = prisma;
    }

    /**
     * Initialize the CLOB client with L2 credentials
     */
    async initialize(): Promise<void> {
        if (this.isInitialized) return;

        const { TRADING } = COPY_CONFIG;

        if (!TRADING.PRIVATE_KEY) {
            throw new Error('POLYGON_PRIVATE_KEY not set in environment');
        }

        if (!TRADING.FUNDER_ADDRESS) {
            throw new Error('POLYMARKET_FUNDER_ADDRESS not set in environment');
        }

        console.log('[TradingExecutor] Initializing...');

        // Create wallet from private key (ensure 0x prefix)
        const pk = TRADING.PRIVATE_KEY.startsWith('0x')
            ? TRADING.PRIVATE_KEY
            : `0x${TRADING.PRIVATE_KEY}`;
        this.wallet = new Wallet(pk);
        console.log(`[TradingExecutor] Wallet address: ${this.wallet.address}`);

        // Determine signature type
        let signatureType: SignatureType;
        switch (TRADING.SIGNATURE_TYPE) {
            case 0:
                signatureType = SignatureType.EOA;
                break;
            case 1:
                signatureType = SignatureType.POLY_PROXY;
                break;
            case 2:
                signatureType = SignatureType.POLY_GNOSIS_SAFE;
                break;
            default:
                signatureType = SignatureType.EOA;
        }

        console.log(`[TradingExecutor] Signature type: ${signatureType}`);

        // Initialize CLOB client
        this.clobClient = new ClobClient(
            COPY_CONFIG.API.CLOB,
            TRADING.CHAIN_ID,
            this.wallet,
            undefined,  // L2 creds - will be derived
            signatureType,
            TRADING.FUNDER_ADDRESS
        );

        // Derive L2 API credentials
        console.log('[TradingExecutor] Deriving L2 API credentials...');
        try {
            const apiCreds = await this.clobClient.createOrDeriveApiKey();
            console.log('[TradingExecutor] L2 credentials ready');

            // Re-initialize client with credentials
            this.clobClient = new ClobClient(
                COPY_CONFIG.API.CLOB,
                TRADING.CHAIN_ID,
                this.wallet,
                apiCreds,
                signatureType,
                TRADING.FUNDER_ADDRESS
            );
        } catch (error) {
            console.error('[TradingExecutor] Failed to derive L2 credentials:', error);
            throw error;
        }

        this.isInitialized = true;
        console.log('[TradingExecutor] ✅ Initialized successfully');
    }

    /**
     * Check if we can place a trade on this market
     */
    async canTrade(marketId: string): Promise<{ allowed: boolean; reason: string }> {
        const { TRADING } = COPY_CONFIG;

        // Check trades on this market
        const tradesOnMarket = await this.prisma.realTrade.count({
            where: {
                marketId,
                status: { in: ['PENDING', 'FILLED'] },
                side: 'BUY',
                exitTradeId: null,  // Not yet closed
            },
        });

        if (tradesOnMarket >= TRADING.MAX_TRADES_PER_MARKET) {
            return {
                allowed: false,
                reason: `Max ${TRADING.MAX_TRADES_PER_MARKET} trades per market reached (${tradesOnMarket})`,
            };
        }

        // Check total exposure
        const openTrades = await this.prisma.realTrade.findMany({
            where: {
                status: 'FILLED',
                side: 'BUY',
                exitTradeId: null,
            },
        });

        const totalExposure = openTrades.reduce((sum: number, t: RealTrade) => sum + (t.executedAmount || 0), 0);

        if (totalExposure >= TRADING.CAPITAL_TOTAL) {
            return {
                allowed: false,
                reason: `Total capital limit reached ($${totalExposure}/$${TRADING.CAPITAL_TOTAL})`,
            };
        }

        // Check if remaining capital is enough for a trade
        const remainingCapital = TRADING.CAPITAL_TOTAL - totalExposure;
        if (remainingCapital < TRADING.SIZE_PER_TRADE) {
            return {
                allowed: false,
                reason: `Insufficient capital remaining ($${remainingCapital.toFixed(2)})`,
            };
        }

        return { allowed: true, reason: 'OK' };
    }

    /**
     * Get full orderbook data for safety validation
     * 
     * IMPORTANT: CLOB API may return extreme prices first (e.g., 1% bids, 99% asks).
     * We filter for a realistic price range (10-90%) to find actual market liquidity.
     */
    async getOrderBookData(tokenId: string, skipPriceFilter: boolean = false): Promise<{
        bestBid: number | null;
        bestAsk: number | null;
        bestBidSize: number;
        bestAskSize: number;
        midpoint: number | null;
        spread: number;
        spreadPct: number;
    } | null> {
        if (!this.clobClient) return null;

        const MIN_REALISTIC_PRICE = 0.10;  // 10%
        const MAX_REALISTIC_PRICE = 0.90;  // 90%

        try {
            const book = await this.clobClient.getOrderBook(tokenId);

            // Filter bids and asks for realistic price range (skip for emergency sells)
            const realisticBids = (book.bids || [])
                .map(b => ({ price: parseFloat(b.price), size: parseFloat(b.size) }))
                .filter(b => skipPriceFilter || (b.price >= MIN_REALISTIC_PRICE && b.price <= MAX_REALISTIC_PRICE));

            const realisticAsks = (book.asks || [])
                .map(a => ({ price: parseFloat(a.price), size: parseFloat(a.size) }))
                .filter(a => skipPriceFilter || (a.price >= MIN_REALISTIC_PRICE && a.price <= MAX_REALISTIC_PRICE));

            // Find best bid (highest price in range) and best ask (lowest price in range)
            const bestBidData = realisticBids.length > 0
                ? realisticBids.reduce((best, b) => b.price > best.price ? b : best)
                : null;
            const bestAskData = realisticAsks.length > 0
                ? realisticAsks.reduce((best, a) => a.price < best.price ? a : best)
                : null;

            const bestBid = bestBidData?.price || null;
            const bestAsk = bestAskData?.price || null;
            const bestBidSize = bestBidData?.size || 0;
            const bestAskSize = bestAskData?.size || 0;

            // Calculate midpoint and spread
            let midpoint: number | null = null;
            let spread = 0;
            let spreadPct = 0;

            if (bestBid !== null && bestAsk !== null) {
                midpoint = (bestBid + bestAsk) / 2;
                spread = bestAsk - bestBid;
                spreadPct = midpoint > 0 ? (spread / midpoint) * 100 : 100;
            }

            console.log(`[TradingExecutor] Orderbook: ${realisticBids.length} bids, ${realisticAsks.length} asks in realistic range`);

            return { bestBid, bestAsk, bestBidSize, bestAskSize, midpoint, spread, spreadPct };
        } catch (error) {
            console.error('[TradingExecutor] Error fetching orderbook:', error);
            return null;
        }
    }

    /**
     * Get the best price from orderbook (simple version)
     */
    async getBestPrice(tokenId: string, side: 'BUY' | 'SELL', skipPriceFilter: boolean = false): Promise<number | null> {
        const bookData = await this.getOrderBookData(tokenId, skipPriceFilter);
        if (!bookData) return null;

        return side === 'BUY' ? bookData.bestAsk : bookData.bestBid;
    }

    /**
     * Check if slippage is acceptable
     * expectedPrice = min(whalePrice, midpoint) - protects from whale-induced spikes
     */
    checkSlippage(expectedPrice: number, actualPrice: number, side: 'BUY' | 'SELL'): boolean {
        const { MAX_SLIPPAGE_PCT } = COPY_CONFIG.TRADING;

        if (side === 'BUY') {
            // For buys, actual price should not be more than expected + slippage
            const maxAcceptable = expectedPrice * (1 + MAX_SLIPPAGE_PCT / 100);
            return actualPrice <= maxAcceptable;
        } else {
            // For sells, actual price should not be less than expected - slippage
            const minAcceptable = expectedPrice * (1 - MAX_SLIPPAGE_PCT / 100);
            return actualPrice >= minAcceptable;
        }
    }

    /**
     * Check if spread is acceptable (secondary guard)
     * Wide spread = illiquid/dangerous market
     */
    checkSpread(spreadPct: number): { ok: boolean; reason: string } {
        const MAX_SPREAD_PCT = 7;  // 7% max spread allowed

        if (spreadPct > MAX_SPREAD_PCT) {
            return { ok: false, reason: `Spread ${spreadPct.toFixed(1)}% > ${MAX_SPREAD_PCT}%` };
        }
        return { ok: true, reason: 'OK' };
    }

    /**
     * Check if orderbook has enough liquidity
     */
    checkLiquidity(availableSize: number, neededShares: number): { ok: boolean; reason: string } {
        if (availableSize < neededShares) {
            return {
                ok: false,
                reason: `Insufficient liquidity: need ${neededShares.toFixed(2)}, available ${availableSize.toFixed(2)}`
            };
        }
        return { ok: true, reason: 'OK' };
    }

    /**
     * Calculate safe expected price using min(whalePrice, midpoint)
     * This protects from whale-induced spikes and orderbook manipulation
     */
    calculateSafeExpectedPrice(whalePrice: number, midpoint: number | null): number {
        if (midpoint === null) {
            console.log(`[TradingExecutor] ⚠️ Midpoint is null - using whale price but market may be unstable`);
            return whalePrice;
        }
        
        // If midpoint is significantly below whale price, log a warning (market may be crashing)
        const crashPct = ((whalePrice - midpoint) / whalePrice) * 100;
        if (crashPct > 15) {
            console.log(`[TradingExecutor] ⚠️ Market midpoint ${(midpoint * 100).toFixed(1)}% is ${crashPct.toFixed(1)}% below whale ${(whalePrice * 100).toFixed(1)}%`);
        }
        
        return Math.min(whalePrice, midpoint);
    }

    /**
     * Log a rejected trade for debugging and analysis
     */
    async logRejectedTrade(
        market: TrackedMarket,
        whalePrice: number,
        bookData: {
            bestBid: number | null;
            bestAsk: number | null;
            midpoint: number | null;
            spreadPct: number;
            bestAskSize: number;
        } | null,
        reason: string,
        details: string,
        slippagePct?: number,
        neededShares?: number
    ): Promise<void> {
        try {
            await this.prisma.rejectedTrade.create({
                data: {
                    marketId: market.id,
                    tokenId: market.tokenId,
                    title: market.title,
                    outcome: market.outcome,
                    whalePrice,
                    bestBid: bookData?.bestBid,
                    bestAsk: bookData?.bestAsk,
                    midpoint: bookData?.midpoint,
                    spreadPct: bookData?.spreadPct,
                    rejectReason: reason,
                    rejectDetails: details,
                    slippagePct,
                    neededShares,
                    availableShares: bookData?.bestAskSize,
                },
            });
            console.log(`[TradingExecutor] 📋 Rejection logged: ${reason}`);
        } catch (error) {
            console.error('[TradingExecutor] Failed to log rejection:', error);
        }
    }

    /**
     * Execute a BUY order with comprehensive safety checks
     * 
     * Safety flow:
     * 1. Fetch full orderbook data
     * 2. Calculate safe expectedPrice = min(whalePrice, midpoint)
     * 3. Check spread (reject if > 5%)
     * 4. Check slippage (reject if ask > expectedPrice + 3%)
     * 5. Check liquidity (reject if not enough depth)
     * 6. Execute order
     */
    async executeBuy(
        market: TrackedMarket,
        whalePrice: number,
        constraints: { minPrice?: number; maxPrice?: number } = {}
    ): Promise<RealTrade | null> {
        if (!this.clobClient || !this.isInitialized) {
            console.error('[TradingExecutor] Not initialized');
            return null;
        }

        const { TRADING } = COPY_CONFIG;
        const tokenId = market.tokenId;

        console.log(`[TradingExecutor] 📈 Executing BUY: ${market.title.slice(0, 40)}...`);
        console.log(`[TradingExecutor] Whale price: ${(whalePrice * 100).toFixed(1)}%`);

        // STEP 1: Fetch full orderbook data
        const bookData = await this.getOrderBookData(tokenId);
        if (!bookData) {
            console.log('[TradingExecutor] ❌ Failed to fetch orderbook');
            return null;
        }

        if (bookData.bestAsk === null) {
            console.log('[TradingExecutor] ❌ No asks in orderbook');
            await this.logRejectedTrade(market, whalePrice, null, 'NO_ORDERBOOK', 'No asks in orderbook');
            return null;
        }

        console.log(`[TradingExecutor] Orderbook: bid=${bookData.bestBid ? (bookData.bestBid * 100).toFixed(1) + '%' : 'none'}, ask=${(bookData.bestAsk * 100).toFixed(1)}%, spread=${bookData.spreadPct.toFixed(1)}%`);

        // STEP 2: Calculate expected price
        // If slippage from whale is disabled, use current market (midpoint/ask) as expected
        // Otherwise use min(whalePrice, midpoint) to protect from manipulation
        const slippageFromWhaleEnabled = COPY_CONFIG.ENTRY.MAX_SLIPPAGE_FROM_WHALE_PCT !== null;
        let expectedPrice: number;

        if (slippageFromWhaleEnabled) {
            expectedPrice = this.calculateSafeExpectedPrice(whalePrice, bookData.midpoint);
            console.log(`[TradingExecutor] Safe expected price: ${(expectedPrice * 100).toFixed(1)}% (min of whale=${(whalePrice * 100).toFixed(1)}%, mid=${bookData.midpoint ? (bookData.midpoint * 100).toFixed(1) + '%' : 'N/A'})`);
        } else {
            // Use midpoint or ask as expected - we're following whale conviction
            expectedPrice = bookData.midpoint || bookData.bestAsk;
            console.log(`[TradingExecutor] Using market price: ${(expectedPrice * 100).toFixed(1)}% (whale conviction mode, whale was ${(whalePrice * 100).toFixed(1)}%)`);
        }

        // STEP 2.5: STALE FILL PROTECTION
        // If bestAsk is significantly above midpoint, we'd get a stale fill - REJECT
        if (bookData.midpoint) {
            const askVsMidSlippage = ((bookData.bestAsk - bookData.midpoint) / bookData.midpoint) * 100;
            const MAX_ASK_VS_MID_SLIPPAGE = 5;  // Max 5% above midpoint - tight protection
            if (askVsMidSlippage > MAX_ASK_VS_MID_SLIPPAGE) {
                console.log(`[TradingExecutor] ❌ STALE FILL PROTECTION: Ask ${(bookData.bestAsk * 100).toFixed(1)}% is ${askVsMidSlippage.toFixed(1)}% above midpoint ${(bookData.midpoint * 100).toFixed(1)}%`);
                await this.logRejectedTrade(market, whalePrice, bookData, 'STALE_FILL', `Ask vs midpoint ${askVsMidSlippage.toFixed(1)}% > ${MAX_ASK_VS_MID_SLIPPAGE}%`, askVsMidSlippage);
                return null;
            }
        } else {
            // No midpoint means thin orderbook - REJECT for safety
            console.log(`[TradingExecutor] ❌ No midpoint (thin orderbook) - cannot verify fair price`);
            await this.logRejectedTrade(market, whalePrice, bookData, 'THIN_ORDERBOOK', 'No midpoint available');
            return null;
        }

        // STEP 3: Check spread (secondary guard)
        const spreadCheck = this.checkSpread(bookData.spreadPct);
        if (!spreadCheck.ok) {
            console.log(`[TradingExecutor] ❌ ${spreadCheck.reason} - market too illiquid`);
            await this.logRejectedTrade(market, whalePrice, bookData, 'SPREAD', spreadCheck.reason);
            return null;
        }

        // STEP 4: Check slippage - ask should be within 3% of expectedPrice
        if (!this.checkSlippage(expectedPrice, bookData.bestAsk, 'BUY')) {
            const slippage = ((bookData.bestAsk - expectedPrice) / expectedPrice) * 100;
            console.log(`[TradingExecutor] ❌ Slippage ${slippage.toFixed(1)}% > ${TRADING.MAX_SLIPPAGE_PCT}%`);
            console.log(`[TradingExecutor]    Expected: ${(expectedPrice * 100).toFixed(1)}%, Ask: ${(bookData.bestAsk * 100).toFixed(1)}%`);
            await this.logRejectedTrade(market, whalePrice, bookData, 'SLIPPAGE', `Slippage ${slippage.toFixed(1)}% > ${TRADING.MAX_SLIPPAGE_PCT}%`, slippage);
            return null;
        }

        // STEP 5: Calculate order size and check liquidity
        const amount = TRADING.SIZE_PER_TRADE;  // $5
        const shares = amount / bookData.bestAsk;

        const liquidityCheck = this.checkLiquidity(bookData.bestAskSize, shares);
        if (!liquidityCheck.ok) {
            console.log(`[TradingExecutor] ❌ ${liquidityCheck.reason}`);
            await this.logRejectedTrade(market, whalePrice, bookData, 'LIQUIDITY', liquidityCheck.reason, undefined, shares);
            return null;
        }

        // STEP 6: Final Min/Max Price Safety Checks (Last Mile)
        if (constraints.minPrice && bookData.bestAsk < constraints.minPrice) {
            console.log(`[TradingExecutor] ❌ Price ${(bookData.bestAsk * 100).toFixed(1)}% < ${(constraints.minPrice * 100).toFixed(1)}% min (last mile check)`);
            await this.logRejectedTrade(market, whalePrice, bookData, 'PRICE_FLOOR', `Last mile price < min (${constraints.minPrice})`, undefined, shares);
            return null;
        }

        if (constraints.maxPrice && bookData.bestAsk > constraints.maxPrice) {
            console.log(`[TradingExecutor] ❌ Price ${(bookData.bestAsk * 100).toFixed(1)}% > ${(constraints.maxPrice * 100).toFixed(1)}% max (last mile check)`);
            await this.logRejectedTrade(market, whalePrice, bookData, 'PRICE_CAP', `Last mile price > max (${constraints.maxPrice})`, undefined, shares);
            return null;
        }

        // STEP 7: All checks passed - execute order
        console.log(`[TradingExecutor] ✅ All safety checks passed`);
        console.log(`[TradingExecutor] Placing order: ${shares.toFixed(2)} shares @ ${(bookData.bestAsk * 100).toFixed(1)}%`);

        // Create pending trade record
        const pendingTrade = await this.prisma.realTrade.create({
            data: {
                marketId: market.id,
                tokenId,
                side: 'BUY',
                requestedPrice: bookData.bestAsk,
                requestedAmount: amount,
                status: 'PENDING',
            },
        });

        try {
            const order = await this.clobClient.createAndPostOrder({
                tokenID: tokenId,
                price: bookData.bestAsk,
                size: shares,
                side: Side.BUY,
            });

            console.log(`[TradingExecutor] Order response:`, order);

            // CHECK FOR API ERRORS - the client may return error without throwing
            if (!order || order.error || order.status === 403 || !order.orderID) {
                const errorMsg = order?.error || order?.status || 'No orderID returned';
                console.error(`[TradingExecutor] ❌ Order FAILED: ${errorMsg}`);

                // Update trade as failed
                await this.prisma.realTrade.update({
                    where: { id: pendingTrade.id },
                    data: { status: 'FAILED' },
                });

                return null;
            }

            // SUCCESS - Order has a valid orderID
            const updatedTrade = await this.prisma.realTrade.update({
                where: { id: pendingTrade.id },
                data: {
                    orderId: order.orderID,
                    txHash: order.transactionsHashes?.[0] || null,
                    executedPrice: bookData.bestAsk,
                    executedAmount: amount,
                    shares,
                    entryPrice: bookData.bestAsk,
                    status: 'FILLED',
                    filledAt: new Date(),
                },
            });

            console.log(`[TradingExecutor] ✅ BUY executed: ${shares.toFixed(2)} shares @ ${(bookData.bestAsk * 100).toFixed(1)}%`);
            console.log(`[TradingExecutor] OrderID: ${order.orderID}`);
            console.log(`[TradingExecutor] TX: ${order.transactionsHashes?.[0] || 'pending'}`);

            return updatedTrade;
        } catch (error: any) {
            console.error('[TradingExecutor] ❌ Order exception:', error.message || error);

            // Update trade as failed
            await this.prisma.realTrade.update({
                where: { id: pendingTrade.id },
                data: {
                    status: 'FAILED',
                },
            });

            return null;
        }
    }

    /**
     * Execute a SELL order (for exits)
     * 
     * ORDER-FIRST EXECUTION: For latency-critical exits (especially stop-loss),
     * we place the order FIRST before any database I/O to minimize execution latency.
     */
    async executeSell(
        buyTrade: RealTrade,
        exitReason: string,
        expectedPrice?: number,
        isEmergency: boolean = false
    ): Promise<RealTrade | null> {
        if (!this.clobClient || !this.isInitialized) {
            console.error('[TradingExecutor] Not initialized');
            return null;
        }

        const tokenId = buyTrade.tokenId;
        const shares = buyTrade.shares;

        if (!shares || shares <= 0) {
            console.error('[TradingExecutor] No shares to sell');
            return null;
        }

        console.log(`[TradingExecutor] 📉 Executing SELL: ${shares.toFixed(2)} shares${isEmergency ? ' [EMERGENCY]' : ''}`);

        // Get current best bid price (for emergency, accept ANY price including < 10%)
        const bestBid = await this.getBestPrice(tokenId, 'SELL', isEmergency);
        if (!bestBid) {
            console.log('[TradingExecutor] No bids in orderbook, skipping');
            return null;
        }

        console.log(`[TradingExecutor] Best bid: ${(bestBid * 100).toFixed(1)}%`);

        // Check slippage if expected price provided (Skip if emergency/stop loss)
        if (!isEmergency && expectedPrice && !this.checkSlippage(expectedPrice, bestBid, 'SELL')) {
            console.log(`[TradingExecutor] Slippage too high: expected ${(expectedPrice * 100).toFixed(1)}%, got ${(bestBid * 100).toFixed(1)}%`);
            return null;
        }

        // ORDER-FIRST: Place order BEFORE any database I/O for minimum latency
        console.log(`[TradingExecutor] Placing SELL: ${shares.toFixed(2)} shares @ ${(bestBid * 100).toFixed(1)}%`);

        let order: any;
        try {
            order = await this.clobClient.createAndPostOrder({
                tokenID: tokenId,
                price: bestBid,
                size: shares,
                side: Side.SELL,
            });
            console.log(`[TradingExecutor] SELL order submitted:`, order);

            // CHECK FOR API ERRORS - the client may return error without throwing
            if (!order || order.error || order.status === 403 || !order.orderID) {
                const errorMsg = order?.error || order?.status || 'No orderID returned';
                console.error(`[TradingExecutor] ❌ SELL Order FAILED: ${errorMsg}`);
                // Log failed attempt to DB (non-blocking, async)
                this.prisma.realTrade.create({
                    data: {
                        marketId: buyTrade.marketId,
                        tokenId,
                        side: 'SELL',
                        requestedPrice: bestBid,
                        requestedAmount: shares * bestBid,
                        status: 'FAILED',
                    },
                }).catch(e => console.error('[TradingExecutor] Failed to log failed sell:', e));
                return null;
            }
        } catch (orderError: any) {
            console.error('[TradingExecutor] SELL order exception:', orderError);
            // Log failed attempt to DB (non-blocking, async)
            this.prisma.realTrade.create({
                data: {
                    marketId: buyTrade.marketId,
                    tokenId,
                    side: 'SELL',
                    requestedPrice: bestBid,
                    requestedAmount: shares * bestBid,
                    status: 'FAILED',
                },
            }).catch(e => console.error('[TradingExecutor] Failed to log failed sell:', e));
            return null;
        }

        // Order succeeded with valid orderID - now update database (non-latency-critical)
        const entryPrice = buyTrade.entryPrice || buyTrade.executedPrice || 0;
        const realizedPnl = (bestBid - entryPrice) * shares;
        const realizedPct = entryPrice > 0 ? (realizedPnl / (entryPrice * shares)) * 100 : 0;
        const holdTimeMinutes = buyTrade.filledAt
            ? Math.floor((Date.now() - new Date(buyTrade.filledAt).getTime()) / 60000)
            : 0;

        try {
            // Create sell trade record with filled status
            const sellTrade = await this.prisma.realTrade.create({
                data: {
                    marketId: buyTrade.marketId,
                    tokenId,
                    side: 'SELL',
                    requestedPrice: bestBid,
                    requestedAmount: shares * bestBid,
                    orderId: order.orderID || null,
                    txHash: order.transactionsHashes?.[0] || null,
                    executedPrice: bestBid,
                    executedAmount: shares * bestBid,
                    shares,
                    exitPrice: bestBid,
                    exitReason,
                    realizedPnl,
                    realizedPct,
                    holdTimeMinutes,
                    status: 'FILLED',
                    filledAt: new Date(),
                },
            });

            // Link the buy trade to this sell (atomic update)
            await this.prisma.realTrade.update({
                where: { id: buyTrade.id },
                data: {
                    exitTradeId: sellTrade.id,
                    exitPrice: bestBid,
                    exitReason,
                    realizedPnl,
                    realizedPct,
                    holdTimeMinutes,
                },
            });

            const pnlSign = realizedPnl >= 0 ? '+' : '';
            console.log(`[TradingExecutor] ✅ SELL executed @ ${(bestBid * 100).toFixed(1)}%`);
            console.log(`[TradingExecutor] P&L: ${pnlSign}$${realizedPnl.toFixed(2)} (${pnlSign}${realizedPct.toFixed(1)}%)`);
            console.log(`[TradingExecutor] TX: ${order.transactionsHashes?.[0] || 'N/A'}`);

            return sellTrade;
        } catch (dbError: any) {
            // Order was placed successfully but DB update failed - log but don't fail
            console.error('[TradingExecutor] DB update failed after successful order:', dbError);
            console.log(`[TradingExecutor] ⚠️ Order placed (${order.orderID}) but DB sync failed`);
            return null;
        }
    }

    /**
     * Execute a PARTIAL SELL order (for partial take profit)
     * Sells a fraction of shares and updates the original trade
     * 
     * ORDER-FIRST EXECUTION: Place order before database I/O for minimum latency
     */
    async executePartialSell(
        buyTrade: RealTrade,
        fraction: number,
        reason: string
    ): Promise<RealTrade | null> {
        if (!this.clobClient || !this.isInitialized) {
            console.error('[TradingExecutor] Not initialized');
            return null;
        }

        const tokenId = buyTrade.tokenId;
        const totalShares = buyTrade.shares;

        if (!totalShares || totalShares <= 0) {
            console.error('[TradingExecutor] No shares to sell');
            return null;
        }

        const sharesToSell = Math.floor(totalShares * fraction * 100) / 100; // Round to 2 decimal places
        const remainingShares = totalShares - sharesToSell;

        if (sharesToSell < 0.01) {
            console.log('[TradingExecutor] Partial sell too small, skipping');
            return null;
        }

        console.log(`[TradingExecutor] 📉 PARTIAL SELL: ${sharesToSell.toFixed(2)}/${totalShares.toFixed(2)} shares (${(fraction * 100).toFixed(0)}%)`);

        // Get current best bid price
        const bestBid = await this.getBestPrice(tokenId, 'SELL');
        if (!bestBid) {
            console.log('[TradingExecutor] No bids in orderbook, skipping');
            return null;
        }

        console.log(`[TradingExecutor] Best bid: ${(bestBid * 100).toFixed(1)}%`);

        // ORDER-FIRST: Place order BEFORE any database I/O for minimum latency
        console.log(`[TradingExecutor] Placing PARTIAL SELL: ${sharesToSell.toFixed(2)} shares @ ${(bestBid * 100).toFixed(1)}%`);

        let order: any;
        try {
            order = await this.clobClient.createAndPostOrder({
                tokenID: tokenId,
                price: bestBid,
                size: sharesToSell,
                side: Side.SELL,
            });
            console.log(`[TradingExecutor] Partial SELL order submitted:`, order);

            // CHECK FOR API ERRORS - the client may return error without throwing
            if (!order || order.error || order.status === 403 || !order.orderID) {
                const errorMsg = order?.error || order?.status || 'No orderID returned';
                console.error(`[TradingExecutor] ❌ PARTIAL SELL Order FAILED: ${errorMsg}`);
                // Log failed attempt to DB (non-blocking, async)
                this.prisma.realTrade.create({
                    data: {
                        marketId: buyTrade.marketId,
                        tokenId,
                        side: 'SELL',
                        requestedPrice: bestBid,
                        requestedAmount: sharesToSell * bestBid,
                        status: 'FAILED',
                    },
                }).catch(e => console.error('[TradingExecutor] Failed to log failed partial sell:', e));
                return null;
            }
        } catch (orderError: any) {
            console.error('[TradingExecutor] PARTIAL SELL order exception:', orderError);
            // Log failed attempt to DB (non-blocking, async)
            this.prisma.realTrade.create({
                data: {
                    marketId: buyTrade.marketId,
                    tokenId,
                    side: 'SELL',
                    requestedPrice: bestBid,
                    requestedAmount: sharesToSell * bestBid,
                    status: 'FAILED',
                },
            }).catch(e => console.error('[TradingExecutor] Failed to log failed partial sell:', e));
            return null;
        }

        // Order succeeded with valid orderID - now update database (non-latency-critical)
        const entryPrice = buyTrade.entryPrice || buyTrade.executedPrice || 0;
        const realizedPnl = (bestBid - entryPrice) * sharesToSell;
        const realizedPct = entryPrice > 0 ? ((bestBid - entryPrice) / entryPrice) * 100 : 0;

        try {
            // Create partial sell trade record with filled status
            const partialSellTrade = await this.prisma.realTrade.create({
                data: {
                    marketId: buyTrade.marketId,
                    tokenId,
                    side: 'SELL',
                    requestedPrice: bestBid,
                    requestedAmount: sharesToSell * bestBid,
                    orderId: order.orderID || null,
                    txHash: order.transactionsHashes?.[0] || null,
                    executedPrice: bestBid,
                    executedAmount: sharesToSell * bestBid,
                    shares: sharesToSell,
                    exitPrice: bestBid,
                    exitReason: reason,
                    realizedPnl,
                    realizedPct,
                    status: 'FILLED',
                    filledAt: new Date(),
                },
            });

            // Update original buy trade: reduce shares, mark partial exit done (atomic)
            await this.prisma.realTrade.update({
                where: { id: buyTrade.id },
                data: {
                    shares: remainingShares,
                    partialExitDone: true,
                },
            });

            const pnlSign = realizedPnl >= 0 ? '+' : '';
            console.log(`[TradingExecutor] ✅ PARTIAL SELL executed @ ${(bestBid * 100).toFixed(1)}%`);
            console.log(`[TradingExecutor] Sold: ${sharesToSell.toFixed(2)} shares, Remaining: ${remainingShares.toFixed(2)} shares`);
            console.log(`[TradingExecutor] P&L (partial): ${pnlSign}$${realizedPnl.toFixed(2)} (${pnlSign}${realizedPct.toFixed(1)}%)`);

            return partialSellTrade;
        } catch (dbError: any) {
            // Order was placed successfully but DB update failed - log but don't fail
            console.error('[TradingExecutor] DB update failed after successful partial order:', dbError);
            console.log(`[TradingExecutor] ⚠️ Partial order placed (${order.orderID}) but DB sync failed`);
            return null;
        }
    }

    /**
     * Test trade - place a small $1 trade on a live market
     */
    async testTrade(): Promise<boolean> {
        if (!this.clobClient || !this.isInitialized) {
            console.error('[TradingExecutor] Not initialized');
            return false;
        }

        console.log('[TradingExecutor] 🧪 Running test trade...');

        try {
            // Find a live, liquid market to test
            const liveMarket = await this.prisma.trackedMarket.findFirst({
                where: {
                    isActive: true,
                    isClosed: false,
                    currentPrice: {
                        gte: 0.3,
                        lte: 0.7,
                    },
                },
                orderBy: {
                    updatedAt: 'desc',
                },
            });

            if (!liveMarket) {
                console.log('[TradingExecutor] No suitable market found for test. Testing API connectivity...');

                // Just test API connectivity
                const markets = await this.clobClient.getMarkets();
                console.log(`[TradingExecutor] API connected. Markets endpoint working.`);
                return true;
            }

            console.log(`[TradingExecutor] Test market: ${liveMarket.title.slice(0, 50)}...`);
            console.log(`[TradingExecutor] Token ID: ${liveMarket.tokenId}`);

            // Get orderbook
            const bestAsk = await this.getBestPrice(liveMarket.tokenId, 'BUY');
            if (!bestAsk) {
                console.log('[TradingExecutor] No orderbook for test market');
                return false;
            }

            console.log(`[TradingExecutor] Best ask: ${(bestAsk * 100).toFixed(1)}%`);

            // Place a $1 test order
            const testAmount = 1;  // $1
            const testShares = testAmount / bestAsk;

            console.log(`[TradingExecutor] Placing test order: ${testShares.toFixed(4)} shares @ ${(bestAsk * 100).toFixed(1)}%`);

            const order = await this.clobClient.createAndPostOrder({
                tokenID: liveMarket.tokenId,
                price: bestAsk,
                size: testShares,
                side: Side.BUY,
            });

            console.log(`[TradingExecutor] ✅ Test order placed!`);
            console.log(`[TradingExecutor] Order ID: ${order.orderID}`);
            console.log(`[TradingExecutor] TX Hashes: ${order.transactionsHashes?.join(', ') || 'N/A'}`);

            // Record the test trade
            await this.prisma.realTrade.create({
                data: {
                    marketId: liveMarket.id,
                    tokenId: liveMarket.tokenId,
                    side: 'BUY',
                    requestedPrice: bestAsk,
                    executedPrice: bestAsk,
                    requestedAmount: testAmount,
                    executedAmount: testAmount,
                    shares: testShares,
                    entryPrice: bestAsk,
                    orderId: order.orderID || null,
                    txHash: order.transactionsHashes?.[0] || null,
                    status: 'FILLED',
                    filledAt: new Date(),
                },
            });

            console.log('[TradingExecutor] ✅ Test trade successful!');
            return true;
        } catch (error) {
            console.error('[TradingExecutor] ❌ Test trade failed:', error);
            return false;
        }
    }

    /**
     * Get open trades for a market
     */
    async getOpenTrades(marketId: string): Promise<RealTrade[]> {
        return this.prisma.realTrade.findMany({
            where: {
                marketId,
                side: 'BUY',
                status: 'FILLED',
                exitTradeId: null,
            },
        });
    }
}
