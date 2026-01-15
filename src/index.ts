/**
 * Sharkbot Copy Trading Bot - Main Entry Point
 * 
 * Copy trading bot that tracks whale trades on Polymarket.
 * Supports both paper trading (simulation) and real trading.
 */

import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { WhaleTracker } from './services/WhaleTracker';
import { PricePoller } from './services/PricePoller';
import { PaperExecutor } from './services/PaperExecutor';
import { ExitManager } from './services/ExitManager';
import { TradingExecutor } from './services/TradingExecutor';
import { RealEntryManager } from './services/RealEntryManager';
import { TradeLogger } from './services/TradeLogger';
import { startDashboardServer } from './api/dashboardServer';
import { COPY_CONFIG } from './config/copyConfig';
import { cleanupStaleMarkets } from './cleanupStaleMarkets';

// Load environment variables
dotenv.config();

// Initialize Prisma
const prisma = new PrismaClient();

// Initialize services
const whaleTracker = new WhaleTracker(prisma);
const pricePoller = new PricePoller(prisma);
const tradingExecutor = new TradingExecutor(prisma);  // Real trading
const paperExecutor = new PaperExecutor(prisma);  // Fallback for paper trading
const realEntryManager = new RealEntryManager(prisma, tradingExecutor);  // Real entries
const exitManager = new ExitManager(prisma, tradingExecutor);  // Pass trading executor for real sells

async function main() {
    console.log('🦈 Sharkbot Copy Trading Bot');
    console.log('============================');
    console.log(`Mode: ${COPY_CONFIG.TRADING.ENABLED ? '💰 REAL TRADING' : '📝 Paper Trading'}`);
    console.log(`Targets: ${COPY_CONFIG.WHALE_ADDRESSES.join(', ')}`);
    console.log(`Entry range: ${COPY_CONFIG.ENTRY.MIN_PRICE * 100}% - ${COPY_CONFIG.ENTRY.MAX_PRICE * 100}%`);

    if (COPY_CONFIG.TRADING.ENABLED) {
        console.log(`Capital: $${COPY_CONFIG.TRADING.CAPITAL_TOTAL} total, $${COPY_CONFIG.TRADING.SIZE_PER_TRADE}/trade`);
        console.log(`Max trades per market: ${COPY_CONFIG.TRADING.MAX_TRADES_PER_MARKET}`);
        console.log(`Max slippage: ${COPY_CONFIG.TRADING.MAX_SLIPPAGE_PCT}%`);
    } else {
        console.log(`Position size: L1=$${COPY_CONFIG.POSITION.L1_SIZE}, L2=$${COPY_CONFIG.POSITION.L2_SIZE}`);
        console.log(`Max exposure: $${COPY_CONFIG.RISK.MAX_EXPOSURE}`);
    }
    console.log('');

    try {
        // Test database connection
        await prisma.$connect();
        console.log('✅ Database connected');

        // Initialize TradeLogger for activity logging
        TradeLogger.init(prisma);
        console.log('✅ TradeLogger initialized');

        // Initialize real trading if enabled
        if (COPY_CONFIG.TRADING.ENABLED) {
            await tradingExecutor.initialize();
            console.log('✅ Trading executor initialized');
        }

        // Start services
        whaleTracker.start();
        pricePoller.start();

        // Start entry manager based on mode
        if (COPY_CONFIG.TRADING.ENABLED) {
            await realEntryManager.start();
            console.log('✅ Real entry manager started - watching for whale signals...');
        } else {
            paperExecutor.start();
        }

        exitManager.start();

        // Start dashboard API server
        const port = parseInt(process.env.PORT || '3001');
        startDashboardServer(prisma, port);

        // Run stale markets cleanup every 3 minutes
        const CLEANUP_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes
        setInterval(async () => {
            try {
                await cleanupStaleMarkets(prisma, false);
            } catch (error) {
                console.error('[StaleMarkets] Cleanup error:', error);
            }
        }, CLEANUP_INTERVAL_MS);
        console.log('✅ Stale markets cleanup scheduled (every 3 minutes)');

        console.log('');
        console.log('🚀 Bot is running! Press Ctrl+C to stop.');

    } catch (error) {
        console.error('❌ Startup error:', error);
        process.exit(1);
    }
}

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('\n🛑 Shutting down...');

    whaleTracker.stop();
    pricePoller.stop();
    paperExecutor.stop();
    realEntryManager.stop();
    exitManager.stop();

    await prisma.$disconnect();
    process.exit(0);
});

// Start the bot
main();
