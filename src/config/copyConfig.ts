/**
 * Copy Trading Strategy Configuration
 * 
 * Separate configs for each trader + a default fallback.
 */

// =============================================================================
// SHARED / GLOBAL CONFIG (API, Trading, Risk, Polling)
// =============================================================================

export const GLOBAL_CONFIG = {
    // Target whales to copy
    WHALE_ADDRESSES: [
        '0x6a72f61820b26b1fe4d956e17b6dc2a1ea3033ee',  // kch123
        '0x2005d16a84ceefa912d4e380cd32e7ff827875ea',  // Original Whale
    ],

    // Friendly names for display
    WHALE_NAMES: {
        '0x6a72f61820b26b1fe4d956e17b6dc2a1ea3033ee': 'kch123',
        '0x2005d16a84ceefa912d4e380cd32e7ff827875ea': 'Original Whale',
    } as Record<string, string>,

    // API endpoints
    API: {
        CLOB: process.env.CLOB_API_URL || 'https://clob.polymarket.com',
        GAMMA: process.env.GAMMA_API_URL || 'https://gamma-api.polymarket.com',
        DATA: process.env.DATA_API_URL || 'https://data-api.polymarket.com',
    },

    // Real trading configuration
    TRADING: {
        ENABLED: true,
        CAPITAL_TOTAL: 50,
        SIZE_PER_TRADE: 5,
        MAX_TRADES_PER_MARKET: 1,
        MAX_SLIPPAGE_PCT: 7,
        MIN_FILL_PCT: 90,
        PRIVATE_KEY: process.env.POLYGON_PRIVATE_KEY || '',
        FUNDER_ADDRESS: process.env.POLYMARKET_FUNDER_ADDRESS || '',
        SIGNATURE_TYPE: parseInt(process.env.SIGNATURE_TYPE || '0'),
        RPC_URL: process.env.POLYGON_RPC_URL || 'https://polygon-rpc.com',
        CHAIN_ID: 137,
    },

    // Risk limits
    RISK: {
        MAX_EXPOSURE: 20,
        MAX_CONCURRENT_MARKETS: 10,
        DAILY_LOSS_CAP: 15,
    },

    // Polling intervals (milliseconds)
    // IMPROVED: Faster polling for better stop loss response
    POLLING: {
        WHALE_TRADES_MS: 1000,
        PRICE_UPDATE_MS: 500,   // 500ms for faster price updates
        EXIT_CHECK_MS: 500,     // 500ms for faster stop loss detection
        ENTRY_CHECK_MS: 1000,
    },

    // What to ignore
    IGNORE: {
        MAX_PRICE: 0.75,
        MIN_PRICE: 0.30,
        SLUG_PATTERNS: [] as string[],
    },

    // Blacklist
    BLACKLIST: {
        ENABLED: true,
        TRACK_BY: 'tokenId',
    },

    // Outcome filter
    OUTCOME_FILTER: null as string[] | null,

    // Position sizing (paper trade amounts - legacy)
    POSITION: {
        L1_SIZE: 100,
        L2_SIZE: 75,
        L2_TRIGGER_PCT: -5,
        MAX_PER_MARKET: 175,
    },
};

// =============================================================================
// STRATEGY CONFIG TYPE
// =============================================================================

