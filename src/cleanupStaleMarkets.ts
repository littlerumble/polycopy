/**
 * Script to clean up tracked markets with invalid (stale) token_ids
 * 
 * Run with: npx ts-node src/cleanupStaleMarkets.ts
 * 
 * Can also be imported and called periodically from the main bot.
 */

import { PrismaClient } from '@prisma/client';
import axios from 'axios';

async function checkOrderbook(tokenId: string): Promise<boolean> {
    try {
        const response = await axios.get('https://clob.polymarket.com/book', {
            params: { token_id: tokenId },
            timeout: 5000,
        });
        return response.data && !response.data.error;
    } catch (error: unknown) {
        const axiosError = error as { response?: { status: number } };
        if (axiosError.response?.status === 404) {
            return false;
        }
        // Other errors - assume it might still be valid
        return true;
    }
}

/**
 * Exported function that can be called periodically from the main bot.
 * @param prismaClient - PrismaClient instance (optional, creates its own if not provided)
 * @param verbose - Whether to log detailed output (default: false for periodic runs)
 */
export async function cleanupStaleMarkets(
    prismaClient?: PrismaClient,
    verbose: boolean = false
): Promise<{ validCount: number; staleCount: number }> {
    const prisma = prismaClient || new PrismaClient();
    const shouldDisconnect = !prismaClient;

    try {
        if (verbose) {
            console.log('🔍 Checking tracked markets for stale token_ids...\n');
        }

        const activeMarkets = await prisma.trackedMarket.findMany({
            where: {
                isActive: true,
                isClosed: false,
            },
        });

        if (verbose) {
            console.log(`Found ${activeMarkets.length} active markets to check\n`);
        }

        let staleCount = 0;
        let validCount = 0;

        for (const market of activeMarkets) {
            const hasOrderbook = await checkOrderbook(market.tokenId);

            if (!hasOrderbook) {
                staleCount++;
                if (verbose) {
                    console.log(`❌ STALE: ${market.title.slice(0, 50)}...`);
                    console.log(`   tokenId: ${market.tokenId.slice(0, 30)}...`);
                }

                // Mark as closed so it stops retrying
                await prisma.trackedMarket.update({
                    where: { id: market.id },
                    data: {
                        isClosed: true,
                        copyEligible: false,
                        copyReason: 'STALE: No orderbook exists for token_id',
                    },
                });

                if (verbose) {
                    console.log(`   → Marked as closed\n`);
                }
            } else {
                validCount++;
                if (verbose) {
                    console.log(`✅ VALID: ${market.title.slice(0, 50)}...`);
                }
            }

            // Rate limit
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        if (verbose) {
            console.log(`\n📊 Summary:`);
            console.log(`   Valid markets: ${validCount}`);
            console.log(`   Stale markets (now closed): ${staleCount}`);
        } else if (staleCount > 0) {
            // Always log when stale markets are cleaned up
            console.log(`[StaleMarkets] 🧹 Cleaned up ${staleCount} stale markets`);
        }

        return { validCount, staleCount };
    } finally {
        if (shouldDisconnect) {
            await prisma.$disconnect();
        }
    }
}

// Standalone script entry point
async function main() {
    await cleanupStaleMarkets(undefined, true);
}

// Only run main if this file is executed directly (not imported)
if (require.main === module) {
    main().catch(console.error);
}