export interface StrategyConfig {
    ENTRY: {
        MIN_PRICE: number;
        MAX_PRICE: number;
        MAX_PRICE_WITH_WHALE_75: number;
        MIN_WHALE_SIZE: number;
        MIN_WHALE_SIZE_BELOW_50: number;
        HIGH_CONVICTION_SIZE: number;
        ALLOWED_SIDES: readonly string[];
        LIVE_ONLY: boolean;
        MAX_PRICE_DEVIATION_PCT: number | null;
        MAX_SLIPPAGE_FROM_WHALE_PCT: number | null;
        MAX_ENTRY_SLIPPAGE_HARD_CAP_PCT: number;
        WAIT_FOR_CROSS_PRICE: number | null;
        WAIT_FOR_CROSS_MAX_MINUTES: number;
    };
    TAKE_PROFIT: {
        ACTIVATION_PCT: number;
        TRAIL_PCT: number;
        FLOOR_PCT: number;
        HARD_CAP_PRICE: number;
        HIGH_ENTRY_HARD_CAP_PRICE: number;
        HIGH_ENTRY_THRESHOLD: number;
        DYNAMIC_TRAILING: boolean;
        HIGH_PRICE_TRAIL_PCT: number;
        HIGH_PRICE_THRESHOLD: number;
    };
    PARTIAL_TAKE_PROFIT: {
        ENABLED: boolean;
        TRIGGER_PCT: number;           // Sell partial position at this profit %
        SELL_FRACTION: number;         // Fraction to sell (0.5 = 50%, 0 = RECOVER_COST)
        MIN_SHARES_TO_SPLIT: number;   // Minimum shares needed to split
        RIDE_TP_PRICE: number;         // Exit price for remaining shares (e.g., 0.95)
        RIDE_SL_PRICE: number;         // Exit price floor for remaining shares (e.g., 0.25)
    };
    STOP_LOSS: {
        TRIGGER_PCT: number;
        PRICE_THRESHOLD_OFFSET: number;
        PRICE_THRESHOLD_MIN: number;
        HOLD_SECONDS: number;
    };
    RECOVERY: {
        ENABLED: boolean;
        EXIT_ABOVE_BREAKEVEN_PCT: number;
        MIN_DRAWDOWN_TO_ACTIVATE: number;
    };
    EXIT: {
        TIME_REMAINING_MINUTES: number;
        STAGNATION_MINUTES: number;
        STAGNATION_THRESHOLD_PCT: number;
    };
    TIMED_PROFIT_EXIT: {
        ENABLED: boolean;
        MIN_PROFIT_PCT: number;
        MAX_PROFIT_PCT: number;
        WAIT_MINUTES: number;
        MAX_DRAWDOWN_FROM_PEAK_PCT: number;
        MIN_NET_5MIN_CHANGE_PCT: number;
        DISABLE_WHEN_TIME_REMAINING_MINUTES: number;
        DISABLE_WHEN_PROFIT_PCT: number;
    };
    ESPORTS: {
        SLUG_PATTERNS: string[];
        MIN_PRICE: number;
        MAX_PRICE: number;
        TP_PCT: number;
        TP_HARD_CAP_PRICE: number;
        STOP_LOSS_PCT: number;
    };
}

// =============================================================================
// DEFAULT CONFIG (fallback for unknown traders)
// =============================================================================

export const DEFAULT_STRATEGY: StrategyConfig = {
    ENTRY: {
        MIN_PRICE: 0.30,
        MAX_PRICE: 0.60,
        MAX_PRICE_WITH_WHALE_75: 0.90,
        MIN_WHALE_SIZE: 2500,
        MIN_WHALE_SIZE_BELOW_50: 250,
        HIGH_CONVICTION_SIZE: 2500,
        ALLOWED_SIDES: ['BUY'],
        LIVE_ONLY: true,
        MAX_PRICE_DEVIATION_PCT: null,
        MAX_SLIPPAGE_FROM_WHALE_PCT: 8,   // Max 8% above whale's entry
        MAX_ENTRY_SLIPPAGE_HARD_CAP_PCT: 25,  // Hard cap 25%
        WAIT_FOR_CROSS_PRICE: null,
        WAIT_FOR_CROSS_MAX_MINUTES: 60,
    },
    TAKE_PROFIT: {
        ACTIVATION_PCT: 26,
        TRAIL_PCT: 4,             // 4% (user requested)
        FLOOR_PCT: 12,
        HARD_CAP_PRICE: 0.98,
        HIGH_ENTRY_HARD_CAP_PRICE: 0.98,
        HIGH_ENTRY_THRESHOLD: 0.80,
        DYNAMIC_TRAILING: false,
        HIGH_PRICE_TRAIL_PCT: 4,
        HIGH_PRICE_THRESHOLD: 0.80,
    },
    PARTIAL_TAKE_PROFIT: {
        ENABLED: true,
        TRIGGER_PCT: 20,          // Sell enough to recover cost at 20% profit
        SELL_FRACTION: 0,         // Special value for "RECOVER_COST"
        MIN_SHARES_TO_SPLIT: 2,   // Need at least 2 shares
        RIDE_TP_PRICE: 0.95,      // Take profit at 95¢ for riding shares
        RIDE_SL_PRICE: 0.25,      // Stop loss at 25¢ for riding shares
    },
    STOP_LOSS: {
        TRIGGER_PCT: -15,
        PRICE_THRESHOLD_OFFSET: 0.25,
        PRICE_THRESHOLD_MIN: 0.10,
        HOLD_SECONDS: 0,
    },
    RECOVERY: {
        ENABLED: true,
        EXIT_ABOVE_BREAKEVEN_PCT: 8,
        MIN_DRAWDOWN_TO_ACTIVATE: -7,
    },
    EXIT: {
        TIME_REMAINING_MINUTES: 10,
        STAGNATION_MINUTES: 30,
        STAGNATION_THRESHOLD_PCT: 2,
    },
    TIMED_PROFIT_EXIT: {
        ENABLED: true,
        MIN_PROFIT_PCT: 15,
        MAX_PROFIT_PCT: 30,
        WAIT_MINUTES: 10,
        MAX_DRAWDOWN_FROM_PEAK_PCT: 5,
        MIN_NET_5MIN_CHANGE_PCT: -2,
        DISABLE_WHEN_TIME_REMAINING_MINUTES: 15,
        DISABLE_WHEN_PROFIT_PCT: 15,
    },
    ESPORTS: {
        SLUG_PATTERNS: ['cs2-', 'lol-', 'valorant-', 'dota-', 'counter-strike'],
        MIN_PRICE: 0.40,
        MAX_PRICE: 0.80,
        TP_PCT: 40,
        TP_HARD_CAP_PRICE: 0.94,
        STOP_LOSS_PCT: -30,
    },
};

// =============================================================================
// KCH123 CONFIG
// =============================================================================

export const KCH123_STRATEGY: StrategyConfig = {
    // AI-OPTIMIZED VALUES (Jan 2026)
    ENTRY: {
        MIN_PRICE: 0.30,          // 30% (optimized from 35%)
        MAX_PRICE: 0.70,          // 70%
        MAX_PRICE_WITH_WHALE_75: 0.80,  // 85% (optimized from 75%)
        MIN_WHALE_SIZE: 100,      // $100 - copy trades ≥ $100
        MIN_WHALE_SIZE_BELOW_50: 250,
        HIGH_CONVICTION_SIZE: 5000, // $2500+ bypasses other entry rules
        ALLOWED_SIDES: ['BUY'],
        LIVE_ONLY: true,
        MAX_PRICE_DEVIATION_PCT: null,
        MAX_SLIPPAGE_FROM_WHALE_PCT: 7,   // Max 8% above whale's entry
        MAX_ENTRY_SLIPPAGE_HARD_CAP_PCT: 10,  // Hard cap 25%
        WAIT_FOR_CROSS_PRICE: null,  // Momentum entry disabled
        WAIT_FOR_CROSS_MAX_MINUTES: 60,
    },
    TAKE_PROFIT: {
        ACTIVATION_PCT: 20,       // 20% (optimized from 14%)
        TRAIL_PCT: 4,             // 4% (user requested)
        FLOOR_PCT: 12,            // Optimized from 20%
        HARD_CAP_PRICE: 0.94,     // 94% (optimized from 92%)
        HIGH_ENTRY_HARD_CAP_PRICE: 0.94,
        HIGH_ENTRY_THRESHOLD: 0.80,
        DYNAMIC_TRAILING: false,  // Disabled
        HIGH_PRICE_TRAIL_PCT: 4,
        HIGH_PRICE_THRESHOLD: 0.80,
    },
    PARTIAL_TAKE_PROFIT: {
        ENABLED: true,
        TRIGGER_PCT: 20,          // Sell enough to recover cost at 20% profit
        SELL_FRACTION: 0,         // Special value for "RECOVER_COST"
        MIN_SHARES_TO_SPLIT: 2,   // Need at least 2 shares
        RIDE_TP_PRICE: 0.95,      // Take profit at 95¢ for riding shares
        RIDE_SL_PRICE: 0.25,      // Stop loss at 25¢ for riding shares
    },
    STOP_LOSS: {
        TRIGGER_PCT: -15,         // -15% immediate exit
        PRICE_THRESHOLD_OFFSET: 0.25,
        PRICE_THRESHOLD_MIN: 0.10,
        HOLD_SECONDS: 0,          // 0 seconds (user requested)
    },
    RECOVERY: {
        ENABLED: false,           // Disabled
        EXIT_ABOVE_BREAKEVEN_PCT: 8,
        MIN_DRAWDOWN_TO_ACTIVATE: -15,
    },
    EXIT: {
        TIME_REMAINING_MINUTES: 10,
        STAGNATION_MINUTES: 30,
        STAGNATION_THRESHOLD_PCT: 2,
    },
    TIMED_PROFIT_EXIT: {
        ENABLED: true,
        MIN_PROFIT_PCT: 15,
        MAX_PROFIT_PCT: 30,
        WAIT_MINUTES: 10,
        MAX_DRAWDOWN_FROM_PEAK_PCT: 5,
        MIN_NET_5MIN_CHANGE_PCT: -2,
        DISABLE_WHEN_TIME_REMAINING_MINUTES: 15,
        DISABLE_WHEN_PROFIT_PCT: 15,
    },
    ESPORTS: {
        SLUG_PATTERNS: ['cs2-', 'lol-', 'valorant-', 'dota-', 'counter-strike'],
        MIN_PRICE: 0.40,          // 40% (optimized from 45%)
        MAX_PRICE: 0.75,          // 75% (optimized from 80%)
        TP_PCT: 40,               // 40% (optimized from 30%)
        TP_HARD_CAP_PRICE: 0.94,  // 94% (optimized from 90%)
        STOP_LOSS_PCT: -45,       // -45% (optimized from -35%)
    },
};

// =============================================================================
// ORIGINAL WHALE CONFIG
// =============================================================================

export const ORIGINAL_WHALE_STRATEGY: StrategyConfig = {
    // AI-OPTIMIZED VALUES (Jan 2026 - Latest Run)
    ENTRY: {
        MIN_PRICE: 0.35,          // 35% (optimized)
        MAX_PRICE: 0.70,          // 70% (optimized from 65%)
        MAX_PRICE_WITH_WHALE_75: 0.90,  // 90%
        MIN_WHALE_SIZE: 50,       // $25 - copy smaller trades
        MIN_WHALE_SIZE_BELOW_50: 250,
        HIGH_CONVICTION_SIZE: 2500, // $2500+ bypasses other entry rules
        ALLOWED_SIDES: ['BUY'],
        LIVE_ONLY: true,
        MAX_PRICE_DEVIATION_PCT: null,
        MAX_SLIPPAGE_FROM_WHALE_PCT: 8,   // Max 8% above whale's entry
        MAX_ENTRY_SLIPPAGE_HARD_CAP_PCT: 25,  // Hard cap 25% (reduced from 50%)
        WAIT_FOR_CROSS_PRICE: null,  // Momentum entry disabled
        WAIT_FOR_CROSS_MAX_MINUTES: 60,
    },
    TAKE_PROFIT: {
        ACTIVATION_PCT: 24,       // 24% (optimized from 16%)
        TRAIL_PCT: 4,             // 4% (user requested)
        FLOOR_PCT: 12,            // Optimized from 18%
        HARD_CAP_PRICE: 0.96,     // 96% (optimized from 92%)
        HIGH_ENTRY_HARD_CAP_PRICE: 0.96,
        HIGH_ENTRY_THRESHOLD: 0.90,
        DYNAMIC_TRAILING: false,  // Disabled
        HIGH_PRICE_TRAIL_PCT: 4,
        HIGH_PRICE_THRESHOLD: 0.90,
    },
    PARTIAL_TAKE_PROFIT: {
        ENABLED: true,
        TRIGGER_PCT: 20,          // Sell enough to recover cost at 20% profit
        SELL_FRACTION: 0,         // Special value for "RECOVER_COST"
        MIN_SHARES_TO_SPLIT: 2,   // Need at least 2 shares
        RIDE_TP_PRICE: 0.95,      // Take profit at 95¢ for riding shares
        RIDE_SL_PRICE: 0.25,      // Stop loss at 25¢ for riding shares
    },
    STOP_LOSS: {
        TRIGGER_PCT: -15,         // Optimized from -20%
        PRICE_THRESHOLD_OFFSET: 0.25,
        PRICE_THRESHOLD_MIN: 0.10,
        HOLD_SECONDS: 0,          // 0 seconds - immediate stop loss
    },
    RECOVERY: {
        ENABLED: true,            // Enabled
        EXIT_ABOVE_BREAKEVEN_PCT: 8,  // 4% (optimized from 6%)
        MIN_DRAWDOWN_TO_ACTIVATE: -10, // -5% (optimized from -13%)
    },
    EXIT: {
        TIME_REMAINING_MINUTES: 10,
        STAGNATION_MINUTES: 30,
        STAGNATION_THRESHOLD_PCT: 2,
    },
    TIMED_PROFIT_EXIT: {
        ENABLED: true,
        MIN_PROFIT_PCT: 15,
        MAX_PROFIT_PCT: 30,
        WAIT_MINUTES: 10,
        MAX_DRAWDOWN_FROM_PEAK_PCT: 5,
        MIN_NET_5MIN_CHANGE_PCT: -2,
        DISABLE_WHEN_TIME_REMAINING_MINUTES: 15,
        DISABLE_WHEN_PROFIT_PCT: 15,
    },
    ESPORTS: {
        SLUG_PATTERNS: ['cs2-', 'lol-', 'valorant-', 'dota-', 'counter-strike'],
        MIN_PRICE: 0.40,          // 40% (optimized from 50%)
        MAX_PRICE: 0.80,          // 80% (optimized from 75%)
        TP_PCT: 15,               // 15%
        TP_HARD_CAP_PRICE: 0.92,  // 92%
        STOP_LOSS_PCT: -50,       // -50%
    },
};

// =============================================================================
// TRADER CONFIG MAPPING
// =============================================================================

export const TRADER_CONFIGS: Record<string, StrategyConfig> = {
    '0x6a72f61820b26b1fe4d956e17b6dc2a1ea3033ee': KCH123_STRATEGY,
    '0x2005d16a84ceefa912d4e380cd32e7ff827875ea': ORIGINAL_WHALE_STRATEGY,
};

/**
 * Get strategy config for a specific trader
 * Returns trader-specific config if available, otherwise DEFAULT_STRATEGY
 */
export function getTraderConfig(traderAddress: string): StrategyConfig {
    const address = traderAddress.toLowerCase();
    return TRADER_CONFIGS[address] || DEFAULT_STRATEGY;
}

// =============================================================================
// LEGACY COMPATIBILITY - COPY_CONFIG
// =============================================================================

// For backward compatibility, export a combined COPY_CONFIG that uses DEFAULT_STRATEGY
export const COPY_CONFIG = {
    ...GLOBAL_CONFIG,
    ...DEFAULT_STRATEGY,
};

export type CopyConfig = typeof COPY_CONFIG;
